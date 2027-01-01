import { NextResponse } from 'next/server';
import mongo from '../../../../../lib/mongodb';
import { requireService, reconcile } from '../../../../../lib/workspace/store';
import { watchdogDecision } from '../../../../../lib/workspace/core';

export const dynamic = 'force-dynamic';

// Watchdog (separate machine, own Azure identity) posts the observed Azure power state
// and receives the decision. The watchdog performs any deallocation itself.
export async function POST(req) {
  const denied = requireService(req, 'watchdog');
  if (denied) return denied;
  const db = (await mongo).db('resources');
  const { azureState } = await req.json().catch(() => ({}));
  const now = Date.now();
  const st = await reconcile(db, String(azureState || 'unknown'), now);
  await db.collection('workspace_watchdog').updateOne({ _id: 'heartbeat' }, { $set: { at: new Date(now), azureState } }, { upsert: true });
  const active = await db.collection('workspace_sessions').countDocuments({ expiresAt: { $gt: new Date(now) } });
  let decision = 'none';
  if (['running', 'starting'].includes(st.state)) {
    // lastActivityAt is set when the VM became running and refreshed by guest heartbeats with live sessions.
    const started = st.lastActivityAt ? new Date(st.lastActivityAt).getTime() : now;
    decision = watchdogDecision({
      now, leaseExpiresAt: st.leaseExpiresAt ? new Date(st.leaseExpiresAt).getTime() : null,
      lastActivityAt: started, activeSessions: active, usedMs: st.usedMs || 0,
    });
    if (st.forceStopAt && now >= new Date(st.forceStopAt).getTime()) decision = 'deallocate';
  }
  return NextResponse.json({
    decision, state: st.state, leaseExpiresAt: st.leaseExpiresAt || null,
    usedMs: st.usedMs || 0, forceStopAt: st.forceStopAt || null,
  });
}
