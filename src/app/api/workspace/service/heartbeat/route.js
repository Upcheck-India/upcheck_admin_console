import { NextResponse } from 'next/server';
import mongo from '../../../../../lib/mongodb';
import { requireService } from '../../../../../lib/workspace/store';
import { linuxUsername } from '../../../../../lib/workspace/core';

// Guest agent: { sessions: [linuxUsername,...], lastInputAgeSec }. Refreshes presence.
export async function POST(req) {
  const denied = requireService(req, 'guest');
  if (denied) return denied;
  const db = (await mongo).db('resources');
  const b = await req.json().catch(() => ({}));
  const names = Array.isArray(b.sessions) ? b.sessions.slice(0, 20).map(String) : [];
  const now = Date.now();
  const members = await db.collection('workspace_sessions').find({}).toArray();
  const live = members.filter((m) => names.includes(linuxUsername(m.userId)));
  await db.collection('workspace_sessions').updateMany({ userId: { $in: live.map((m) => m.userId) } }, { $set: { expiresAt: new Date(now + 3 * 60e3) } });
  const idleSec = Number.isFinite(b.lastInputAgeSec) ? Math.max(0, b.lastInputAgeSec) : null;
  const patch = { at: new Date(now), sessions: live.length };
  if (live.length) patch.lastActivityAt = new Date(now - (idleSec ?? 0) * 1000);
  await db.collection('workspace_watchdog').updateOne({ _id: 'guest' }, { $set: patch }, { upsert: true });
  if (live.length) await db.collection('workspace_state').updateOne({ _id: 'singleton' }, { $set: { lastActivityAt: patch.lastActivityAt } });
  return NextResponse.json({ ok: true });
}
