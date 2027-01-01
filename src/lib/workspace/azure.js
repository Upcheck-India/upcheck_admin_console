// Minimal Azure ARM client for ONE VM. Credentials come from the server
// environment only: AZURE_WS_TENANT_ID, AZURE_WS_CLIENT_ID, AZURE_WS_VM_ID and either
// AZURE_WS_CLIENT_CERT_PEM (private key + certificate, preferred: client assertion) or
// AZURE_WS_CLIENT_SECRET. Never sent to clients.
import { createHash, createPrivateKey, X509Certificate, randomUUID } from 'crypto';
import { SignJWT } from 'jose';
let cached = { token: null, exp: 0 };
const ARM = 'https://management.azure.com';
const API = '2024-07-01';

export function azureConfigured() {
  const e = process.env;
  return !!(e.AZURE_WS_TENANT_ID && e.AZURE_WS_CLIENT_ID && e.AZURE_WS_VM_ID && (e.AZURE_WS_CLIENT_CERT_PEM || e.AZURE_WS_CLIENT_SECRET));
}

// RFC 7523 client assertion (Entra certificate credential): RS256, x5t = base64url(SHA-1 of DER cert).
export async function clientAssertion({ pem, clientId, tenantId, now = Math.floor(Date.now() / 1000) }) {
  const certPem = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  if (!certPem) throw new Error('certificate missing from AZURE_WS_CLIENT_CERT_PEM');
  const x5t = createHash('sha1').update(new X509Certificate(certPem).raw).digest('base64url');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', x5t })
    .setIssuer(clientId).setSubject(clientId)
    .setAudience(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`)
    .setJti(randomUUID()).setIssuedAt(now).setNotBefore(now).setExpirationTime(now + 300)
    .sign(createPrivateKey(pem));
}

async function token() {
  if (cached.token && Date.now() < cached.exp - 60e3) return cached.token;
  const res = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_WS_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.AZURE_WS_CLIENT_ID,
      scope: 'https://management.azure.com/.default',
      ...(process.env.AZURE_WS_CLIENT_CERT_PEM
        ? {
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: await clientAssertion({
            pem: process.env.AZURE_WS_CLIENT_CERT_PEM.replace(/\\n/g, '\n'),
            clientId: process.env.AZURE_WS_CLIENT_ID, tenantId: process.env.AZURE_WS_TENANT_ID,
          }),
        }
        : { client_secret: process.env.AZURE_WS_CLIENT_SECRET }),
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
