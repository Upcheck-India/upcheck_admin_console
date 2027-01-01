// Minimal Azure ARM client for ONE VM. Credentials come from the server
// environment only: AZURE_WS_TENANT_ID, AZURE_WS_CLIENT_ID, AZURE_WS_CLIENT_SECRET,
// AZURE_WS_VM_ID (full resource id of the workspace VM). Never sent to clients.
let cached = { token: null, exp: 0 };
const ARM = 'https://management.azure.com';
const API = '2024-07-01';

export function azureConfigured() {
  return !!(process.env.AZURE_WS_TENANT_ID && process.env.AZURE_WS_CLIENT_ID && process.env.AZURE_WS_CLIENT_SECRET && process.env.AZURE_WS_VM_ID);
}

async function token() {
  if (cached.token && Date.now() < cached.exp - 60e3) return cached.token;
  const res = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_WS_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.AZURE_WS_CLIENT_ID,
      client_secret: process.env.AZURE_WS_CLIENT_SECRET,
      scope: 'https://management.azure.com/.default',
    }),
  });
  if (!res.ok) throw new Error(`azure token ${res.status}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

async function arm(path, method = 'GET') {
  const res = await fetch(`${ARM}${process.env.AZURE_WS_VM_ID}${path}?api-version=${API}`, {
    method,
    headers: { Authorization: `Bearer ${await token()}` },
  });
  if (!res.ok && res.status !== 202) throw new Error(`azure ${method} ${path} ${res.status}`);
  return res.status === 202 ? {} : res.json();
}

// -> 'running' | 'starting' | 'stopping' | 'deallocating' | 'deallocated' | 'stopped' | 'unknown'
export function mapPowerState(instanceView) {
  const codes = (instanceView?.statuses || []).map((s) => s.code);
  const p = codes.find((c) => c.startsWith('PowerState/'));
  return p ? p.split('/')[1] : 'unknown';
}

export async function getPowerState() {
  try {
    return mapPowerState(await arm('/instanceView'));
  } catch {
    return 'unknown';
  }
}
export const startVm = () => arm('/start', 'POST');
export const deallocateVm = () => arm('/deallocate', 'POST');
