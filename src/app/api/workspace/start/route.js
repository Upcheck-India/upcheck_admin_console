import { NextResponse } from 'next/server';
import { requireWorkspace, sameOrigin, getState, casState, reconcile, audit } from '../../../../lib/workspace/store';
import { getPowerState, startVm, azureConfigured } from '../../../../lib/workspace/azure';
import { evaluateStart, BOOT_SHUTDOWN_RESERVE_MS } from '../../../../lib/workspace/core';

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 });
  const ctx = await requireWorkspace(req, 'power');
  if (ctx.error) return ctx.error;
  const { user, db } = ctx;
  if (!azureConfigured()) return NextResponse.json({ error: 'Workspace not provisioned' }, { status: 503 });
  const body = await req.json().catch(() => ({}));
  const leaseHours = Number(body.leaseHours);

  const azure = await getPowerState();
  const prev = await reconcile(db, azure);
  const hb = await db.collection('workspace_watchdog').findOne({ _id: 'heartbeat' });
  const watchdogHealthy = !!hb && Date.now() - new Date(hb.at).getTime() < 5 * 60e3;
  const budget = await db.collection('workspace_policy').findOne({ _id: 'budget' });
  const verdict = evaluateStart({
    leaseHours, usedMs: prev.usedMs || 0, azureState: azure, watchdogHealthy,
    creditKnown: !!budget?.creditOk, budgetOk: !!budget?.creditOk && !budget?.halt, state: prev.state,
  });
  if (!verdict.ok) {
    await audit(db, { actor: user, action: 'start.denied', reason: verdict.reason });
    return NextResponse.json({ error: verdict.reason }, { status: 409 });
  }
  if (verdict.idempotent) return NextResponse.json({ ok: true, state: prev.state });

  const expires = new Date(Date.now() + leaseHours * 3600e3);
  const next = await casState(db, prev, { state: 'starting', leaseExpiresAt: expires, leaseOwner: String(user._id), lastActivityAt: new Date(), startedAt: new Date() });
  if (!next) return NextResponse.json({ ok: true, state: 'starting', note: 'another start won' }); // idempotent
  try {
    await startVm();
  } catch (e) {
    await casState(db, next, { state: 'stopped', leaseExpiresAt: null });
    return NextResponse.json({ error: 'Start failed' }, { status: 502 });
  }
  await audit(db, { actor: user, action: 'start', after: { leaseHours, reserveMs: BOOT_SHUTDOWN_RESERVE_MS } });
  return NextResponse.json({ ok: true, state: 'starting', leaseExpiresAt: expires });
}
