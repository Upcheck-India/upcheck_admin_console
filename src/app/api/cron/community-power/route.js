// /api/cron/community-power
//
// Called by a scheduler (not by vercel.json; see docs/community-admin.md) with
// the header `x-cron-secret: $COMMUNITY_CRON_SECRET`. No ERP session is involved,
// so this path is deliberately outside /api/admin* (which requires one).
// Advances an unfinished pause/resume, otherwise reconciles PostgreSQL.

import { NextResponse } from 'next/server';
import { runCron, verifyCronSecret } from '../../../../lib/adminDashboards/community/cron.js';
import { getCommunityRuntime } from '../../../../lib/adminDashboards/community/runtime.js';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const reply = (body, status) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function handle(request) {
  const check = verifyCronSecret(request.headers.get('x-cron-secret'));
  if (check === 'not_configured') return reply({ error: 'Not configured' }, 503);
  if (check !== 'ok') return reply({ error: 'Forbidden' }, 403);
  try {
    const { power, db, audit, client } = await getCommunityRuntime();
    if (!client.configured) return reply({ error: 'Community is not configured' }, 503);
    const cronUser = { _id: 'system:erp-cron', username: 'community-cron' };
    const result = await runCron({
      power,
      record: (extra) => audit(db, cronUser, { kind: 'write', dashboardId: 'community', method: 'CRON', path: 'community/cron', targetType: 'service', targetId: 'community', ...extra }),
    });
    return reply({ ok: true, ...result }, 200);
  } catch (err) {
    console.error('community cron failure:', err?.name ?? 'Error');
    return reply({ error: 'Unexpected error' }, 500);
  }
}

export const GET = handle;
export const POST = handle;
