import { NextResponse } from 'next/server';
import { getAuthUserResult } from '../../../../../lib/auth';
import { getClient, newTx, challenge, oidcConfigured } from '../../../../../lib/workspace/oidc';
import { sha256, audit } from '../../../../../lib/workspace/store';
import { resolveCapability } from '../../../../../lib/workspace/core';
import { getPolicy } from '../../../../../lib/workspace/store';

export const dynamic = 'force-dynamic';

// GET: begin workspace sign-in (requires an existing internal ERP session).
export async function GET(req) {
  const r = await getAuthUserResult(req);
  if (r.status !== 'ok') return NextResponse.redirect(new URL('/login', req.url));
  const { user, db } = r;
  if (!oidcConfigured()) return NextResponse.json({ error: 'Workspace sign-in not configured' }, { status: 503 });
  // Only eligible staff may even start (strong auth is checked after callback).
  const allowed = resolveCapability(user, 'access', await getPolicy(db));
  if (!allowed.allowed) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const fresh = new URL(req.url).searchParams.get('fresh') === '1';
  const tx = newTx();
  await db.collection('workspace_oidc_tx').insertOne({
    stateHash: sha256(tx.state), nonce: tx.nonce, verifier: tx.verifier, fresh,
    userId: String(user._id), sessionHash: sha256(req.cookies.get('admin_token')?.value || ''),
    createdAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60e3),
  });
  const client = await getClient();
  const url = client.authorizationUrl({
    scope: 'openid email', state: tx.state, nonce: tx.nonce,
    code_challenge: challenge(tx.verifier), code_challenge_method: 'S256',
    max_age: fresh ? 300 : 900, ...(fresh ? { prompt: 'login' } : {}),
    login_hint: user.email || undefined,
  });
  await audit(db, { actor: user, action: 'sso.start' });
  return NextResponse.redirect(url);
}
