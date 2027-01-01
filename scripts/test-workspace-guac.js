// node --test scripts/test-workspace-guac.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGuacData, openGuacData, sealSecret, openSecret, safeEqual } from '../src/lib/workspace/guac.js';

const K = '00112233445566778899aabbccddeeff';
test('guac payload round-trips, is signed, and carries only the one connection', () => {
  const d = buildGuacData({ keyHex: K, username: 'u1', expiresMs: 123, hostname: '127.0.0.1', rdpUser: 'u1', rdpPassword: 'pw' });
  const j = openGuacData(K, d);
  assert.equal(j.username, 'u1'); assert.equal(j.expires, 123);
  assert.deepEqual(Object.keys(j.connections), ['Workspace']);
  assert.equal(j.connections.Workspace.parameters.password, 'pw');
  assert.throws(() => openGuacData('ffeeddccbbaa99887766554433221100', d));
});
test('secrets seal/open and detect tampering', () => {
  const k = '00'.repeat(32);
  const s = sealSecret(k, 'hello');
  assert.equal(openSecret(k, s), 'hello');
  const [iv, tag, ct] = s.split('.');
  assert.throws(() => openSecret(k, [iv, tag, Buffer.from('x').toString('base64')].join('.')));
});
test('safeEqual', () => { assert.equal(safeEqual('a', 'a'), true); assert.equal(safeEqual('a', 'b'), false); assert.equal(safeEqual('a', 'ab'), false); });
