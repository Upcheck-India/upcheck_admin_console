import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { requireWorkspace, sameOrigin, getPolicy, audit } from '../../../../lib/workspace/store';
import { CAPS, canMutateRules, DEFAULT_ROLE_RULES } from '../../../../lib/workspace/core';

const DECISIONS = ['allow', 'deny', 'inherit'];
const ROLES = Object.keys(DEFAULT_ROLE_RULES);

export async function GET(req) {
  const ctx = await requireWorkspace(req, 'manage');
  if (ctx.error) return ctx.error;
  const { db, policy } = ctx;
  const users = await db.collection('admin_users')
    .find({}, { projection: { username: 1, role: 1, employmentStatus: 1 } }).limit(500).toArray();
  return NextResponse.json({ policy: { roles: policy.roles || {}, members: policy.members || {} }, defaults: DEFAULT_ROLE_RULES, users });
}

// body: { type: 'role'|'member', id, cap, decision, reason }
export async function PATCH(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 });
  const ctx = await requireWorkspace(req, 'manage', { fresh: true });
  if (ctx.error) return ctx.error;
  const { user, db } = ctx;
  const b = await req.json().catch(() => ({}));
  const reason = String(b.reason || '').trim();
  if (!['role', 'member'].includes(b.type) || !CAPS.includes(b.cap) || !DECISIONS.includes(b.decision) || !b.id || !reason) {
    return NextResponse.json({ error: 'Invalid request (type, id, cap, decision, reason required)' }, { status: 400 });
  }
  if (b.type === 'role' && !ROLES.includes(b.id)) return NextResponse.json({ error: 'Unknown role' }, { status: 400 });
  if (b.type === 'role' && b.cap === 'sudo' && b.decision === 'allow' && b.confirmBroad !== true) {
    return NextResponse.json({ error: 'Confirm broad sudo grant (confirmBroad)' }, { status: 400 });
  }
  const m = canMutateRules({ actor: user, targetUserId: b.type === 'member' ? b.id : null, strongFresh: true });
  if (!m.ok) return NextResponse.json({ error: m.reason }, { status: 403 });
  if (b.type === 'member') {
    const ids = ObjectId.isValid(b.id) ? [b.id, new ObjectId(b.id)] : [b.id];
    const target = await db.collection('admin_users').findOne({ _id: { $in: ids } }, { projection: { _id: 1 } })
      .catch(() => null);
    if (!target) return NextResponse.json({ error: 'Unknown member' }, { status: 404 });
  }
  const key = b.type === 'role' ? 'roles' : 'members';
  const before = ((await getPolicy(db))[key] || {})[b.id]?.[b.cap] ?? 'inherit';
  const path = `${key}.${String(b.id).replace(/[.$]/g, '_')}.${b.cap}`;
  await db.collection('workspace_policy').updateOne(
    { _id: 'singleton' },
    b.decision === 'inherit' ? { $unset: { [path]: '' } } : { $set: { [path]: b.decision, updatedAt: new Date() } },
    { upsert: true },
  );
  if (b.cap === 'sudo' || b.cap === 'access') {
    await db.collection('workspace_desired').updateOne({ _id: 'version' }, { $inc: { v: 1 }, $set: { at: new Date() } }, { upsert: true });
  }
  await audit(db, { actor: user, action: `access.${b.type}`, target: b.id, before: { [b.cap]: before }, after: { [b.cap]: b.decision }, reason });
  return NextResponse.json({ ok: true, pendingSync: b.cap === 'sudo' || b.cap === 'access' });
}
