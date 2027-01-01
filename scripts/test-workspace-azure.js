// node --test scripts/test-workspace-azure.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';
import { jwtVerify, decodeProtectedHeader } from 'jose';
import { clientAssertion, mapPowerState } from '../src/lib/workspace/azure.js';

test('client assertion is RS256, x5t-bound, audience = tenant token endpoint, 5 min', async () => {
  const d = mkdtempSync(join(tmpdir(), 'wsaz-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(d, 'k'), '-out', join(d, 'c'), '-days', '1', '-subj', '/CN=t'], { stdio: 'ignore' });
  const cert = readFileSync(join(d, 'c'), 'utf8');
  const jwt = await clientAssertion({ pem: readFileSync(join(d, 'k'), 'utf8') + cert, clientId: 'app', tenantId: 'ten', now: 1000 });
  const h = decodeProtectedHeader(jwt);
  assert.equal(h.alg, 'RS256');
  assert.equal(h.x5t, createHash('sha1').update(new X509Certificate(cert).raw).digest('base64url'));
  const { payload } = await jwtVerify(jwt, new X509Certificate(cert).publicKey, { currentDate: new Date(1100e3), audience: 'https://login.microsoftonline.com/ten/oauth2/v2.0/token', issuer: 'app', subject: 'app' });
  assert.equal(payload.exp - payload.iat, 300);
});

test('mapPowerState', () => {
  assert.equal(mapPowerState({ statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/deallocated' }] }), 'deallocated');
  assert.equal(mapPowerState({}), 'unknown');
});
