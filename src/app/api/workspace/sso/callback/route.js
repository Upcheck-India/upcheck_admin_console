import { NextResponse } from 'next/server';
import { getAuthUserResult } from '../../../../../lib/auth';
import { getClient, isStrong, ISSUER } from '../../../../../lib/workspace/oidc';
import { sha256, audit } from '../../../../../lib/workspace/store';

export const dynamic = 'force-dynamic';
const back = (req, q) => NextResponse.redirect(new URL(`/console/workspace?${q}`, req.url));

export async function GET(req) {
  const r = await getAuthUserResult(req);
  if (r.status !== 'ok') return NextResponse.redirect(new URL('/login', req.url));
  const { user, db } = r;
  const params = Object.fromEntries(new URL(req.url).searchParams);
  if (!params.state) return back(req, 'sso=invalid');
  // One-use transaction, consumed atomically.
  const tx = await db.collection('workspace_oidc_tx').findOneAndDelete({ stateHash: sha256(params.state), expiresAt: { $gt: new Date() } });
  const t = tx?.value ?? tx;
  const sessionHash = sha256(req.cookies.get('admin_token')?.value || '');
  if (!t || t.userId !== String(user._id) || t.sessionHash !== sessionHash) return back(req, 'sso=invalid');
  try {
    const client = await getClient();
    const ts = await client.callback(process.env.WORKSPACE_OIDC_REDIRECT_URI, params,
      { state: params.state, nonce: t.nonce, code_verifier: t.verifier, max_age: t.fresh ? 300 : 900 });
    const claims = ts.claims();
    const strong = isStrong(claims, { maxAgeMs: (t.fresh ? 300 : 900) * 1000 + 30e3 });
    if (!strong.ok) { await audit(db, { actor: user, action: 'sso.denied', reason: strong.reason }); return back(req, 'sso=weak'); }

    // Link: immutable (issuer, sub). First link requires a verified email matching this ERP user.
    const links = db.collection('workspace_identity_links');
    const issuer = ISSUER();
    const existing = await links.findOne({ issuer, sub: claims.sub });
    if (existing && existing.userId !== String(user._id)) { await audit(db, { actor: user, action: 'sso.link.conflict' }); return back(req, 'sso=conflict'); }
    if (!existing) {
      const mine = await links.findOne({ userId: String(user._id), issuer });
      if (mine) return back(req, 'sso=conflict');
      const okEmail = claims.email_verified === true && user.email && String(claims.email).toLowerCase() === String(user.email).toLowerCase();
      if (!okEmail) { await audit(db, { actor: user, action: 'sso.link.denied' }); return back(req, 'sso=unlinked'); }
      try { await links.insertOne({ issuer, sub: claims.sub, userId: String(user._id), at: new Date() }); }
      catch { return back(req, 'sso=conflict'); }
      await audit(db, { actor: user, action: 'sso.link', target: claims.sub });
    }
    await db.collection('workspace_proofs').updateOne(
      { userId: String(user._id), sessionHash },
      { $set: { sub: claims.sub, mfa: true, amr: claims.amr, authTime: new Date(claims.auth_time * 1000), expiresAt: new Date(Date.now() + 8 * 3600e3) } },
      { upsert: true },
    );
    await audit(db, { actor: user, action: 'sso.ok' });
    return back(req, 'sso=ok');
  } catch (e) {
    console.error('workspace sso callback failed', e?.message);
    return back(req, 'sso=error');
  }
}
