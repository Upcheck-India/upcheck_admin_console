// node --test scripts/test-workspace-core.js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../src/lib/workspace/core.js';

const u = (role = 'Member', id = 'u1', extra = {}) => ({ _id: id, role, ...extra });
const can = (user, cap, policy) => W.resolveCapability(user, cap, policy).allowed;

test('default staff get access+power, not sudo/manage', () => {
  for (const r of ['Console admin', 'Admin', 'Member']) {
    assert.equal(can(u(r), 'access'), true);
    assert.equal(can(u(r), 'power'), true);
    assert.equal(can(u(r), 'sudo'), false);
    assert.equal(can(u(r), 'manage'), false);
  }
});
test('interns and inactive users hard denied, even with member allow', () => {
  const p = { members: { u1: { access: 'allow', sudo: 'allow' } } };
  assert.equal(can(u('Intern'), 'access', p), false);
  assert.equal(can(u('Member', 'u1', { employmentStatus: 'suspended' }), 'access', p), false);
});
test('no strong auth denies', () => {
  assert.equal(W.resolveCapability(u(), 'access', {}, { strongAuth: false }).allowed, false);
});
test('role deny defeats member allow and vice versa', () => {
  assert.equal(can(u(), 'access', { roles: { Member: { access: 'deny' } }, members: { u1: { access: 'allow' } } }), false);
  assert.equal(can(u(), 'access', { members: { u1: { access: 'deny' } } }), false);
});
test('sudo only by explicit allow, revocable, needs access', () => {
  assert.equal(can(u(), 'sudo', { members: { u1: { sudo: 'allow' } } }), true);
  assert.equal(can(u(), 'sudo', { roles: { Member: { sudo: 'allow' } }, members: { u1: { sudo: 'deny' } } }), false);
  assert.equal(can(u(), 'sudo', { members: { u1: { sudo: 'allow', access: 'deny' } } }), false);
});
test('manage does not override access deny', () => {
  assert.equal(can(u(), 'manage', { members: { u1: { manage: 'allow', access: 'deny' } } }), false);
});
test('no self-elevation, fresh MFA needed', () => {
  assert.equal(W.canMutateRules({ actor: u(), targetUserId: 'u1', strongFresh: true }).ok, false);
  assert.equal(W.canMutateRules({ actor: u(), targetUserId: 'u2', strongFresh: false }).ok, false);
  assert.equal(W.canMutateRules({ actor: u(), targetUserId: 'u2', strongFresh: true }).ok, true);
});
const base = { leaseHours: 2, usedMs: 0, azureState: 'stopped', watchdogHealthy: true, creditKnown: true, budgetOk: true, state: 'stopped' };
test('start gating', () => {
  assert.equal(W.evaluateStart(base).ok, true);
  assert.equal(W.evaluateStart({ ...base, leaseHours: 3 }).ok, false);
  assert.equal(W.evaluateStart({ ...base, watchdogHealthy: false }).ok, false);
  assert.equal(W.evaluateStart({ ...base, creditKnown: false }).ok, false);
  assert.equal(W.evaluateStart({ ...base, azureState: 'unknown' }).ok, false);
  assert.equal(W.evaluateStart({ ...base, usedMs: 239 * 3600e3 }).ok, false);
  assert.equal(W.evaluateStart({ ...base, state: 'running' }).idempotent, true);
});
test('watchdog idle warn at 20, stop at 30, lease and cap', () => {
  const b = { now: 1e9, leaseExpiresAt: 1e9 + 3600e3, lastActivityAt: 1e9, activeSessions: 0, usedMs: 0 };
  assert.equal(W.watchdogDecision({ ...b, now: b.now + 19 * 60e3 }), 'none');
  assert.equal(W.watchdogDecision({ ...b, now: b.now + 20 * 60e3 }), 'warn');
  assert.equal(W.watchdogDecision({ ...b, now: b.now + 30 * 60e3 }), 'deallocate');
  assert.equal(W.watchdogDecision({ ...b, now: b.now + 31 * 60e3, activeSessions: 1, leaseExpiresAt: 1e12 }), 'none');
  assert.equal(W.watchdogDecision({ ...b, now: b.leaseExpiresAt, activeSessions: 2 }), 'deallocate');
  assert.equal(W.watchdogDecision({ ...b, usedMs: 240 * 3600e3, activeSessions: 2 }), 'deallocate');
});
test('stop protects other sessions', () => {
  assert.equal(W.evaluateStop({ actorId: 'a', activeSessionUserIds: ['a'] }).ok, true);
  assert.equal(W.evaluateStop({ actorId: 'a', activeSessionUserIds: ['a', 'b'] }).ok, false);
  assert.equal(W.evaluateStop({ actorId: 'a', activeSessionUserIds: ['b'], isManager: true, freshMfa: true }).forced, true);
});
test('linux usernames are stable and safe', () => {
  const n = W.linuxUsername('65F0A1B2C3D4E5F6A7B8C9D0');
  assert.match(n, /^u[a-z0-9]{12}$/);
  assert.equal(n, W.linuxUsername('65F0A1B2C3D4E5F6A7B8C9D0'));
});

import { isStrong } from '../src/lib/workspace/oidc.js';
test('isStrong requires mfa amr and recent auth_time', () => {
  const now = 1e12, at = Math.floor(now / 1000);
  assert.equal(isStrong({ amr: ['pwd'], auth_time: at }, { now }).ok, false);
  assert.equal(isStrong({ amr: ['pwd', 'mfa'] }, { now }).ok, false);
  assert.equal(isStrong({ amr: ['mfa'], auth_time: at - 4000 }, { now, maxAgeMs: 900e3 }).ok, false);
  assert.equal(isStrong({ amr: ['pwd', 'mfa'], auth_time: at - 60 }, { now, maxAgeMs: 900e3 }).ok, true);
});

import { readFileSync } from 'node:fs';
test('OIDC client expects ES256 ID tokens (Upcheck Identity signs with ES256 only)', () => {
  assert.match(readFileSync(new URL('../src/lib/workspace/oidc.js', import.meta.url), 'utf8'), /\|\| 'ES256'/);
});
