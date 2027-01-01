#!/usr/bin/env node
// Upcheck Cloud Workspace watchdog. Runs on the existing operations VM (NOT the workspace).
// Identity: its own Azure service principal with read/instanceView/deallocate on the ONE VM.
// Env (from a 600 env file): ERP_URL, WATCHDOG_TOKEN, AZURE_VM_ID and either
//   AZURE_USE_MSI=1 + AZURE_MSI_CLIENT_ID (user-assigned managed identity, preferred: no secret), or
//   AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET. Optional: STATE_FILE, INTERVAL_SEC (default 60).
import { readFileSync, writeFileSync } from 'node:fs';

const E = process.env, API = '2024-07-01';
const MSI = E.AZURE_USE_MSI === '1';
const need = ['ERP_URL', 'WATCHDOG_TOKEN', 'AZURE_VM_ID', ...(MSI ? ['AZURE_MSI_CLIENT_ID'] : ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'])];
for (const k of need) if (!E[k]) { console.error(`missing ${k}`); process.exit(2); }
const STATE_FILE = E.STATE_FILE || '/var/tmp/workspace-watchdog.json';
const ERP_DOWN_MAX_MS = 60 * 60e3;

let tok = { v: null, exp: 0 };
async function token() {
  if (tok.v && Date.now() < tok.exp - 60e3) return tok.v;
  if (MSI) {
    const u = `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent('https://management.azure.com/')}&client_id=${E.AZURE_MSI_CLIENT_ID}`;
    const m = await fetch(u, { headers: { Metadata: 'true' }, signal: AbortSignal.timeout(10000) });
    if (!m.ok) throw new Error(`imds ${m.status}`);
    const j = await m.json(); tok = { v: j.access_token, exp: Number(j.expires_on) * 1000 }; return tok.v;
  }
  const r = await fetch(`https://login.microsoftonline.com/${E.AZURE_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: E.AZURE_CLIENT_ID, client_secret: E.AZURE_CLIENT_SECRET, scope: 'https://management.azure.com/.default' }),
  });
  if (!r.ok) throw new Error(`token ${r.status}`);
  const j = await r.json(); tok = { v: j.access_token, exp: Date.now() + j.expires_in * 1000 }; return tok.v;
}
const arm = async (p, method = 'GET') => {
  const r = await fetch(`https://management.azure.com${E.AZURE_VM_ID}${p}?api-version=${API}`, { method, headers: { Authorization: `Bearer ${await token()}` } });
  if (!r.ok && r.status !== 202) throw new Error(`arm ${p} ${r.status}`);
  return r.status === 202 ? {} : r.json();
};
const power = async () => {
  const iv = await arm('/instanceView');
  const c = (iv.statuses || []).map((s) => s.code).find((x) => x.startsWith('PowerState/'));
  return c ? c.split('/')[1] : 'unknown';
};
const load = () => { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } };
const save = (o) => { try { writeFileSync(STATE_FILE, JSON.stringify(o), { mode: 0o600 }); } catch { /* best effort */ } };

async function tick() {
  let azure = 'unknown';
  try { azure = await power(); } catch (e) { console.error('azure state failed:', e.message); }
  const prev = load();
  let decision = 'none', body = null;
  try {
    const r = await fetch(`${E.ERP_URL}/api/workspace/service/watchdog`, {
      method: 'POST', headers: { Authorization: `Bearer ${E.WATCHDOG_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ azureState: azure }), signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`erp ${r.status}`);
    body = await r.json(); decision = body.decision;
    save({ leaseExpiresAt: body.leaseExpiresAt, erpOkAt: Date.now() });
  } catch (e) {
    console.error('erp unreachable:', e.message);
    // Fail-safe using the last known lease, and a hard limit on how long we run blind.
    const lease = prev.leaseExpiresAt ? new Date(prev.leaseExpiresAt).getTime() : 0;
    if (azure === 'running' && ((lease && Date.now() >= lease) || (prev.erpOkAt && Date.now() - prev.erpOkAt > ERP_DOWN_MAX_MS))) decision = 'deallocate';
  }
  if (decision === 'deallocate' && ['running', 'starting', 'stopped'].includes(azure)) {
    await arm('/deallocate', 'POST');
    console.log(new Date().toISOString(), 'deallocate requested');
  }
}

const every = Math.max(30, Number(E.INTERVAL_SEC) || 60) * 1000;
(async function loop() { for (;;) { try { await tick(); } catch (e) { console.error(e.message); } await new Promise((r) => setTimeout(r, every)); } })();
