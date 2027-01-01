import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import mongo from '../../../../../lib/mongodb';
import { requireService, getPolicy, audit } from '../../../../../lib/workspace/store';
import { hashToken, buildGuacData, openSecret } from '../../../../../lib/workspace/guac';
import { resolveCapability, linuxUsername } from '../../../../../lib/workspace/core';

// Called by the VM launch service after it validated the Cloudflare Access JWT.
// Body: { grant, accessSub }  (accessSub = Identity subject asserted by Access).
// The grant is consumed atomically; ACL, link and power state are rechecked.
export async function POST(req) {
  const denied = requireService(req, 'guest');
  if (denied) return denied;
  const db = (await mongo).db('resources');
  const { grant, accessSub } = await req.json().catch(() => ({}));
  if (!grant || !accessSub) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  const r = await db.collection('workspace_launch_grants').findOneAndUpdate(
    { hash: hashToken(grant), used: false, expiresAt: { $gt: new Date() } }, { $set: { used: true, usedAt: new Date() } });
  const g = r?.value ?? r;
  if (!g || !g.userId) return NextResponse.json({ error: 'Invalid grant' }, { status: 403 });
  // The Access identity must be the same Identity subject that proved MFA for this member.
  if (g.sub !== accessSub) { await audit(db, { actor: { _id: g.userId }, action: 'launch.denied', reason: 'subject mismatch' }); return NextResponse.json({ error: 'Forbidden' }, { status: 403 }); }
  const ids = ObjectId.isValid(g.userId) ? [g.userId, new ObjectId(g.userId)] : [g.userId];
  const user = await db.collection('admin_users').findOne({ _id: { $in: ids } }, { projection: { password: 0 } });
  const link = await db.collection('workspace_identity_links').findOne({ userId: g.userId, sub: accessSub });
  const allowed = user && link && resolveCapability(user, 'access', await getPolicy(db)).allowed;
  if (!allowed) { await audit(db, { actor: { _id: g.userId }, action: 'launch.denied', reason: 'acl' }); return NextResponse.json({ error: 'Forbidden' }, { status: 403 }); }
  const acct = await db.collection('workspace_accounts').findOne({ userId: g.userId });
  if (!acct?.sealed) return NextResponse.json({ error: 'Account not provisioned yet' }, { status: 409 });
  const uname = linuxUsername(g.userId);
  const data = buildGuacData({
    keyHex: process.env.WORKSPACE_GUAC_KEY, username: uname, expiresMs: Date.now() + 60e3,
    hostname: process.env.WORKSPACE_RDP_HOST || '127.0.0.1', rdpUser: uname,
    rdpPassword: openSecret(process.env.WORKSPACE_CRED_KEY, acct.sealed),
  });
  await db.collection('workspace_sessions').updateOne({ userId: g.userId }, { $set: { userId: g.userId, username: user.username, expiresAt: new Date(Date.now() + 10 * 60e3) } }, { upsert: true });
  await audit(db, { actor: user, action: 'launch' });
  return NextResponse.json({ data });
}
