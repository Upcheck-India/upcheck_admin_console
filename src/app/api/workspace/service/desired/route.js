import { NextResponse } from 'next/server';
import mongo from '../../../../../lib/mongodb';
import { requireService, getPolicy } from '../../../../../lib/workspace/store';
import { resolveCapability, linuxUsername } from '../../../../../lib/workspace/core';
import { newRdpPassword, sealSecret, openSecret } from '../../../../../lib/workspace/guac';

export const dynamic = 'force-dynamic';

// Guest reconciler (root-owned service). Returns the accounts that should exist,
// with sudo entitlement and the per-user RDP credential. Only eligible, active
// staff are listed; absent users must be locked/removed by the guest.
export async function GET(req) {
  const denied = requireService(req, 'guest');
  if (denied) return denied;
  const db = (await mongo).db('resources');
  const policy = await getPolicy(db);
  const users = await db.collection('admin_users').find({}, { projection: { username: 1, role: 1, employmentStatus: 1 } }).limit(1000).toArray();
  const accounts = [];
  for (const u of users) {
    // Desktop account presence does not require a fresh MFA; launch does.
    if (!resolveCapability(u, 'access', policy).allowed) continue;
    const userId = String(u._id);
    let acct = await db.collection('workspace_accounts').findOne({ userId });
    if (!acct) {
      acct = { userId, sealed: sealSecret(process.env.WORKSPACE_CRED_KEY, newRdpPassword()), createdAt: new Date() };
      await db.collection('workspace_accounts').insertOne(acct).catch(() => null);
      acct = await db.collection('workspace_accounts').findOne({ userId });
    }
    accounts.push({
      linux: linuxUsername(userId), display: u.username || userId,
      sudo: resolveCapability(u, 'sudo', policy).allowed,
      password: openSecret(process.env.WORKSPACE_CRED_KEY, acct.sealed),
    });
  }
  const v = await db.collection('workspace_desired').findOne({ _id: 'version' });
  return NextResponse.json({ version: v?.v || 0, accounts }, { headers: { 'Cache-Control': 'no-store' } });
}
