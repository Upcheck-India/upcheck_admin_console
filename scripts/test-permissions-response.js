// node --test scripts/test-permissions-response.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPermissionsResponse } from '../src/lib/permissionsResponse.js';

test('no session -> 401', () => {
  assert.equal(buildPermissionsResponse({ status: 'unauthenticated' }).status, 401);
  assert.equal(buildPermissionsResponse(null).status, 401);
});

test('db outage -> 503, not a logout signal', () => {
  assert.equal(buildPermissionsResponse({ status: 'db_unavailable' }).status, 503);
});

test('returns only the session user perms', () => {
  const r = buildPermissionsResponse({ status: 'ok', user: { _id: 'a', perms: ['x.y'] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { authenticated: true, permissions: ['x.y'] });
});

test('missing perms -> empty list', () => {
  assert.deepEqual(buildPermissionsResponse({ status: 'ok', user: { _id: 'a' } }).body.permissions, []);
});

test('suspended and terminated users are rejected', () => {
  for (const s of ['suspended', 'terminated']) {
    assert.equal(buildPermissionsResponse({ status: 'ok', user: { perms: ['a'], employmentStatus: s } }).status, 401);
  }
});
