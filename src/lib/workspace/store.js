// MongoDB access for the Cloud Workspace module. Collections live in the
// existing `resources` database.
import { createHash } from 'crypto';
import { NextResponse } from 'next/server';
import { getAuthUserResult } from '../auth';
import { resolveCapability } from './core';

const STATE_ID = 'singleton';
export const PROOF_MAX_AGE_MS = 8 * 3600e3;
export const FRESH_MFA_MS = 10 * 60e3;

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Same-origin check for state-changing requests (defence in depth on top of SameSite).
export function sameOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  try { return new URL(origin).host === host; } catch { return false; }
}

export async function getPolicy(db) {
  return (await db.collection('workspace_policy').findOne({ _id: 'singleton' })) || { roles: {}, members: {} };
}

// Workspace-only strong sign-in proof, written by the Identity OIDC callback.
// Bound to the ERP session token (hashed) and user; requires amr to include mfa.
export async function getProof(db, user, req) {
  const token = req.cookies.get('admin_token')?.value;
  if (!token) return null;
  const p = await db.collection('workspace_proofs').findOne({ userId: String(user._id), sessionHash: sha256(token) });
  if (!p || !p.mfa || p.expiresAt < new Date()) return null;
  if (Date.now() - new Date(p.authTime).getTime() > PROOF_MAX_AGE_MS) return null;
  return p;
}
export const isFresh = (p) => !!p && Date.now() - new Date(p.authTime).getTime() <= FRESH_MFA_MS;

// Resolves session + policy + capability. Returns {error} (NextResponse) or ctx.
export async function requireWorkspace(req, cap, { fresh = false } = {}) {
  const r = await getAuthUserResult(req);
  if (r.status === 'db_unavailable') return { error: NextResponse.json({ error: 'Service unavailable' }, { status: 503 }) };
  if (r.status !== 'ok') return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const { user, db } = r;
  const proof = await getProof(db, user, req);
  const policy = await getPolicy(db);
  const res = resolveCapability(user, cap, policy, { strongAuth: !!proof });
  if (!res.allowed) {
    const needsSso = res.reason === 'strong sign-in required';
    return { error: NextResponse.json({ error: needsSso ? 'Workspace sign-in required' : 'Forbidden', reason: res.reason, needsSso }, { status: needsSso ? 401 : 403 }) };
  }
  if (fresh && !isFresh(proof)) return { error: NextResponse.json({ error: 'Fresh MFA required', needsSso: true }, { status: 401 }) };
  return { user, db, proof, policy };
}

export async function audit(db, { actor, action, target = null, before = null, after = null, reason = '', reqId = null }) {
  try {
    await db.collection('workspace_audit').insertOne({
      at: new Date(), actorId: actor?._id ? String(actor._id) : 'system', actorName: actor?.username || 'system',
      action, target: target ? String(target) : null, before, after, reason: String(reason).slice(0, 500), reqId,
    });
  } catch (e) { console.error('workspace audit failed', e); }
}

export async function getState(db) {
  const s = await db.collection('workspace_state').findOne({ _id: STATE_ID });
  return s || { _id: STATE_ID, state: 'stopped', usedMs: 0, version: 0, leaseExpiresAt: null, lastTickAt: null, lastActivityAt: null };
}

// Atomic compare-and-set on version. Returns the new state doc or null if lost the race.
export async function casState(db, prev, patch) {
  const next = { ...patch, version: (prev.version || 0) + 1 };
  const filter = prev.version ? { _id: STATE_ID, version: prev.version } : { _id: STATE_ID, version: { $exists: false } };
  try {
    if (!prev.version) {
      const r = await db.collection('workspace_state').updateOne(filter, { $set: next }, { upsert: true });
      return r.matchedCount || r.upsertedCount ? { ...prev, ...next } : null;
    }
    const r = await db.collection('workspace_state').updateOne(filter, { $set: next });
    return r.matchedCount ? { ...prev, ...next } : null;
  } catch (e) {
    if (e.code === 11000) return null; // lost upsert race
    throw e;
  }
}

const ALLOCATED = new Set(['running', 'starting', 'stopping', 'deallocating', 'stopped']); // 'stopped' = still billed
// Accumulate allocated time since last tick from the authoritative Azure state.
export async function reconcile(db, azureState, now = Date.now()) {
  for (let i = 0; i < 3; i++) {
    const prev = await getState(db);
    const last = prev.lastTickAt ? new Date(prev.lastTickAt).getTime() : null;
    const billed = last && (ALLOCATED.has(azureState) || ALLOCATED.has(prev.azureState));
    const usedMs = (prev.usedMs || 0) + (billed ? Math.max(0, now - last) : 0);
    const booting = prev.state === 'starting' && azureState === 'deallocated' && prev.startedAt && now - new Date(prev.startedAt).getTime() < 5 * 60e3;
    if (booting) return prev; // Azure may lag right after the start call
    const state = azureState === 'unknown' ? prev.state : azureState === 'deallocated' ? 'stopped' : azureState;
    const next = await casState(db, prev, { usedMs, lastTickAt: new Date(now), azureState, state,
      ...(azureState === 'deallocated' ? { leaseExpiresAt: null } : {}) });
    if (next) return next;
  }
  return getState(db);
}

// Service-to-service auth (guest agent / watchdog). Tokens live only in ERP env
// and on the respective machine; they cannot start, resize or deallocate the VM.
import { safeEqual } from './guac';
export function requireService(req, which) {
  const env = which === 'guest' ? process.env.WORKSPACE_SERVICE_TOKEN_GUEST : process.env.WORKSPACE_SERVICE_TOKEN_WATCHDOG;
  const got = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!env || env.length < 32 || !got || !safeEqual(got, env)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}
