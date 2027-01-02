// node --test scripts/test-community-admin.js
// No network, no database: every collaborator is a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { levelAtLeast, parseGrantInput, resolveLevel, DASHBOARDS } from '../src/lib/adminDashboards/core.js';
import {
  COMMUNITY_ROUTES,
  isAllowedUpstreamPath,
  matchCommunityRoute,
  planRequest,
} from '../src/lib/adminDashboards/community/routes.js';
import { BODY_BUILDERS, QUERY_BUILDERS, cleanText, isUuid, parseDays, parseReason } from '../src/lib/adminDashboards/community/validation.js';
import { CommunityError, communityConfig, createCommunityClient, scrub, staffIdHeader } from '../src/lib/adminDashboards/community/client.js';
import { createCommunityHandler, staffIdOf } from '../src/lib/adminDashboards/community/handler.js';
import { RUN, ApiStateController } from '../src/lib/adminDashboards/community/power/controller.js';
import { createMemoryStore } from '../src/lib/adminDashboards/community/power/store.js';
import { PowerError, createPowerMachine, stepPlan } from '../src/lib/adminDashboards/community/power/machine.js';
import { AzureController, AzureError, azureConfig, createArmTokenProvider } from '../src/lib/adminDashboards/community/power/azure.js';
import { issueConfirmToken, verifyConfirm } from '../src/lib/adminDashboards/community/power/confirm.js';
import { runCron, verifyCronSecret } from '../src/lib/adminDashboards/community/cron.js';

const U = '3f0c5a2e-7c3b-4c1a-9d57-0b6b1d2c8e11';
const KEY = 'test-admin-key-do-not-leak-0123456789';

// ── fixtures ────────────────────────────────────────────────────────────────

const USERS = {
  owner: { _id: 'u-owner', role: 'Console admin', email: 'owner@upcheck.in' },
  admin: { _id: 'u-admin', role: 'Admin', email: 'admin@upcheck.in' },
  member: { _id: 'u-member', role: 'Member', email: 'member@upcheck.in' },
  intern: { _id: 'u-intern', role: 'Intern', email: 'intern@upcheck.in' },
  nobody: { _id: 'u-nobody', role: 'Member', email: 'nobody@upcheck.in' },
};
const grant = (dashboardId, subjectId, level, subjectType = 'user') => ({ dashboardId, subjectType, subjectId, level });
const GRANTS = [
  // the intern is granted EVERYTHING on purpose: the role rule must still win
  grant('community', 'u-intern', 'write'),
  grant('community-power', 'u-intern', 'write'),
  grant('community', 'u-member', 'write'),
  grant('community-power', 'u-member', 'write'), // Member cannot hold power either
  grant('community', 'u-admin', 'write'),
  grant('community-power', 'u-admin', 'write'),
  grant('community', 'u-reader', 'read', 'user'),
];
USERS.reader = { _id: 'u-reader', role: 'Admin', email: 'reader@upcheck.in' };
USERS.powerOnly = { _id: 'u-poweronly', role: 'Admin', email: 'p@upcheck.in' };
GRANTS.push(grant('community-power', 'u-poweronly', 'write')); // power without community read

const fakeJson = (body, status = 200) => ({ status, body });

function harness({ who = 'owner', sudo = true, configured = true, upstream, clientOverride, confirmSecret = KEY } = {}) {
  const calls = [];
  const audits = [];
  const session = who === null ? null : USERS[who];
  const client = clientOverride ?? {
    configured,
    missing: configured ? [] : ['COMMUNITY_SERVICE_URL'],
    async call(req) {
      calls.push(req);
      if (upstream) return upstream(req);
      return { ok: true };
    },
  };
  const powerCalls = [];
  const power = {
    async status() {
      return { state: 'active', steps: [] };
    },
    async request(a) {
      powerCalls.push(['request', a]);
      return { status: 'started' };
    },
    async tick(a) {
      powerCalls.push(['tick', a]);
      return { status: 'in_progress' };
    },
    async reconcile(a) {
      powerCalls.push(['reconcile', a]);
      return { status: 'already_stopped' };
    },
  };
  const handler = createCommunityHandler({
    authenticate: async () => (session ? { user: session, db: {}, token: 't' } : { error: fakeJson({ error: 'Unauthorized' }, 401) }),
    levelFor: async (_db, user, dash) => (user.role === 'Console admin' ? 'write' : resolveLevel({ user, grants: GRANTS, dashboardId: dash })),
    getSudo: async () => ({ active: sudo }),
    audit: async (_db, user, entry) => void audits.push({ user: user._id, ...entry }),
    json: fakeJson,
    client,
    getPower: () => power,
    azureInfo: () => ({ configured: false, message: 'Azure controls not configured', missing: ['AZURE_TENANT_ID'] }),
    confirmSecret,
    logger: { error() {} },
  });
  const run = (method, path, body, query = '') =>
    handler.handle({ url: `http://x/api/admin-dashboards/community/${path}${query}`, json: async () => body }, { segments: path.split('/'), method });
  return { run, calls, audits, powerCalls };
}

// a request for every op, so the all-routes authz test cannot miss one
const SAMPLE = {
  'config.get': ['GET', 'config'],
  'state.get': ['GET', 'state'],
  'state.set': ['PUT', 'state', { state: 'paused', reason: 'maintenance window' }],
  'stats.get': ['GET', 'stats'],
  'reports.list': ['GET', 'reports'],
  'reports.resolve': ['POST', `reports/${U}/resolve`, { action: 'dismiss' }],
  'content.act': ['POST', `content/post/${U}/remove`, { reason: 'unsafe advice' }],
  'users.list': ['GET', 'users'],
  'users.act': ['POST', `users/${U}/warn`, { reason: 'spam again' }],
  'audit.list': ['GET', 'audit'],
  'power.status': ['GET', 'power'],
  'power.challenge': ['POST', 'power/challenge', { target: 'paused' }],
  'power.pause': ['POST', 'power/pause', { confirm: 'PAUSE', token: 'x', reason: 'maintenance' }],
  'power.resume': ['POST', 'power/resume', { confirm: 'RESUME', token: 'x' }],
  'power.tick': ['POST', 'power/tick', {}],
  'power.reconcile': ['POST', 'power/reconcile', {}],
};

// ── allow-list ──────────────────────────────────────────────────────────────

test('every route in the table has a sample, and nothing else is reachable', () => {
  assert.deepEqual(Object.keys(SAMPLE).sort(), COMMUNITY_ROUTES.map((r) => r.op).sort());
  for (const [op, [method, path]] of Object.entries(SAMPLE)) {
    const m = matchCommunityRoute(method, path.split('/'));
    assert.equal(m?.route.op, op, op);
  }
});

test('allow-list rejects unknown operations, methods, traversal and bad ids', () => {
  const no = (method, path) => assert.equal(matchCommunityRoute(method, path.split('/')), null, `${method} ${path}`);
  no('GET', 'admin/stats');
  no('GET', 'me');
  no('DELETE', `users/${U}`); // account deletion is NOT exposed
  no('POST', `users/${U}/delete`);
  no('POST', `users/${U}/warn/extra`);
  no('GET', `users/${U}/warn`); // wrong method
  no('POST', 'stats');
  no('POST', `content/profile/${U}/remove`);
  no('POST', `content/post/${U}/publish`);
  no('POST', 'content/post/not-a-uuid/remove');
  no('POST', `reports/${U}/reopen`);
  no('POST', 'power/destroy');
  no('GET', 'users/..');
  no('GET', 'users/%2e%2e');
  no('GET', 'users\\x');
  no('PATCH', 'state');
  assert.equal(matchCommunityRoute('GET', []), null);
  assert.equal(matchCommunityRoute('GET', ['stats', '']), null);
  assert.equal(matchCommunityRoute('GET', undefined), null);
});

test('the upstream fence only admits the allow-listed service paths', () => {
  for (const ok of ['/v1/admin/service-state', '/v1/admin/stats', '/v1/admin/reports', `/v1/admin/reports/${U}/resolve`, `/v1/admin/content/post/${U}/mark_official`, '/v1/admin/users', `/v1/admin/users/${U}/unban`, '/v1/admin/audit']) {
    assert.ok(isAllowedUpstreamPath(ok), ok);
  }
  for (const bad of [`/v1/admin/users/${U}`, '/v1/me', '/v1/feed', '/v1/admin/../me', `/v1/admin/users/${U}/delete`, '/v1/admin/stats/x', 'https://evil.example/v1/admin/stats']) {
    assert.ok(!isAllowedUpstreamPath(bad), bad);
  }
});

// ── validation ──────────────────────────────────────────────────────────────

test('reason is 3 to 500 characters after cleaning', () => {
  assert.ok(parseReason('ab').error);
  assert.ok(parseReason('   a   ').error);
  assert.ok(parseReason('x'.repeat(501)).error);
  assert.equal(parseReason('x'.repeat(500)).value.length, 500);
  assert.equal(parseReason('  spam \n\t account ').value, 'spam account');
  assert.ok(parseReason(42).error);
  assert.ok(parseReason(undefined).error);
  assert.equal(parseReason(undefined, { required: false }).value, undefined);
  assert.equal(cleanText('a\u0000b'), 'a b');
});

test('days are whole numbers from 1 to 365', () => {
  for (const bad of [0, 366, 1.5, '3', null, undefined, NaN, -1]) assert.ok(parseDays(bad).error, String(bad));
  for (const good of [1, 30, 365]) assert.equal(parseDays(good).value, good);
});

test('uuid check', () => {
  assert.ok(isUuid(U));
  for (const bad of ['', 'abc', `${U}x`, '../etc', null, 42]) assert.ok(!isUuid(bad), String(bad));
});

test('report resolve body: enum, reason rules, days, and extra fields are dropped', () => {
  const b = BODY_BUILDERS.reportResolve;
  assert.deepEqual(b({ action: 'dismiss' }).value, { action: 'dismiss' });
  assert.ok(b({ action: 'remove' }).error); // reason required
  assert.ok(b({ action: 'explode', reason: 'because' }).error);
  assert.ok(b({ action: 'suspend', reason: 'spam spam' }).error); // days required
  assert.ok(b({ action: 'suspend', reason: 'spam spam', days: 400 }).error);
  assert.deepEqual(b({ action: 'suspend', reason: 'spam spam', days: 7, staffId: 'forged', actorId: 'x', flags: { a: 1 } }).value, { action: 'suspend', reason: 'spam spam', days: 7 });
  assert.deepEqual(b({ action: 'ban', reason: 'harassment' }).value, { action: 'ban', reason: 'harassment' });
});

test('user action and content bodies', () => {
  assert.ok(BODY_BUILDERS.userAction({ reason: 'xx' }, { action: 'warn' }).error);
  assert.ok(BODY_BUILDERS.userAction({ reason: 'fine reason' }, { action: 'suspend' }).error);
  assert.deepEqual(BODY_BUILDERS.userAction({ reason: 'fine reason', days: 3, role: 'admin' }, { action: 'suspend' }).value, { reason: 'fine reason', days: 3 });
  assert.ok(BODY_BUILDERS.content({}, { type: 'post', action: 'remove' }).error);
  assert.deepEqual(BODY_BUILDERS.content({}, { type: 'post', action: 'restore' }).value, {});
  assert.ok(BODY_BUILDERS.content({}, { type: 'comment', action: 'mark_official' }).error);
  assert.deepEqual(BODY_BUILDERS.content({ reason: 'checked by vet' }, { type: 'post', action: 'mark_official' }).value, { reason: 'checked by vet' });
});

test('service state body: paused needs a reason (max 300), active does not', () => {
  const b = BODY_BUILDERS.serviceState;
  assert.ok(b({ state: 'paused' }).error);
  assert.ok(b({ state: 'paused', reason: 'x'.repeat(301) }).error);
  assert.ok(b({ state: 'broken' }).error);
  assert.deepEqual(b({ state: 'active' }).value, { state: 'active' });
  assert.deepEqual(b({ state: 'paused', reason: 'maintenance', flags: { imagesEnabled: false } }).value, { state: 'paused', reason: 'maintenance' });
});

test('query builders only pass known, valid fields', () => {
  const q = (s) => new URLSearchParams(s);
  assert.equal(QUERY_BUILDERS.reports(q('status=open&limit=25&evil=1')).value.toString(), 'status=open&limit=25');
  assert.ok(QUERY_BUILDERS.reports(q('status=all')).error);
  assert.ok(QUERY_BUILDERS.reports(q('limit=1000')).error);
  assert.ok(QUERY_BUILDERS.reports(q('cursor=%3Cscript%3E')).error);
  assert.ok(QUERY_BUILDERS.users(q(`q=${'a'.repeat(61)}`)).error);
  assert.equal(QUERY_BUILDERS.users(q('q=%20ravi%20&status=banned')).value.toString(), 'q=ravi&status=banned');
  assert.ok(QUERY_BUILDERS.users(q('status=deleted')).error);
  assert.equal(QUERY_BUILDERS.audit(q(`targetType=post&targetId=${U}&before=50&limit=20`)).value.get('targetId'), U);
  assert.ok(QUERY_BUILDERS.audit(q('targetId=a%20b')).error);
  assert.ok(QUERY_BUILDERS.audit(q('before=abc')).error);
  assert.ok(QUERY_BUILDERS.audit(q('limit=201')).error);
});

test('planRequest builds the upstream request from validated pieces only', () => {
  const m = matchCommunityRoute('POST', ['users', U, 'suspend']);
  const { plan } = planRequest(m.route, m.params, new URLSearchParams(), { reason: 'repeat spam', days: 5, x: 1 });
  assert.equal(plan.upstream.path, `/v1/admin/users/${U}/suspend`);
  assert.deepEqual(plan.upstream.body, { reason: 'repeat spam', days: 5 });
  assert.deepEqual(plan.target, { type: 'profile', id: U });
  assert.ok(planRequest(m.route, m.params, new URLSearchParams(), { reason: 'repeat spam' }).error);
});

// ── RBAC: roles and dashboards ──────────────────────────────────────────────

test('Intern never gets a level on Community, even with explicit grants; Member never gets power', () => {
  for (const dash of ['community', 'community-power']) {
    assert.equal(resolveLevel({ user: USERS.intern, grants: GRANTS, dashboardId: dash }), 'none', dash);
  }
  // a role grant to Intern is refused at grant time too
  assert.ok(parseGrantInput({ dashboardId: 'community', subjectType: 'role', subjectId: 'Intern', level: 'read' }).error);
  assert.ok(parseGrantInput({ dashboardId: 'community-power', subjectType: 'role', subjectId: 'Member', level: 'write' }).error);
  assert.equal(resolveLevel({ user: USERS.member, grants: GRANTS, dashboardId: 'community' }), 'write');
  assert.equal(resolveLevel({ user: USERS.member, grants: GRANTS, dashboardId: 'community-power' }), 'none');
  assert.equal(resolveLevel({ user: USERS.admin, grants: GRANTS, dashboardId: 'community-power' }), 'write');
  assert.equal(resolveLevel({ user: USERS.owner, dashboardId: 'community-power' }), 'write'); // Console admin
});

test('community-power only takes write grants; the Neerani dashboard is unchanged', () => {
  assert.ok(parseGrantInput({ dashboardId: 'community-power', subjectType: 'user', subjectId: 'u1', level: 'read' }).error);
  assert.ok(parseGrantInput({ dashboardId: 'community-power', subjectType: 'role', subjectId: 'admin', level: 'write' }).value);
  assert.ok(parseGrantInput({ dashboardId: 'community', subjectType: 'role', subjectId: 'member', level: 'read' }).value);
  assert.ok(parseGrantInput({ dashboardId: 'neerani', subjectType: 'role', subjectId: 'Intern', level: 'read' }).value);
  const g = [{ dashboardId: 'neerani', subjectType: 'role', subjectId: 'Intern', level: 'read' }];
  assert.equal(resolveLevel({ user: USERS.intern, grants: g, dashboardId: 'neerani' }), 'read');
  assert.deepEqual(DASHBOARDS.map((d) => d.id), ['neerani', 'community', 'community-power']);
  assert.ok(levelAtLeast('write', 'read'));
});

// ── authorization on every route ────────────────────────────────────────────

test('unauthenticated callers get 401 on every route and nothing is forwarded', async () => {
  for (const [op, [method, path, body]] of Object.entries(SAMPLE)) {
    const h = harness({ who: null });
    const r = await h.run(method, path, body);
    assert.equal(r.status, 401, op);
    assert.equal(h.calls.length, 0, op);
    assert.equal(h.powerCalls.length, 0, op);
  }
});

test('interns and users without a grant get 403 on every route, sudo or not', async () => {
  for (const who of ['intern', 'nobody']) {
    for (const [op, [method, path, body]] of Object.entries(SAMPLE)) {
      const h = harness({ who, sudo: true });
      const r = await h.run(method, path, body);
      assert.equal(r.status, 403, `${who} ${op}`);
      assert.equal(h.calls.length, 0, `${who} ${op}`);
      assert.equal(h.powerCalls.length, 0, `${who} ${op}`);
      assert.equal(h.audits.length, 0, `${who} ${op}`);
    }
  }
});

test('403 comes before 404-vs-403 leaks: unknown paths are 404 only for signed-in users, and denied users learn nothing extra', async () => {
  const h = harness({ who: 'owner' });
  assert.equal((await h.run('GET', 'nope')).status, 404);
  assert.equal((await h.run('DELETE', `users/${U}`)).status, 404);
  assert.equal(h.calls.length, 0);
});

test('read-only Community access: can view, cannot moderate or power', async () => {
  const h = harness({ who: 'reader' });
  assert.equal((await h.run('GET', 'stats')).status, 200);
  assert.equal((await h.run('GET', 'reports')).status, 200);
  assert.equal((await h.run('GET', 'power')).status, 200);
  const before = h.calls.length;
  for (const op of ['reports.resolve', 'content.act', 'users.act', 'state.set', 'power.pause', 'power.tick', 'power.reconcile']) {
    const [method, path, body] = SAMPLE[op];
    assert.equal((await h.run(method, path, body)).status, 403, op);
  }
  assert.equal(h.calls.length, before);
  assert.deepEqual((await h.run('GET', 'config')).body.data.permissions, { view: true, moderate: false, power: false });
});

test('moderators (Member with community write) moderate but never power', async () => {
  const h = harness({ who: 'member' });
  assert.equal((await h.run(...SAMPLE['reports.resolve'])).status, 200);
  for (const op of ['state.set', 'power.challenge', 'power.pause', 'power.resume', 'power.tick', 'power.reconcile']) {
    const [method, path, body] = SAMPLE[op];
    assert.equal((await h.run(method, path, body)).status, 403, op);
  }
  assert.equal(h.powerCalls.length, 0);
});

test('power needs community read AND community-power write', async () => {
  const h = harness({ who: 'powerOnly' });
  assert.equal((await h.run(...SAMPLE['power.reconcile'])).status, 403);
  assert.equal(h.powerCalls.length, 0);
  const ok = harness({ who: 'admin' });
  assert.equal((await ok.run(...SAMPLE['power.reconcile'])).status, 200);
  assert.equal(ok.powerCalls[0][0], 'reconcile');
});

test('every write needs an elevated session', async () => {
  const writes = Object.entries(SAMPLE).filter(([op]) => COMMUNITY_ROUTES.find((r) => r.op === op).sudo);
  assert.ok(writes.length >= 8);
  for (const [op, [method, path, body]] of writes) {
    const h = harness({ who: 'owner', sudo: false });
    const r = await h.run(method, path, body);
    assert.equal(r.status, 403, op);
    assert.equal(r.body.code, 'SUDO_REQUIRED', op);
    assert.equal(h.calls.length + h.powerCalls.length, 0, op);
  }
  // reads do not
  const h = harness({ who: 'owner', sudo: false });
  assert.equal((await h.run('GET', 'stats')).status, 200);
});

// ── behaviour of allowed requests ───────────────────────────────────────────

test('forwards as the logged-in staff member and writes an ERP audit record for every mutation', async () => {
  const h = harness({ who: 'admin' });
  const r = await h.run('POST', `users/${U}/suspend`, { reason: 'repeat spam', days: 3, staffId: 'forged' });
  assert.equal(r.status, 200);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].staffId, 'admin@upcheck.in');
  assert.deepEqual(h.calls[0].body, { reason: 'repeat spam', days: 3 });
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].kind, 'write');
  assert.equal(h.audits[0].dashboardId, 'community');
  assert.equal(h.audits[0].targetId, U);
  assert.equal(h.audits[0].outcome, 'ok');
  assert.equal(h.audits[0].action, 'suspend');
  assert.equal('reason' in h.audits[0], false); // rationale lives in the service audit, not duplicated here
  assert.equal(staffIdOf({ _id: 5 }), 'erp:5');
});

test('failed upstream calls are audited too; reads are not audited', async () => {
  const h = harness({ who: 'owner', upstream: () => { throw new CommunityError('Report is already resolved', 400, 'already_resolved'); } });
  const r = await h.run(...SAMPLE['reports.resolve']);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'already_resolved');
  assert.equal(h.audits.at(-1).outcome, 'error');
  const reads = harness({ who: 'owner' });
  await reads.run('GET', 'stats');
  await reads.run('GET', 'audit');
  assert.equal(reads.audits.length, 0);
});

test('invalid input is refused before anything is forwarded or audited', async () => {
  const h = harness({ who: 'owner' });
  for (const [m, p, b] of [
    ['POST', `users/${U}/ban`, { reason: 'no' }],
    ['POST', `users/${U}/suspend`, { reason: 'long enough', days: 0 }],
    ['POST', `content/post/${U}/remove`, {}],
    ['POST', `reports/${U}/resolve`, { action: 'nuke', reason: 'long enough' }],
    ['POST', `users/${U}/warn`, undefined],
  ]) {
    const r = await h.run(m, p, b);
    assert.equal(r.status, 400, `${m} ${p}`);
  }
  assert.equal((await h.run('GET', 'reports', undefined, '?status=bogus')).status, 400);
  assert.equal(h.calls.length, 0);
  assert.equal(h.audits.length, 0);
});

test('a direct service-state change is refused while a pause or resume is running', async () => {
  const busy = createCommunityHandler({
    authenticate: async () => ({ user: USERS.owner, db: {}, token: 't' }),
    levelFor: async () => 'write', getSudo: async () => ({ active: true }), audit: async () => {}, json: fakeJson,
    client: { configured: true, missing: [], call: async () => ({}) },
    getPower: () => ({ status: async () => ({ state: 'pausing' }) }),
    azureInfo: () => ({}), confirmSecret: KEY, logger: { error() {} },
  });
  const r = await busy.handle({ url: 'http://x/api/x/state', json: async () => ({ state: 'active' }) }, { segments: ['state'], method: 'PUT' });
  assert.equal(r.status, 409);
});

test('upstream 401 is mapped to 502 (the app signs users out on 401)', async () => {
  const h = harness({ who: 'owner', upstream: () => { throw Object.assign(new CommunityError('x', 401, 'UPSTREAM_AUTH')); } });
  assert.equal((await h.run('GET', 'stats')).status, 502);
});

// ── not configured ──────────────────────────────────────────────────────────

test('when unconfigured the section reports it clearly and forwards nothing', async () => {
  const h = harness({ who: 'owner', configured: false });
  const cfg = await h.run('GET', 'config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.data.configured, false);
  assert.deepEqual(cfg.body.data.missing, ['COMMUNITY_SERVICE_URL']);
  const r = await h.run('GET', 'stats');
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'NOT_CONFIGURED');
  assert.equal((await h.run(...SAMPLE['power.pause'])).status, 503);
  assert.equal(h.calls.length, 0);
  // and a denied user still gets 403, not a hint about configuration
  assert.equal((await harness({ who: 'intern', configured: false }).run('GET', 'stats')).status, 403);
});

test('communityConfig has no defaults and rejects plain http for remote hosts', () => {
  assert.equal(communityConfig({}).configured, false);
  assert.deepEqual(communityConfig({}).missing, ['COMMUNITY_SERVICE_URL', 'COMMUNITY_ADMIN_API_KEY']);
  assert.equal(communityConfig({ COMMUNITY_SERVICE_URL: 'http://community.example.com', COMMUNITY_ADMIN_API_KEY: KEY }).configured, false);
  assert.equal(communityConfig({ COMMUNITY_SERVICE_URL: 'http://localhost:8080/', COMMUNITY_ADMIN_API_KEY: KEY }).baseUrl, 'http://localhost:8080');
  assert.equal(communityConfig({ COMMUNITY_SERVICE_URL: ' https://c.example.com/ ', COMMUNITY_ADMIN_API_KEY: KEY }).baseUrl, 'https://c.example.com');
  assert.equal(communityConfig({ COMMUNITY_SERVICE_URL: 'not a url', COMMUNITY_ADMIN_API_KEY: KEY }).configured, false);
});

// ── the key never leaks ─────────────────────────────────────────────────────

test('the admin key goes only in the outgoing header; never in responses, errors or logs', async () => {
  const logs = [];
  const logger = { error: (...a) => logs.push(a.join(' ')), log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const seen = [];
  const responses = [
    { status: 500, body: { error: { code: 'boom', message: `database exploded, key was ${KEY}` } } },
    { status: 400, body: { error: { code: 'invalid_request', message: `bad input, saw header ${KEY}` } } },
    { status: 401, body: { error: { code: 'unauthorized', message: KEY } } },
    { status: 200, body: { items: [] } },
  ];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    const r = responses.shift();
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.body) };
  };
  const client = createCommunityClient({ env: { COMMUNITY_SERVICE_URL: 'https://c.example.com', COMMUNITY_ADMIN_API_KEY: KEY }, fetchImpl, logger });
  const h = harness({ who: 'owner', clientOverride: client });
  const out = [];
  out.push(await h.run('GET', 'stats'));
  out.push(await h.run('POST', `users/${U}/warn`, { reason: 'some reason' }));
  out.push(await h.run('GET', 'reports'));
  out.push(await h.run('GET', 'users'));
  assert.deepEqual(out.map((r) => r.status), [502, 400, 502, 200]);
  const everything = JSON.stringify(out) + logs.join('\n') + JSON.stringify(h.audits);
  assert.equal(everything.includes(KEY), false);
  assert.ok(seen.every((s) => s.headers['x-admin-key'] === KEY));
  assert.equal(seen[0].headers['x-staff-id'], 'owner@upcheck.in');
  assert.equal(seen[0].url, 'https://c.example.com/v1/admin/stats');
  assert.equal(scrub(`a ${KEY} b`, [KEY]), 'a [redacted] b');
});

test('client timeout and network errors are mapped, and unknown paths are refused locally', async () => {
  const slow = createCommunityClient({
    env: { COMMUNITY_SERVICE_URL: 'https://c.example.com', COMMUNITY_ADMIN_API_KEY: KEY },
    timeoutMs: 10,
    logger: { error() {} },
    fetchImpl: (_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
  });
  await assert.rejects(() => slow.call({ method: 'GET', path: '/v1/admin/stats', staffId: 'a' }), (e) => e.status === 504 && e.code === 'UNREACHABLE');
  await assert.rejects(() => slow.call({ method: 'GET', path: '/v1/me', staffId: 'a' }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(() => slow.call({ method: 'GET', path: '/v1/admin/stats', staffId: '   ' }), (e) => e.code === 'NO_STAFF');
  const down = createCommunityClient({ env: { COMMUNITY_SERVICE_URL: 'https://c.example.com', COMMUNITY_ADMIN_API_KEY: KEY }, logger: { error() {} }, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${KEY}`); } });
  await assert.rejects(() => down.call({ method: 'GET', path: '/v1/admin/stats', staffId: 'a' }), (e) => e.status === 502 && !e.message.includes(KEY));
  assert.equal(await down.ready(), false);
  const unconfigured = createCommunityClient({ env: {} });
  await assert.rejects(() => unconfigured.call({ method: 'GET', path: '/v1/admin/stats', staffId: 'a' }), (e) => e.code === 'NOT_CONFIGURED');
  assert.equal(staffIdHeader('ravi\u0000\n@x.in'), 'ravi@x.in');
});

// ── power: fakes ────────────────────────────────────────────────────────────

function makeClock() {
  const c = { t: 1_000_000 };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.t += ms; };
  return c;
}

/** A controller whose resource takes `settlePolls` reads to finish a change. */
function fakeResource(id, log, { state = RUN.RUNNING, settlePolls = 0, configured = true, failOn = null, detail } = {}) {
  const r = {
    id,
    label: id,
    state,
    transit: null,
    requests: 0,
    failOn,
    unreachable: false,
    configured: () => (configured ? { ok: true } : { ok: false, reason: 'Azure controls not configured' }),
    async getState() {
      await Promise.resolve();
      if (r.unreachable) throw new CommunityError('Could not reach Community', 502, 'UNREACHABLE');
      if (r.transit) {
        if (r.transit.left > 0) {
          r.transit.left -= 1;
          return { state: RUN.TRANSITIONING, detail: r.transit.to === RUN.STOPPED ? 'Stopping' : 'Starting' };
        }
        r.state = r.transit.to;
        r.transit = null;
      }
      return { state: r.state, detail: detail?.[r.state] };
    },
    async stop() { return change(RUN.STOPPED, 'stop'); },
    async start() { return change(RUN.RUNNING, 'start'); },
  };
  async function change(to, verb) {
    log.push(`${id}.${verb}`);
    r.requests += 1;
    if (r.failOn === verb) throw new AzureError(`Azure ${id} request failed (Conflict)`, 502, 'Conflict');
    if (settlePolls > 0) r.transit = { to, left: settlePolls };
    else r.state = to;
  }
  return r;
}

function rig(opts = {}) {
  const clock = makeClock();
  const log = [];
  const api = fakeResource('api', log, opts.api);
  const containerApp = fakeResource('containerApp', log, opts.containerApp);
  const postgres = fakeResource('postgres', log, opts.postgres);
  let healthy = opts.healthAfter ?? 0;
  const healthChecks = [];
  const store = opts.store ?? createMemoryStore();
  const machine = createPowerMachine({
    store,
    controllers: { api, containerApp, postgres },
    health: async () => {
      healthChecks.push(clock.t);
      if (healthy > 0) { healthy -= 1; return false; }
      log.push('health.ok');
      return true;
    },
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 1000,
    budgetMs: opts.budgetMs ?? 60_000,
    lockTtlMs: opts.lockTtlMs ?? 120_000,
    stepTimeoutMs: opts.stepTimeoutMs ?? 20 * 60_000,
    newOwner: opts.newOwner,
  });
  return { clock, log, api, containerApp, postgres, store, machine, healthChecks };
}

const finish = async (machine, target = 'paused', reason = 'maintenance') => {
  await machine.request({ target, actor: 'ravi@upcheck.in', reason });
  let r;
  for (let i = 0; i < 20; i += 1) {
    r = await machine.tick({ actor: 'ravi@upcheck.in' });
    if (r.status !== 'in_progress') break;
  }
  return r;
};

// ── power: state machine ────────────────────────────────────────────────────

test('stepPlan orders: pause = api, app, db. resume = db, app, health, api', () => {
  assert.deepEqual(stepPlan('paused').map((s) => s.id), ['api', 'containerApp', 'postgres']);
  assert.deepEqual(stepPlan('active').map((s) => s.id), ['postgres', 'containerApp', 'health', 'api']);
});

test('pause runs in order and ends paused', async () => {
  const r = rig({ containerApp: { settlePolls: 2 }, postgres: { settlePolls: 3 } });
  const res = await finish(r.machine, 'paused');
  assert.equal(res.status, 'completed');
  assert.deepEqual(r.log, ['api.stop', 'containerApp.stop', 'postgres.stop']);
  const st = await r.machine.status();
  assert.equal(st.state, 'paused');
  assert.ok(st.pausedAt);
  assert.deepEqual(st.steps.map((s) => s.status), ['done', 'done', 'done']);
});

test('resume: start DB and wait until Ready BEFORE starting the app; poll health BEFORE setting the API active', async () => {
  const r = rig({ api: { state: RUN.STOPPED }, containerApp: { state: RUN.STOPPED, settlePolls: 2 }, postgres: { state: RUN.STOPPED, settlePolls: 4 }, healthAfter: 2 });
  const res = await finish(r.machine, 'active');
  assert.equal(res.status, 'completed');
  assert.deepEqual(r.log, ['postgres.start', 'containerApp.start', 'health.ok', 'api.start']);
  // the app was not started until postgres reported running
  assert.equal(r.postgres.state, RUN.RUNNING);
  assert.equal(r.healthChecks.length, 3); // two failures then success
  assert.equal((await r.machine.status()).state, 'active');
});

test('idempotent: repeating a pause or resume changes nothing and skips every step', async () => {
  const r = rig();
  await finish(r.machine, 'paused');
  r.log.length = 0;
  const again = await finish(r.machine, 'paused');
  assert.equal(again.status, 'completed');
  assert.deepEqual(r.log, []);
  const st = await r.machine.status();
  assert.deepEqual(st.steps.map((s) => s.status), ['skipped', 'skipped', 'skipped']);
  await finish(r.machine, 'active');
  r.log.length = 0;
  await finish(r.machine, 'active');
  assert.deepEqual(r.log.filter((l) => !l.startsWith('health')), []);
});

test('a request for the direction already running is a no-op; the opposite is refused', async () => {
  const r = rig();
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'x y z' });
  const again = await r.machine.request({ target: 'paused', actor: 'b', reason: 'other' });
  assert.equal(again.status, 'in_progress');
  await assert.rejects(() => r.machine.request({ target: 'active', actor: 'b' }), (e) => e instanceof PowerError && e.status === 409 && e.code === 'IN_PROGRESS');
  await assert.rejects(() => r.machine.request({ target: 'sideways', actor: 'b' }), (e) => e.status === 400);
});

test('resources already in the target state are skipped (nothing is re-requested)', async () => {
  const r = rig({ containerApp: { state: RUN.STOPPED }, postgres: { state: RUN.STOPPED } });
  await finish(r.machine, 'paused');
  assert.deepEqual(r.log, ['api.stop']);
  const st = await r.machine.status();
  assert.deepEqual(st.steps.map((s) => s.status), ['done', 'skipped', 'skipped']);
});

test('lock contention: a second worker gets busy and nothing runs twice', async () => {
  const r = rig({ containerApp: { settlePolls: 3 }, postgres: { settlePolls: 3 } });
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  const [x, y] = await Promise.all([r.machine.tick({ actor: 'a' }), r.machine.tick({ actor: 'b' })]);
  assert.deepEqual([x.status, y.status].sort(), ['busy', 'completed']);
  assert.deepEqual(r.log, ['api.stop', 'containerApp.stop', 'postgres.stop']);
  // and a request while someone holds the lock is refused
  const r2 = rig();
  await r2.store.acquireLock('other-worker', 120_000, r2.clock.now());
  await assert.rejects(() => r2.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' }), (e) => e.code === 'BUSY');
});

test('an expired lock (crashed worker) is taken over; a live one is not', async () => {
  const r = rig({ lockTtlMs: 5_000 });
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  await r.store.acquireLock('crashed', 5_000, r.clock.now());
  assert.equal((await r.machine.tick({ actor: 'a' })).status, 'busy');
  r.clock.t += 6_000;
  assert.equal((await r.machine.tick({ actor: 'a' })).status, 'completed');
});

test('a worker that loses its lock mid-way stops and does not overwrite the new owner', async () => {
  const store = createMemoryStore();
  const r = rig({ store, containerApp: { settlePolls: 1 } });
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  const realStop = r.containerApp.stop;
  r.containerApp.stop = async () => {
    // someone else takes over while this worker is inside a slow call
    r.clock.t += 999_999;
    await store.acquireLock('usurper', 120_000, r.clock.now());
    return realStop();
  };
  const res = await r.machine.tick({ actor: 'a' });
  assert.equal(res.status, 'busy');
  assert.equal((await store.get()).lock.owner, 'usurper');
});

test('failure mid-sequence leaves `error`, keeps finished steps, and the next request re-enters and finishes', async () => {
  const r = rig({ containerApp: { failOn: 'stop' } });
  const res = await finish(r.machine, 'paused');
  assert.equal(res.status, 'error');
  let st = await r.machine.status();
  assert.equal(st.state, 'error');
  assert.equal(st.lastError.step, 'containerApp');
  assert.deepEqual(st.steps.map((s) => s.status), ['done', 'failed', 'pending']);
  assert.ok(!r.log.includes('postgres.stop')); // never touched the DB while the app is still up
  assert.equal(st.busy, false);

  r.containerApp.failOn = null;
  r.log.length = 0;
  const again = await finish(r.machine, 'paused');
  assert.equal(again.status, 'completed');
  assert.deepEqual(r.log, ['containerApp.stop', 'postgres.stop']); // api already paused: skipped
  st = await r.machine.status();
  assert.equal(st.state, 'paused');
  assert.equal(st.lastError, null);
  assert.equal(st.steps[0].status, 'skipped');
});

test('failure during resume, then recovery, ends active', async () => {
  const r = rig({ api: { state: RUN.STOPPED }, containerApp: { state: RUN.STOPPED }, postgres: { state: RUN.STOPPED }, healthAfter: 1000, stepTimeoutMs: 30_000, budgetMs: 10_000 });
  await r.machine.request({ target: 'active', actor: 'a' });
  const results = [];
  for (let i = 0; i < 6; i += 1) results.push((await r.machine.tick({ actor: 'a' })).status);
  assert.ok(results.includes('error'), results.join());
  const st = await r.machine.status();
  assert.equal(st.steps.find((s) => s.id === 'health').error, 'Timed out waiting for this step');
  assert.equal(r.api.state, RUN.STOPPED); // API must not be set active for an unhealthy service
  const healthy = rig({ api: { state: RUN.STOPPED }, containerApp: { state: RUN.RUNNING }, postgres: { state: RUN.RUNNING } });
  assert.equal((await finish(healthy.machine, 'active')).status, 'completed');
});

test('a step that outlives the tick budget continues on the next tick without re-requesting', async () => {
  const r = rig({ postgres: { settlePolls: 12 }, budgetMs: 4_000 });
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  const first = await r.machine.tick({ actor: 'a' });
  assert.equal(first.status, 'in_progress');
  let last;
  for (let i = 0; i < 10; i += 1) {
    last = await r.machine.tick({ actor: 'a' });
    if (last.status !== 'in_progress') break;
  }
  assert.equal(last.status, 'completed');
  assert.equal(r.postgres.requests, 1);
  assert.equal(r.containerApp.requests, 1);
});

test('an unknown resource state fails the step instead of guessing', async () => {
  const r = rig();
  r.postgres.getState = async () => ({ state: RUN.UNKNOWN, detail: 'Disabled' });
  const res = await finish(r.machine, 'paused');
  assert.equal(res.status, 'error');
  assert.equal((await r.machine.status()).lastError.step, 'postgres');
});

test('Azure not configured: the sequence runs on the Community API alone and says so', async () => {
  const r = rig({ containerApp: { configured: false }, postgres: { configured: false } });
  const res = await finish(r.machine, 'paused');
  assert.equal(res.status, 'completed');
  assert.deepEqual(r.log, ['api.stop']);
  const st = await r.machine.status({ observe: true });
  assert.equal(st.azure.configured, false);
  assert.equal(st.azure.message, 'Azure controls not configured');
  assert.equal(st.steps[1].status, 'skipped');
  assert.match(st.steps[1].note, /Azure controls not configured/);
  assert.equal(st.observed.postgres.configured, false);
  assert.equal(st.observed.api.configured, true);
});

test('pause when the API is unreachable because the Container App is already stopped counts as drained', async () => {
  const r = rig({ containerApp: { state: RUN.STOPPED } });
  r.api.unreachable = true;
  const res = await finish(r.machine, 'paused');
  assert.equal(res.status, 'completed');
  assert.deepEqual(r.log, ['postgres.stop']);
  // but an unreachable API with a RUNNING app is a real failure
  const bad = rig();
  bad.api.unreachable = true;
  assert.equal((await finish(bad.machine, 'paused')).status, 'error');
});

test('status never invents values: a failing resource reports an error, not a number', async () => {
  const r = rig();
  r.postgres.describe = async () => { throw new AzureError('Azure PostgreSQL server request failed (AuthorizationFailed)', 502, 'AuthorizationFailed'); };
  const st = await r.machine.status({ observe: true });
  assert.match(st.observed.postgres.error, /AuthorizationFailed/);
  assert.equal(st.observed.postgres.replicas, undefined);
});

// ── power: reconcile (Azure restarts a stopped PostgreSQL after 7 days) ─────

test('reconcile stops PostgreSQL again when it came back while the service is paused', async () => {
  const r = rig({ postgres: { settlePolls: 2, detail: { running: 'Ready' } } });
  await finish(r.machine, 'paused');
  // seven days later Azure starts the server on its own
  r.clock.t += 7 * 24 * 3600 * 1000;
  r.postgres.state = RUN.RUNNING;
  r.log.length = 0;
  const res = await r.machine.reconcile({ actor: 'system:erp-cron' });
  assert.equal(res.status, 'stopped_again');
  assert.deepEqual(r.log, ['postgres.stop']);
  assert.equal(r.postgres.state, RUN.STOPPED);
  const st = await r.machine.status();
  assert.equal(st.state, 'paused'); // reconcile never changes the service state
  assert.equal(st.lastReconcile.result, 'stopped_again');
  assert.match(st.lastReconcile.detail, /7 days/);
});

test('reconcile leaves a correctly stopped server alone, and never touches an active or busy service', async () => {
  const paused = rig();
  await finish(paused.machine, 'paused');
  paused.log.length = 0;
  assert.equal((await paused.machine.reconcile({ actor: 'cron' })).status, 'already_stopped');
  assert.deepEqual(paused.log, []);

  const active = rig();
  const a = await active.machine.reconcile({ actor: 'cron' });
  assert.equal(a.status, 'skipped');
  assert.deepEqual(active.log, []);

  const mid = rig();
  await mid.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  assert.equal((await mid.machine.reconcile({ actor: 'cron' })).status, 'skipped');

  const unconfigured = rig({ postgres: { configured: false } });
  await finish(unconfigured.machine, 'paused');
  const u = await unconfigured.machine.reconcile({ actor: 'cron' });
  assert.equal(u.status, 'skipped');
  assert.match(u.reason, /Azure controls not configured/);
});

test('reconcile waits for a server that is mid-start, then stops it; a held lock makes it back off', async () => {
  const r = rig({ postgres: { settlePolls: 0 } });
  await finish(r.machine, 'paused');
  r.postgres.state = RUN.STOPPED;
  r.postgres.transit = { to: RUN.RUNNING, left: 2 }; // Starting
  r.log.length = 0;
  const res = await r.machine.reconcile({ actor: 'cron' });
  assert.equal(res.status, 'stopped_again');
  assert.deepEqual(r.log, ['postgres.stop']);

  await r.store.acquireLock('someone', 120_000, r.clock.now());
  assert.equal((await r.machine.reconcile({ actor: 'cron' })).status, 'busy');
});

test('reconcile that cannot finish in its budget reports pending and the next run completes it', async () => {
  const r = rig({ postgres: { settlePolls: 30 }, budgetMs: 3_000 });
  await finish(r.machine, 'paused');
  // finish() above used a big budget; now shrink by making the server slow
  r.postgres.state = RUN.RUNNING;
  r.log.length = 0;
  const first = await r.machine.reconcile({ actor: 'cron' });
  assert.equal(first.status, 'pending');
  let last = first;
  for (let i = 0; i < 20 && last.status === 'pending'; i += 1) last = await r.machine.reconcile({ actor: 'cron' });
  assert.notEqual(last.status, 'pending');
  assert.equal(r.postgres.state, RUN.STOPPED);
  assert.equal(r.log.filter((l) => l === 'postgres.stop').length, 1);
});

// ── power: cron ─────────────────────────────────────────────────────────────

test('cron secret: unset env refuses everything, wrong or missing header is denied', () => {
  assert.equal(verifyCronSecret('anything', {}), 'not_configured');
  assert.equal(verifyCronSecret('', { COMMUNITY_CRON_SECRET: 'abcdefgh' }), 'denied');
  assert.equal(verifyCronSecret(null, { COMMUNITY_CRON_SECRET: 'abcdefgh' }), 'denied');
  assert.equal(verifyCronSecret('abcdefgX', { COMMUNITY_CRON_SECRET: 'abcdefgh' }), 'denied');
  assert.equal(verifyCronSecret('abcdefgh', { COMMUNITY_CRON_SECRET: ' abcdefgh ' }), 'ok');
});

test('cron advances an unfinished transition, otherwise reconciles', async () => {
  const r = rig();
  await r.machine.request({ target: 'paused', actor: 'a', reason: 'maintenance' });
  const events = [];
  const first = await runCron({ power: r.machine, record: async (e) => events.push(e) });
  assert.equal(first.action, 'tick');
  assert.equal(first.status, 'completed');
  assert.equal(events[0].action, 'power.tick.completed');
  r.postgres.state = RUN.RUNNING;
  const second = await runCron({ power: r.machine, record: async (e) => events.push(e) });
  assert.equal(second.action, 'reconcile');
  assert.equal(second.status, 'stopped_again');
  assert.equal(r.postgres.state, RUN.STOPPED);
});

// ── power: API adapter ──────────────────────────────────────────────────────

test('ApiStateController maps service-state and sends paused with a reason / active without', async () => {
  const sent = [];
  let state = 'active';
  const client = {
    configured: true,
    missing: [],
    async call(req) {
      sent.push(req);
      if (req.method === 'GET') return { state };
      state = req.body.state;
      return {};
    },
  };
  const c = new ApiStateController(client);
  assert.equal((await c.getState({ staffId: 's' })).state, RUN.RUNNING);
  await c.stop({ staffId: 'robin@x.in', reason: 'maintenance' });
  assert.deepEqual(sent.at(-1), { method: 'PUT', path: '/v1/admin/service-state', body: { state: 'paused', reason: 'maintenance' }, staffId: 'robin@x.in' });
  assert.equal((await c.getState({ staffId: 's' })).state, RUN.STOPPED);
  await c.start({ staffId: 'robin@x.in' });
  assert.deepEqual(sent.at(-1).body, { state: 'active' });
  assert.equal(new ApiStateController({ configured: false, missing: ['COMMUNITY_SERVICE_URL'] }).configured().ok, false);
});

// ── Azure ARM adapter with mocked fetch ─────────────────────────────────────

const AZ_ENV = {
  AZURE_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  AZURE_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
  AZURE_CLIENT_SECRET: 'super-secret-client-secret',
  AZURE_SUBSCRIPTION_ID: '33333333-3333-4333-8333-333333333333',
  AZURE_COMMUNITY_RG: 'rg-community',
  COMMUNITY_CONTAINER_APP_NAME: 'ca-community',
  COMMUNITY_POSTGRES_SERVER_NAME: 'pg-community',
};

function armFetch(script) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    if (String(url).startsWith('https://login.microsoftonline.com/')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'arm-token', expires_in: 3600 }), text: async () => '' };
    }
    const r = script(String(url), init.method ?? 'GET') ?? { status: 200, body: {} };
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.body ?? {}), json: async () => r.body };
  };
  return { fetchImpl, calls };
}

test('azureConfig: disabled unless every variable is set and well formed', () => {
  assert.equal(azureConfig({}).configured, false);
  assert.equal(azureConfig({}).message, 'Azure controls not configured');
  assert.equal(azureConfig({}).missing.length, 7);
  for (const k of Object.keys(AZ_ENV)) {
    const partial = { ...AZ_ENV };
    delete partial[k];
    const c = azureConfig(partial);
    assert.equal(c.configured, false, k);
    assert.deepEqual(c.missing, [k]);
  }
  assert.equal(azureConfig({ ...AZ_ENV, AZURE_TENANT_ID: 'not-a-guid' }).configured, false);
  assert.equal(azureConfig({ ...AZ_ENV, COMMUNITY_POSTGRES_SERVER_NAME: '../x' }).configured, false);
  assert.equal(azureConfig(AZ_ENV).configured, true);
});

test('unconfigured ARM controller refuses to call Azure at all', async () => {
  const { fetchImpl, calls } = armFetch(() => null);
  const c = new AzureController({ resource: 'postgres', env: {}, fetchImpl });
  assert.equal(c.configured().ok, false);
  assert.match(c.configured().reason, /Azure controls not configured/);
  await assert.rejects(() => c.getState(), (e) => e.code === 'NOT_CONFIGURED');
  await assert.rejects(() => c.stop(), (e) => e.code === 'NOT_CONFIGURED');
  assert.equal(calls.length, 0);
});

test('ARM: Container App stop/start use POST with api-version 2025-01-01 and a client-credentials token', async () => {
  const { fetchImpl, calls } = armFetch(() => ({ status: 202, body: null }));
  const c = new AzureController({ resource: 'containerApp', env: AZ_ENV, fetchImpl });
  await c.stop();
  await c.start();
  const base = 'https://management.azure.com/subscriptions/33333333-3333-4333-8333-333333333333/resourceGroups/rg-community/providers/Microsoft.App/containerApps/ca-community';
  const token = calls[0];
  assert.equal(token.url, 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/oauth2/v2.0/token');
  assert.equal(token.method, 'POST');
  const form = new URLSearchParams(token.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('scope'), 'https://management.azure.com/.default');
  assert.equal(form.get('client_id'), AZ_ENV.AZURE_CLIENT_ID);
  const arm = calls.filter((x) => x.url.startsWith('https://management.azure.com'));
  assert.deepEqual(arm.map((x) => [x.method, x.url]), [['POST', `${base}/stop?api-version=2025-01-01`], ['POST', `${base}/start?api-version=2025-01-01`]]);
  assert.equal(arm[0].headers.authorization, 'Bearer arm-token');
  assert.equal(calls.filter((x) => x.url.includes('login.microsoftonline.com')).length, 1); // token cached
});

test('ARM: PostgreSQL stop/start use api-version 2025-08-01', async () => {
  const { fetchImpl, calls } = armFetch(() => ({ status: 202, body: null }));
  const c = new AzureController({ resource: 'postgres', env: AZ_ENV, fetchImpl });
  await c.stop();
  await c.start();
  const urls = calls.filter((x) => x.url.startsWith('https://management.azure.com')).map((x) => `${x.method} ${x.url}`);
  const base = 'https://management.azure.com/subscriptions/33333333-3333-4333-8333-333333333333/resourceGroups/rg-community/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg-community';
  assert.deepEqual(urls, [`POST ${base}/stop?api-version=2025-08-01`, `POST ${base}/start?api-version=2025-08-01`]);
});

test('ARM state mapping: Container App runningStatus and PostgreSQL state', async () => {
  const ca = (s) => new AzureController({ resource: 'containerApp', env: AZ_ENV, fetchImpl: armFetch(() => ({ status: 200, body: { properties: { runningStatus: s } } })).fetchImpl });
  assert.equal((await ca('Running').getState()).state, RUN.RUNNING);
  assert.equal((await ca('Stopped').getState()).state, RUN.STOPPED);
  assert.equal((await ca('Progressing').getState()).state, RUN.TRANSITIONING);
  assert.equal((await ca('Weird').getState()).state, RUN.UNKNOWN);
  const pg = (s) => new AzureController({ resource: 'postgres', env: AZ_ENV, fetchImpl: armFetch(() => ({ status: 200, body: { properties: { state: s } } })).fetchImpl });
  assert.equal((await pg('Ready').getState()).state, RUN.RUNNING);
  assert.equal((await pg('Stopped').getState()).state, RUN.STOPPED);
  for (const s of ['Starting', 'Stopping', 'Updating', 'Restarting']) assert.equal((await pg(s).getState()).state, RUN.TRANSITIONING, s);
  assert.equal((await pg('Disabled').getState()).state, RUN.UNKNOWN);
});

test('ARM polling through the state machine: DB start polls until Ready before the app is started', async () => {
  let pgPolls = 0;
  const seq = [];
  const { fetchImpl } = armFetch((url, method) => {
    if (url.includes('flexibleServers')) {
      if (method === 'POST') { seq.push('pg.start'); return { status: 202, body: null }; }
      pgPolls += 1;
      const state = seq.includes('pg.start') ? (pgPolls < 4 ? 'Starting' : 'Ready') : 'Stopped';
      return { status: 200, body: { properties: { state } } };
    }
    if (url.includes('containerApps') && !url.includes('/revisions')) {
      if (method === 'POST') { seq.push('ca.start'); return { status: 202, body: null }; }
      return { status: 200, body: { properties: { runningStatus: seq.includes('ca.start') ? 'Running' : 'Stopped' } } };
    }
    return { status: 200, body: {} };
  });
  const clock = makeClock();
  const machine = createPowerMachine({
    store: createMemoryStore(),
    controllers: {
      api: fakeResource('api', [], { state: RUN.STOPPED }),
      containerApp: new AzureController({ resource: 'containerApp', env: AZ_ENV, fetchImpl }),
      postgres: new AzureController({ resource: 'postgres', env: AZ_ENV, fetchImpl }),
    },
    health: async () => true,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 1000,
    budgetMs: 60_000,
  });
  const res = await finish(machine, 'active');
  assert.equal(res.status, 'completed');
  assert.deepEqual(seq, ['pg.start', 'ca.start']);
  assert.ok(pgPolls >= 4);
});

test('ARM errors expose only a short code, never the secret or resource ids', async () => {
  const { fetchImpl } = armFetch(() => ({ status: 403, body: { error: { code: 'AuthorizationFailed', message: `The client ${AZ_ENV.AZURE_CLIENT_ID} with secret ${AZ_ENV.AZURE_CLIENT_SECRET} does not have authorization` } } }));
  const c = new AzureController({ resource: 'postgres', env: AZ_ENV, fetchImpl });
  await assert.rejects(() => c.getState(), (e) => {
    assert.equal(e.code, 'AuthorizationFailed');
    assert.ok(!e.message.includes(AZ_ENV.AZURE_CLIENT_SECRET));
    assert.ok(!e.message.includes(AZ_ENV.AZURE_CLIENT_ID));
    return true;
  });
  const tokenFail = createArmTokenProvider({
    cfg: azureConfig(AZ_ENV),
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: 'invalid_client', error_description: `secret ${AZ_ENV.AZURE_CLIENT_SECRET}` }) }),
  });
  await assert.rejects(() => tokenFail(), (e) => e.code === 'invalid_client' && !e.message.includes(AZ_ENV.AZURE_CLIENT_SECRET));
});

test('ARM describe: replicas come from the active revisions; PostgreSQL reports version', async () => {
  const { fetchImpl, calls } = armFetch((url) => {
    if (url.includes('/revisions')) return { status: 200, body: { value: [{ properties: { active: true, replicas: 2 } }, { properties: { active: false, replicas: 5 } }, { properties: { active: true, replicas: 1 } }] } };
    if (url.includes('containerApps')) return { status: 200, body: { properties: { runningStatus: 'Running', latestRevisionName: 'ca-community--abc', latestReadyRevisionName: 'ca-community--abc' } } };
    return { status: 200, body: { sku: { name: 'Standard_B1ms' }, properties: { state: 'Ready', version: '16' } } };
  });
  const ca = await new AzureController({ resource: 'containerApp', env: AZ_ENV, fetchImpl }).describe();
  assert.deepEqual(ca, { state: 'running', detail: 'Running', latestRevision: 'ca-community--abc', latestReadyRevision: 'ca-community--abc', replicas: 3 });
  assert.ok(calls.some((c) => c.url.includes('/revisions?api-version=2025-01-01')));
  const pg = await new AzureController({ resource: 'postgres', env: AZ_ENV, fetchImpl }).describe();
  assert.equal(pg.version, '16');
  // a failing revisions call gives null, not a made-up count
  const f = armFetch((url) => (url.includes('/revisions') ? { status: 500, body: {} } : { status: 200, body: { properties: { runningStatus: 'Running' } } }));
  assert.equal((await new AzureController({ resource: 'containerApp', env: AZ_ENV, fetchImpl: f.fetchImpl }).describe()).replicas, null);
});

// ── confirmation tokens ─────────────────────────────────────────────────────

test('confirmation: phrase and token must match the action and the staff member, and expire', () => {
  const now = 5_000_000;
  const { token } = issueConfirmToken({ secret: KEY, staffId: 'a@x.in', target: 'paused', now });
  const ok = (over = {}) => verifyConfirm({ secret: KEY, staffId: 'a@x.in', target: 'paused', phrase: 'PAUSE', token, now: now + 1000, ...over });
  assert.equal(ok().ok, true);
  assert.equal(ok({ phrase: 'pause' }).ok, false);
  assert.equal(ok({ phrase: 'RESUME' }).ok, false);
  assert.equal(ok({ staffId: 'b@x.in' }).ok, false);
  assert.equal(ok({ target: 'active', phrase: 'RESUME' }).ok, false);
  assert.equal(ok({ now: now + 3 * 60 * 1000 }).ok, false);
  assert.equal(ok({ token: `${token.slice(0, -2)}xx` }).ok, false);
  assert.equal(ok({ token: 'garbage' }).ok, false);
  assert.equal(ok({ token: undefined }).ok, false);
  assert.equal(ok({ secret: 'another-secret-entirely' }).ok, false);
});

test('pause/resume over the handler need the challenge token and the typed phrase', async () => {
  const h = harness({ who: 'admin' });
  const noToken = await h.run('POST', 'power/pause', { confirm: 'PAUSE', token: 'nope', reason: 'maintenance' });
  assert.equal(noToken.status, 403);
  assert.equal(noToken.body.code, 'CONFIRM_REQUIRED');
  const ch = await h.run('POST', 'power/challenge', { target: 'paused' });
  assert.equal(ch.body.data.phrase, 'PAUSE');
  const wrongPhrase = await h.run('POST', 'power/pause', { confirm: 'RESUME', token: ch.body.data.token, reason: 'maintenance' });
  assert.equal(wrongPhrase.status, 403);
  const noReason = await h.run('POST', 'power/pause', { confirm: 'PAUSE', token: ch.body.data.token });
  assert.equal(noReason.status, 400);
  assert.equal(h.powerCalls.length, 0);
  const good = await h.run('POST', 'power/pause', { confirm: 'PAUSE', token: ch.body.data.token, reason: 'maintenance' });
  assert.equal(good.status, 200);
  assert.deepEqual(h.powerCalls[0], ['request', { target: 'paused', actor: 'admin@upcheck.in', reason: 'maintenance' }]);
  assert.equal(h.audits.at(-1).action, 'power.pause');
  // another staff member cannot reuse that token
  const other = harness({ who: 'owner' });
  const stolen = await other.run('POST', 'power/pause', { confirm: 'PAUSE', token: ch.body.data.token, reason: 'maintenance' });
  assert.equal(stolen.status, 403);
  // resume needs no reason
  const ch2 = await h.run('POST', 'power/challenge', { target: 'active' });
  assert.equal((await h.run('POST', 'power/resume', { confirm: 'RESUME', token: ch2.body.data.token })).status, 200);
});
