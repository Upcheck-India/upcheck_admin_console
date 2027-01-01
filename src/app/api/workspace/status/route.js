import { NextResponse } from 'next/server';
import { requireWorkspace, reconcile } from '../../../../lib/workspace/store';
import { getPowerState, azureConfigured } from '../../../../lib/workspace/azure';
import { resolveCapability } from '../../../../lib/workspace/core';
import { POOL_HOURS } from '../../../../lib/workspace/core';

export const dynamic = 'force-dynamic';

export async function GET(req) {
  const ctx = await requireWorkspace(req, 'access');
  if (ctx.error) return ctx.error;
  const { user, db, policy } = ctx;
  const azure = azureConfigured() ? await getPowerState() : 'unknown';
  const st = await reconcile(db, azure);
  const sessions = await db.collection('workspace_sessions').find({ expiresAt: { $gt: new Date() } }).toArray();
  const cap = (c) => resolveCapability(user, c, policy).allowed;
  const canManage = cap('manage');
  return NextResponse.json({
    configured: azureConfigured(),
    state: st.state, azureState: azure,
    spec: { vcpu: 4, ramGb: 16, diskGb: 512 },
    leaseExpiresAt: st.leaseExpiresAt || null,
    usedHours: +(st.usedMs / 3600e3).toFixed(2),
    remainingHours: +Math.max(0, POOL_HOURS - st.usedMs / 3600e3).toFixed(2),
    activeSessions: sessions.length,
    sessionNames: canManage ? sessions.map((s) => s.username) : undefined,
    can: { power: cap('power'), manage: canManage, sudo: cap('sudo') },
  }, { headers: { 'Cache-Control': 'no-store' } });
}
