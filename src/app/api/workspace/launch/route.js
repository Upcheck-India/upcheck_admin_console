import { NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import { requireWorkspace, sameOrigin, getState, audit } from '../../../../lib/workspace/store';
import { hashToken } from '../../../../lib/workspace/guac';
import { MAX_SESSIONS } from '../../../../lib/workspace/core';

// Issues a one-use, 60s launch grant. The browser POSTs it (form body, never the URL)
// to the workspace host, where Cloudflare Access has already authenticated the user.
export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 });
  const ctx = await requireWorkspace(req, 'access');
  if (ctx.error) return ctx.error;
  const { user, db, proof } = ctx;
  const host = process.env.WORKSPACE_HOST;
  if (!host) return NextResponse.json({ error: 'Workspace not configured' }, { status: 503 });
  const st = await getState(db);
  if (st.state !== 'running') return NextResponse.json({ error: 'Workspace is not running' }, { status: 409 });
  const active = await db.collection('workspace_sessions').countDocuments({ expiresAt: { $gt: new Date() } });
  if (active >= MAX_SESSIONS) return NextResponse.json({ error: 'Workspace is at capacity' }, { status: 409 });
  const grant = randomBytes(32).toString('base64url');
  await db.collection('workspace_launch_grants').insertOne({
    hash: hashToken(grant), userId: String(user._id), sub: proof.sub,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 60e3), used: false,
  });
  await audit(db, { actor: user, action: 'launch.grant' });
  return NextResponse.json({ action: `${host}/launch`, grant });
}
