import { NextResponse } from 'next/server';
import { requireWorkspace } from '../../../../lib/workspace/store';

export async function GET(req) {
  const ctx = await requireWorkspace(req, 'manage');
  if (ctx.error) return ctx.error;
  const limit = Math.min(100, Math.max(1, Number(new URL(req.url).searchParams.get('limit')) || 50));
  const before = new URL(req.url).searchParams.get('before');
  const q = before && !Number.isNaN(Date.parse(before)) ? { at: { $lt: new Date(before) } } : {};
  const rows = await ctx.db.collection('workspace_audit').find(q).sort({ at: -1 }).limit(limit).toArray();
  return NextResponse.json({ events: rows.map(({ _id, ...r }) => r) });
}
