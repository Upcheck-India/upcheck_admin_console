// Scheduled entry point for the power controls. Invoked by an external
// scheduler (NOT a vercel.json cron entry; see docs/community-admin.md) with the
// header `x-cron-secret: $COMMUNITY_CRON_SECRET`. Each run does one thing:
//   - a pause/resume is in flight  -> advance it one slice (finishes a transition the browser abandoned)
//   - otherwise                    -> reconcile (stop PostgreSQL again if Azure auto-restarted it)

import crypto from 'node:crypto';

const digest = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest();

/** 'not_configured' when the env secret is unset (the route then refuses everything), 'denied' on mismatch. */
export function verifyCronSecret(headerValue, env = process.env) {
  const expected = String(env.COMMUNITY_CRON_SECRET ?? '').trim();
  if (!expected) return 'not_configured';
  if (typeof headerValue !== 'string' || !headerValue) return 'denied';
  return crypto.timingSafeEqual(digest(headerValue), digest(expected)) ? 'ok' : 'denied';
}

export const CRON_ACTOR = 'system:erp-cron';

export async function runCron({ power, record }) {
  const st = await power.status();
  if (st.state === 'pausing' || st.state === 'resuming') {
    const r = await power.tick({ actor: CRON_ACTOR });
    if (r.event) await record?.({ action: `power.tick.${r.event}`, outcome: r.event === 'completed' ? 'ok' : 'error' });
    return { action: 'tick', status: r.status };
  }
  const r = await power.reconcile({ actor: CRON_ACTOR });
  if (r.event) await record?.({ action: 'power.reconcile', outcome: r.status });
  return { action: 'reconcile', status: r.status, reason: r.reason ?? null };
}
