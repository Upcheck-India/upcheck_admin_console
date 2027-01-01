// Workspace-only OIDC (Upcheck Identity). Authorization code + PKCE S256,
// state, nonce, RFC 9207 iss check. Tokens are never stored or sent to the client;
// only the verified claims needed for the workspace proof are kept.
import { Issuer, generators } from 'openid-client';

export const oidcConfigured = () =>
  !!(process.env.WORKSPACE_OIDC_CLIENT_ID && process.env.WORKSPACE_OIDC_CLIENT_SECRET && process.env.WORKSPACE_OIDC_REDIRECT_URI);

export const ISSUER = () => process.env.WORKSPACE_OIDC_ISSUER || 'https://accounts.upcheck.in';

let clientP;
export function getClient() {
  if (!clientP) {
    clientP = Issuer.discover(ISSUER()).then((issuer) => new issuer.Client({
      client_id: process.env.WORKSPACE_OIDC_CLIENT_ID,
      client_secret: process.env.WORKSPACE_OIDC_CLIENT_SECRET,
      redirect_uris: [process.env.WORKSPACE_OIDC_REDIRECT_URI],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: process.env.WORKSPACE_OIDC_ID_TOKEN_ALG || 'ES256', // Upcheck Identity signs ID tokens with ES256 only
    })).catch((e) => { clientP = null; throw e; });
  }
  return clientP;
}

export const newTx = () => ({
  state: generators.state(), nonce: generators.nonce(), verifier: generators.codeVerifier(),
});
export const challenge = (v) => generators.codeChallenge(v);

// Pure: does a verified claim set count as strong (MFA) authentication?
export function isStrong(claims, { maxAgeMs, now = Date.now() } = {}) {
  const amr = Array.isArray(claims?.amr) ? claims.amr : [];
  if (!amr.includes('mfa')) return { ok: false, reason: 'no mfa in amr' };
  if (typeof claims.auth_time !== 'number') return { ok: false, reason: 'no auth_time' };
  if (maxAgeMs && now - claims.auth_time * 1000 > maxAgeMs) return { ok: false, reason: 'auth too old' };
  return { ok: true };
}
