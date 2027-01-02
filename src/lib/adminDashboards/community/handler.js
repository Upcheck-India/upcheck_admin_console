// Request handler for /api/admin-dashboards/community/<path>, written against
// injected dependencies so the whole authorization path can be unit-tested
// without Next.js or MongoDB. runtime.js wires the real ones.
//
// Order of checks (same as the Neerani proxy, plus the tiered RBAC):
//   1. the ERP session (normal admin_token). Bad session: 401, nothing else leaks.
//   2. path+method must be on the allow-list (routes.js), else 404
//   3. every [dashboard, level] pair the route's tier needs (routes.js TIERS), else 403.
//      Interns never resolve to a level on these dashboards (core.js allowedRoles).
//   4. writes need an elevated ("sudo") session, else 403 SUDO_REQUIRED
//   5. the section must be configured, else 503 NOT_CONFIGURED
//   6. inputs are validated and the upstream request is rebuilt from them
//   7. mutating calls write an ERP audit record (outcome included) as well as the service's own
// Answers are { data, meta }. Never a 401 except for a bad ERP session: the app signs out on 401.

import { levelAtLeast } from '../core.js';
import { TIERS, DASHBOARD, POWER_DASHBOARD, matchCommunityRoute, planRequest } from './routes.js';
import { BODY_POWER, POWER_NOTES } from './powerInput.js';
import { CONFIRM_PHRASES, issueConfirmToken, verifyConfirm } from './power/confirm.js';

/** What the service sees in x-staff-id: the person's email, else a stable ERP id. */
export const staffIdOf = (user) => String(user?.email || `erp:${user?._id}`).slice(0, 100);

const clampStatus = (status) => (status === 401 ? 502 : Number.isInteger(status) && status >= 400 && status < 600 ? status : 502);

export function createCommunityHandler({ authenticate, levelFor, getSudo, audit, json, client, getPower, azureInfo, confirmSecret, logger = console }) {
  async function handle(request, { segments, method }) {
    const auth = await authenticate(request);
    if (auth.error) return auth.error;
    const { db, user, token } = auth;

    const matched = matchCommunityRoute(method, segments);
    if (!matched) return json({ error: 'Not found' }, 404);
    const { route, params } = matched;

    const levels = {};
    for (const [dash, need] of TIERS[route.tier]) {
      levels[dash] ??= await levelFor(db, user, dash);
      if (!levelAtLeast(levels[dash], need)) {
        return json({ error: route.tier === 'view' ? 'You do not have access to Community' : 'You do not have permission for this Community action', code: 'FORBIDDEN' }, 403);
      }
    }

    let sudo = false;
    if (route.sudo) {
      sudo = (await getSudo(db, user, token)).active;
      if (!sudo) return json({ error: 'Confirm your identity to continue', code: 'SUDO_REQUIRED' }, 403);
    }

    const staffId = staffIdOf(user);
    const meta = () => ({ level: levels[DASHBOARD] ?? 'read', sudo });

    if (route.kind === 'config') {
      const [community, power] = await Promise.all([
        levels[DASHBOARD] ? levels[DASHBOARD] : levelFor(db, user, DASHBOARD),
        levelFor(db, user, POWER_DASHBOARD),
      ]);
      return json({
        data: {
          configured: client.configured,
          missing: client.configured ? [] : client.missing,
          azure: azureInfo(),
          permissions: { view: true, moderate: levelAtLeast(community, 'write'), power: levelAtLeast(community, 'read') && levelAtLeast(power, 'write') },
        },
        meta: meta(),
      });
    }

    if (!client.configured) {
      return json({ error: 'Community is not configured on this server', code: 'NOT_CONFIGURED', missing: client.missing }, 503);
    }

    let rawBody;
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') rawBody = await request.json().catch(() => undefined);

    const record = (extra) =>
      route.audit
        ? audit(db, user, {
            kind: 'write',
            dashboardId: DASHBOARD,
            method,
            path: `community/${route.op}`,
            ...extra,
          })
        : undefined;

    try {
      if (route.kind === 'power') {
        return await handlePower({ route, request, rawBody, staffId, record, meta });
      }

      const built = planRequest(route, params, new URL(request.url).searchParams, rawBody);
      if (built.error) return json({ error: built.error, code: 'BAD_REQUEST' }, 400);
      const { plan } = built;

      if (route.op === 'state.set') {
        const cur = await getPower().status();
        if (cur.state === 'pausing' || cur.state === 'resuming') {
          return json({ error: `A ${cur.state === 'pausing' ? 'pause' : 'resume'} is in progress. Use the power controls.`, code: 'IN_PROGRESS' }, 409);
        }
      }

      let data;
      try {
        data = await client.call({ ...plan.upstream, staffId });
      } catch (err) {
        await record({ targetType: plan.target?.type ?? null, targetId: plan.target?.id ?? null, outcome: 'error', status: err?.status ?? null, ...(plan.meta ?? {}) });
        throw err;
      }
      await record({ targetType: plan.target?.type ?? null, targetId: plan.target?.id ?? null, outcome: 'ok', ...(plan.meta ?? {}) });
      return json({ data, meta: meta() });
    } catch (err) {
      if (err && (err.name === 'CommunityError' || err.name === 'AzureError' || err.name === 'PowerError')) {
        return json({ error: err.message, code: err.code }, clampStatus(err.status));
      }
      logger.error('community proxy error:', err?.name ?? 'Error');
      return json({ error: 'Unexpected error' }, 500);
    }
  }

  async function handlePower({ route, request, rawBody, staffId, record, meta }) {
    const power = getPower();
    const sp = new URL(request.url).searchParams;

    switch (route.op) {
      case 'power.status': {
        const data = await power.status({ observe: sp.get('observe') === '1', actor: staffId });
        return json({ data: { ...data, notes: POWER_NOTES }, meta: meta() });
      }
      case 'power.challenge': {
        const b = BODY_POWER.challenge(rawBody);
        if (b.error) return json({ error: b.error, code: 'BAD_REQUEST' }, 400);
        const { token, expiresAt } = issueConfirmToken({ secret: confirmSecret, staffId, target: b.value.target });
        return json({ data: { token, expiresAt, phrase: CONFIRM_PHRASES[b.value.target] }, meta: meta() });
      }
      case 'power.pause':
      case 'power.resume': {
        const target = route.op === 'power.pause' ? 'paused' : 'active';
        const b = BODY_POWER.transition(rawBody, target);
        if (b.error) return json({ error: b.error, code: 'BAD_REQUEST' }, 400);
        const ok = verifyConfirm({ secret: confirmSecret, staffId, target, phrase: b.value.confirm, token: b.value.token });
        if (!ok.ok) return json({ error: ok.error, code: 'CONFIRM_REQUIRED' }, 403);
        let result;
        try {
          result = await power.request({ target, actor: staffId, reason: b.value.reason });
        } catch (err) {
          await record({ targetType: 'service', targetId: 'community', outcome: 'error', action: route.op, status: err?.status ?? null });
          throw err;
        }
        await record({ targetType: 'service', targetId: 'community', outcome: result.status === 'started' ? 'ok' : 'noop', action: route.op });
        return json({ data: await power.status({ actor: staffId }), meta: meta() });
      }
      case 'power.tick': {
        const r = await power.tick({ actor: staffId });
        if (r.event) {
          await audit0(record, { action: `power.tick.${r.event}`, outcome: r.event === 'completed' ? 'ok' : 'error' });
        }
        return json({ data: { ...(await power.status({ actor: staffId })), tick: r.status }, meta: meta() });
      }
      case 'power.reconcile': {
        const r = await power.reconcile({ actor: staffId });
        await record({ targetType: 'service', targetId: 'community', action: 'power.reconcile', outcome: r.status });
        return json({ data: { ...(await power.status({ actor: staffId })), reconcile: { status: r.status, reason: r.reason ?? null, result: r.result ?? null } }, meta: meta() });
      }
      default:
        return json({ error: 'Not found' }, 404);
    }
  }

  // Tick results are audited even though the tick route itself is not a "write" route.
  async function audit0(record, extra) {
    await record({ targetType: 'service', targetId: 'community', ...extra });
  }

  return { handle };
}
