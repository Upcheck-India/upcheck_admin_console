// /api/admin-dashboards/neerani/<path>
//
// The only door from the ERP app to Neerani's staff API. Order of checks:
//   1. the ERP session (the normal admin_token; no Neerani token is involved)
//   2. the path+method must be on the allowlist (core.js), else 404
//   3. the user's dashboard level must meet the route's `need`
//   4. routes marked `sudo` need an elevated session (403 + code SUDO_REQUIRED)
//   5. non-elevated reads get the redacted shape
// Responses are { data, meta: { level, sudo, redacted } }. Never a 401 for
// anything but a bad ERP session: the app signs the user out on 401.

import { audit, authenticate, json, levelFor } from '../../../../../lib/adminDashboards/access.js';
import { BODY_BUILDERS, applyRedaction, isPhoneProbe, levelAtLeast, matchNeeraniRoute } from '../../../../../lib/adminDashboards/core.js';
import { NeeraniError, neeraniCall } from '../../../../../lib/adminDashboards/neerani.js';
import { getSudo } from '../../../../../lib/adminDashboards/sudo.js';

const DASHBOARD = 'neerani';
// Only these query params are forwarded; anything else is dropped.
const QUERY_ALLOW = ['q', 'status', 'page', 'limit', 'includeDeleted', 'region', 'category', 'offset'];

async function handle(request, { params }, method) {
  const auth = await authenticate(request);
  if (auth.error) return auth.error;
  const { db, user, token } = auth;

  const { path } = await params;
  const route = matchNeeraniRoute(method, path);
  if (!route) return json({ error: 'Not found' }, 404);

  const level = await levelFor(db, user, DASHBOARD);
  if (!levelAtLeast(level, route.need)) {
    return json({ error: route.need === 'write' ? 'You have read-only access to this dashboard' : 'You do not have access to this dashboard', code: 'FORBIDDEN' }, 403);
  }

  const sudo = (await getSudo(db, user, token)).active;
  if (route.sudo && !sudo) {
    return json({ error: 'Confirm your identity to continue', code: 'SUDO_REQUIRED' }, 403);
  }

  const query = new URLSearchParams();
  const incoming = new URL(request.url).searchParams;
  for (const k of QUERY_ALLOW) if (incoming.has(k)) query.set(k, incoming.get(k));

  if (!sudo && route.redact === 'userList' && isPhoneProbe(query.get('q'))) {
    return json({ error: 'Searching by phone number needs elevated access', code: 'SUDO_REQUIRED' }, 403);
  }

  let body;
  if (method === 'POST' || method === 'PATCH') {
    body = await request.json().catch(() => undefined);
    if (route.body) {
      const built = BODY_BUILDERS[route.body](body, user);
      if (built.error) return json({ error: built.error }, 400);
      body = built.value;
    }
  }

  try {
    const upstream = await neeraniCall(method, route.upstream, { query, body });
    const { data, redacted } = applyRedaction(route.redact, upstream, sudo);
    if (route.audit || (route.sudo && method === 'GET')) {
      // Target id only: never the body, never a search term.
      await audit(db, user, { kind: route.audit ? 'write' : 'sensitive-read', dashboardId: DASHBOARD, method, path: route.path.replace(/[0-9a-fA-F-]{36}/g, ':id'), targetId: path.find((s) => /^[0-9a-fA-F-]{36}$/.test(s)) ?? null });
    }
    return json({ data, meta: { level, sudo, redacted } });
  } catch (err) {
    if (err instanceof NeeraniError) {
      // Map a Neerani 401 to 502 inside neeraniCall already; never forward a 401 here.
      const status = err.status === 401 ? 502 : err.status >= 400 && err.status < 600 ? err.status : 502;
      return json({ error: err.message }, status);
    }
    console.error('neerani proxy error:', err);
    return json({ error: 'Unexpected error' }, 500);
  }
}

export const GET = (req, ctx) => handle(req, ctx, 'GET');
export const POST = (req, ctx) => handle(req, ctx, 'POST');
export const PATCH = (req, ctx) => handle(req, ctx, 'PATCH');
export const DELETE = (req, ctx) => handle(req, ctx, 'DELETE');
