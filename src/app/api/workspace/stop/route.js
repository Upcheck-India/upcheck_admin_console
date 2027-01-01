import { NextResponse } from 'next/server';
import { requireWorkspace, sameOrigin, getState, casState, isFresh, audit } from '../../../../lib/workspace/store';
import { deallocateVm, azureConfigured } from '../../../../lib/workspace/azure';
import { evaluateStop, resolveCapability } from '../../../../lib/workspace/core';

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 });
  const ctx = await requireWorkspace(req, 'power');
  if (ctx.error) return ctx.error;
  const { user, db, proof, policy } = ctx;
  if (!azureConfigured()) return NextResponse.json({ error: 'Workspace not provisioned' }, { status: 503 });
  const body = await req.json().catch(() => ({}));
  const sessions = await db.collection('workspace_sessions').find({ expiresAt: { $gt: new Date() } }).toArray();
  const isManager = resolveCapability(user, 'manage', policy).allowed;
  const v = evaluateStop({ actorId: user._id, activeSessionUserIds: sessions.map((s) => s.userId), isManager, freshMfa: isFresh(proof) });
  if (!v.ok) return NextResponse.json({ error: v.reason }, { status: 409 });
  const prev = await getState(db);
  if (v.forced) {
    // Warn first: the watchdog deallocates when forceStopAt passes.
    const at = new Date(Date.now() + v.warnMs);
    await casState(db, prev, { forceStopAt: at, forceStopReason: String(body.reason || '').slice(0, 300) });
    await audit(db, { actor: user, action: 'stop.forced.scheduled', reason: body.reason, after: { at } });
    return NextResponse.json({ ok: true, forced: true, forceStopAt: at });
  }
  await deallocateVm().catch(() => null);
  await casState(db, prev, { state: 'deallocating', leaseExpiresAt: null });
  await audit(db, { actor: user, action: 'stop' });
  return NextResponse.json({ ok: true, state: 'deallocating' });
}
