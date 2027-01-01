#!/usr/bin/env node
// Workspace launch service (on the VM, bound to 127.0.0.1:8090, reached only via Cloudflare Tunnel).
// POST /launch (form: grant) -> validate Cf-Access-Jwt-Assertion (sig, iss, aud, exp)
// -> ERP redeem (one-use grant, ACL recheck, subject must match) -> Guacamole /api/tokens (POST)
// -> hand the Guacamole auth token to the same-origin client. Nothing secret goes in a URL.
// Env (/etc/upcheck-workspace/launch.env, 600): ERP_URL, GUEST_TOKEN, CF_TEAM_DOMAIN, CF_AUD, GUAC_URL
import http from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const E = process.env;
for (const k of ['ERP_URL', 'GUEST_TOKEN', 'CF_TEAM_DOMAIN', 'CF_AUD', 'WORKSPACE_HOSTNAME']) if (!E[k]) { console.error('missing', k); process.exit(2); }
const GUAC = E.GUAC_URL || 'http://127.0.0.1:8080/guacamole';
const ISS = `https://${E.CF_TEAM_DOMAIN}`;
const JWKS = createRemoteJWKSet(new URL(`${ISS}/cdn-cgi/access/certs`));

const page = (res, code, html) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' }); res.end(html); };
const fail = (res, code, msg) => page(res, code, `<!doctype html><title>Workspace</title><p>${msg}</p><p>Return to the ERP and choose <b>Open desktop</b> again.</p>`);

async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 4096) throw new Error('too large'); } return new URLSearchParams(s);
}

http.createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || req.url !== '/launch') return fail(res, 404, 'Not found.');
    const jwt = req.headers['cf-access-jwt-assertion'];
    if (!jwt) return fail(res, 401, 'Not signed in.');
    const { payload } = await jwtVerify(String(jwt), JWKS, { issuer: ISS, audience: E.CF_AUD });
    // Access identity from the Upcheck Identity OIDC IdP: subject is in the upstream identity.
    let accessSub = payload.oidc_fields?.sub || payload.custom?.sub || null;
    if (!accessSub) {
      // Upstream IdP claims are exposed via Access get-identity (same host, same Access cookie).
      const cookie = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('CF_Authorization='));
      if (cookie) {
        const gi = await fetch(`https://${E.WORKSPACE_HOSTNAME}/cdn-cgi/access/get-identity`, { headers: { cookie }, signal: AbortSignal.timeout(10000) });
        if (gi.ok) { const id = await gi.json(); if (id.email === payload.email) accessSub = id.oidc_fields?.sub || null; }
      }
    }
    if (!accessSub) return fail(res, 403, 'Identity not recognised.');
    const grant = (await body(req)).get('grant');
    if (!grant || grant.length > 100) return fail(res, 400, 'Launch link missing or expired.');
    const r = await fetch(`${E.ERP_URL}/api/workspace/service/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${E.GUEST_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant, accessSub }), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return fail(res, 403, 'Launch link expired or not permitted.');
    const { data } = await r.json();
    const t = await fetch(`${GUAC}/api/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data }) });
    if (!t.ok) return fail(res, 502, 'Desktop gateway refused the session.');
    const { authToken } = await t.json();
    // Guacamole's web app reads its token from localStorage "GUAC_AUTH"; set it same-origin, then open.
    const tok = JSON.stringify({ authToken, username: '', dataSource: 'json', availableDataSources: ['json'] });
    return page(res, 200, `<!doctype html><meta charset="utf-8"><title>Opening workspace…</title><p>Opening your desktop…</p>
<script>localStorage.setItem('GUAC_AUTH', ${JSON.stringify(tok)});location.replace('/guacamole/#/');</script>`);
  } catch (e) {
    console.error('launch error', e.code || e.name);
    return fail(res, 401, 'Sign-in could not be verified.');
  }
}).listen(8090, '127.0.0.1', () => console.log('launch service on 127.0.0.1:8090'));
