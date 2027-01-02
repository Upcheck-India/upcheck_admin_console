// Server-to-server client for the Community service's /v1/admin/* API.
//
// The ERP user never holds, sees or sends the service credential. This process
// authenticates with COMMUNITY_ADMIN_API_KEY (`x-admin-key`) and names the human
// in `x-staff-id`, so the service's own audit log says who acted.
//
// Rules this file enforces:
//   - the key is only ever placed in the outgoing header; it is scrubbed from
//     every error message and never logged
//   - only allow-listed upstream paths can be requested (second fence behind routes.js)
//   - every call has a timeout; errors are mapped to safe, short messages

import { isAllowedUpstreamPath } from './routes.js';

export class CommunityError extends Error {
  constructor(message, status = 502, code = 'UPSTREAM_ERROR') {
    super(message);
    this.name = 'CommunityError';
    this.status = status;
    this.code = code;
  }
}

/** Reads the service location and key. No defaults: unset means "not configured". */
export function communityConfig(env = process.env) {
  const rawUrl = String(env.COMMUNITY_SERVICE_URL ?? '').trim();
  const key = String(env.COMMUNITY_ADMIN_API_KEY ?? '').trim();
  let baseUrl = null;
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) {
        baseUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
      }
    } catch {
      baseUrl = null;
    }
  }
  const missing = [];
  if (!baseUrl) missing.push('COMMUNITY_SERVICE_URL');
  if (!key) missing.push('COMMUNITY_ADMIN_API_KEY');
  return { configured: missing.length === 0, baseUrl, key, missing };
}

/** The header value the service accepts: printable ASCII, at most 100 characters. */
export function staffIdHeader(staffId) {
  const s = String(staffId ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 100);
  return s;
}

/** Replaces any secret that slipped into a string. */
export function scrub(text, secrets) {
  let out = String(text ?? '');
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  return out;
}

const SAFE_STATUS = new Set([400, 404, 409, 422, 429]);

export function createCommunityClient({ env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 15000, logger = console } = {}) {
  const cfg = communityConfig(env);

  async function call({ method, path, query, body, staffId }) {
    if (!cfg.configured) throw new CommunityError('Community is not configured on this server', 503, 'NOT_CONFIGURED');
    if (!isAllowedUpstreamPath(path)) throw new CommunityError('Operation not allowed', 400, 'NOT_ALLOWED');
    const who = staffIdHeader(staffId);
    if (!who) throw new CommunityError('A staff identity is required', 400, 'NO_STAFF');
    const qs = query && [...query.keys()].length ? `?${query.toString()}` : '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${cfg.baseUrl}${path}${qs}`, {
        method,
        headers: {
          'x-admin-key': cfg.key,
          'x-staff-id': who,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        // Path only (ids are not secrets); never the key, headers or raw body.
        logger.error(`community upstream ${method} ${path.replace(/[0-9a-fA-F-]{36}/g, ':id')} -> ${res.status}`);
        if (res.status === 401) throw new CommunityError('Community rejected the ERP service key', 502, 'UPSTREAM_AUTH');
        const upstreamCode = typeof parsed?.error?.code === 'string' ? parsed.error.code.slice(0, 60) : 'UPSTREAM_ERROR';
        const msg = typeof parsed?.error?.message === 'string' ? scrub(parsed.error.message, [cfg.key]).slice(0, 300) : '';
        if (SAFE_STATUS.has(res.status)) throw new CommunityError(msg || `Community returned ${res.status}`, res.status, upstreamCode);
        throw new CommunityError('Community service error', 502, upstreamCode);
      }
      return parsed;
    } catch (err) {
      if (err instanceof CommunityError) throw err;
      throw new CommunityError(
        err?.name === 'AbortError' ? 'Community timed out' : 'Could not reach Community',
        err?.name === 'AbortError' ? 504 : 502,
        'UNREACHABLE',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Unauthenticated readiness probe (`GET /ready`). True only on a 2xx. */
  async function ready() {
    if (!cfg.baseUrl) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 8000));
    try {
      const res = await fetchImpl(`${cfg.baseUrl}/ready`, { method: 'GET', cache: 'no-store', redirect: 'error', signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return { configured: cfg.configured, missing: cfg.missing, call, ready, secrets: [cfg.key] };
}
