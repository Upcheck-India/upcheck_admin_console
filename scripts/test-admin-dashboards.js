// node --test scripts/test-admin-dashboards.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BODY_BUILDERS,
  CODE_MAX_ATTEMPTS,
  applyRedaction,
  codeMatches,
  evaluateChallenge,
  hashCode,
  hashSession,
  isPhoneProbe,
  levelAtLeast,
  matchNeeraniRoute,
  maskEmail,
  newCode,
  parseGrantInput,
  resolveLevel,
  sudoActive,
} from '../src/lib/adminDashboards/core.js';

const U = '3f0c5a2e-7c3b-4c1a-9d57-0b6b1d2c8e11';
const user = (role = 'Member', id = 'u1') => ({ _id: id, role });

test('Console admin is always write, with no grant rows', () => {
  assert.equal(resolveLevel({ user: user('Console admin'), dashboardId: 'neerani' }), 'write');
});

test('no grant means no access', () => {
  assert.equal(resolveLevel({ user: user(), dashboardId: 'neerani', grants: [] }), 'none');
});

test('user, role and team grants resolve, highest wins', () => {
  const grants = [
    { dashboardId: 'neerani', subjectType: 'role', subjectId: 'Member', level: 'read' },
    { dashboardId: 'neerani', subjectType: 'team', subjectId: 't9', level: 'write' },
    { dashboardId: 'other', subjectType: 'user', subjectId: 'u1', level: 'write' },
  ];
  assert.equal(resolveLevel({ user: user(), dashboardId: 'neerani', grants }), 'read');
  assert.equal(resolveLevel({ user: user(), teamIds: ['t9'], dashboardId: 'neerani', grants }), 'write');
  assert.equal(resolveLevel({ user: user('Intern'), dashboardId: 'neerani', grants }), 'none');
});

test('role match is case-insensitive; a grant to another dashboard does not leak', () => {
  const grants = [{ dashboardId: 'neerani', subjectType: 'role', subjectId: 'member', level: 'read' }];
  assert.equal(resolveLevel({ user: user('Member'), dashboardId: 'neerani', grants }), 'read');
  assert.equal(resolveLevel({ user: user('Member'), dashboardId: 'x', grants }), 'none');
});

test('levelAtLeast', () => {
  assert.ok(levelAtLeast('write', 'read'));
  assert.ok(!levelAtLeast('read', 'write'));
  assert.ok(!levelAtLeast('none', 'read'));
});

test('grant input validation', () => {
  assert.ok(parseGrantInput({ dashboardId: 'neerani', subjectType: 'user', subjectId: 'abc', level: 'read' }).value);
  assert.ok(parseGrantInput({ dashboardId: 'nope', subjectType: 'user', subjectId: 'a', level: 'read' }).error);
  assert.ok(parseGrantInput({ dashboardId: 'neerani', subjectType: 'user', subjectId: 'a', level: 'admin' }).error);
  assert.ok(parseGrantInput({ dashboardId: 'neerani', subjectType: 'role', subjectId: 'Console admin', level: 'read' }).error);
  assert.equal(parseGrantInput({ dashboardId: 'neerani', subjectType: 'role', subjectId: 'admin', level: 'write' }).value.subjectId, 'Admin');
});

test('allowlist: known routes match, unknown and traversal do not', () => {
  assert.equal(matchNeeraniRoute('GET', ['app-stats']).upstream, 'admin/app-stats');
  assert.equal(matchNeeraniRoute('GET', ['prices']).upstream, 'india/price-feeds');
  assert.equal(matchNeeraniRoute('POST', ['users', U, 'suspend']).need, 'write');
  assert.equal(matchNeeraniRoute('GET', ['farms', U]).sudo, true);
  assert.equal(matchNeeraniRoute('GET', ['feedback', 'export']), null); // not exposed
  assert.equal(matchNeeraniRoute('DELETE', ['users', U]), null); // no such action
  assert.equal(matchNeeraniRoute('GET', ['users', '..', 'feedback']), null);
  assert.equal(matchNeeraniRoute('GET', ['users', 'not-a-uuid']), null);
  assert.equal(matchNeeraniRoute('GET', ['access-log']), null);
});

test('every mutating route needs write and sudo', () => {
  const mutating = [
    ['POST', ['users', U, 'reset-2fa']],
    ['POST', ['announcements']],
    ['PATCH', ['announcements', U]],
    ['PATCH', ['announcements', U, 'publish']],
    ['DELETE', ['announcements', U]],
    ['POST', ['news', 'ingest']],
    ['POST', ['news', 'drafts']],
    ['PATCH', ['news', 'queue', U, 'publish']],
    ['POST', ['prices']],
  ];
  for (const [m, p] of mutating) {
    const r = matchNeeraniRoute(m, p);
    assert.ok(r, `${m} ${p.join('/')}`);
    assert.equal(r.need, 'write');
    assert.equal(r.sudo, true);
    assert.equal(r.audit, true);
  }
});

test('truecaller emails are masked (the number is inside them)', () => {
  assert.equal(maskEmail('919876543210@truecaller.temp'), 'Truecaller sign-in');
  assert.equal(maskEmail('a@b.com'), 'a@b.com');
});

test('phone-style searches are probes; names and short numbers are not', () => {
  assert.ok(isPhoneProbe('98765'));
  assert.ok(isPhoneProbe('+91 98765 43210'));
  assert.ok(!isPhoneProbe('ravi'));
  assert.ok(!isPhoneProbe('12'));
  assert.ok(!isPhoneProbe(undefined));
});

test('redaction: user list keeps name+email, drops phone, 2fa, push, and masks truecaller', () => {
  const page = {
    total: 2,
    items: [
      { id: '1', email: 'a@b.com', firstName: 'A', lastName: 'B', phone: '+919999999999', is2faEnabled: true, authProvider: 'email', isActive: true, farmCount: 2 },
      { id: '2', email: '919876543210@truecaller.temp', firstName: null, lastName: null, phone: null, isActive: true },
    ],
  };
  const { data, redacted } = applyRedaction('userList', page, false);
  assert.ok(redacted);
  assert.equal(data.items[0].email, 'a@b.com');
  assert.equal(data.items[1].email, 'Truecaller sign-in');
  for (const u of data.items) {
    assert.equal('phone' in u, false);
    assert.equal('is2faEnabled' in u, false);
  }
  assert.equal(JSON.stringify(data).includes('919876543210'), false);
});

test('redaction: user detail drops farms/phone/language; farm list drops location and owner email', () => {
  const d = applyRedaction('userDetail', { id: '1', email: 'a@b.com', phone: '9', farms: [{ farmId: 'f' }], language: 'ta', hasPushToken: true }, false).data;
  assert.deepEqual(Object.keys(d).sort(), ['authProvider', 'createdAt', 'email', 'farmCount', 'firstName', 'id', 'isActive', 'lastLoginAt', 'lastName']);
  assert.equal(d.farmCount, 1);
  const f = applyRedaction('farmList', { items: [{ id: 'f', name: 'N', stateCode: 'AP', districtCode: 'X', ownerEmail: 'o@x.com', ownerName: 'O' }] }, false).data.items[0];
  assert.equal('stateCode' in f, false);
  assert.equal('ownerEmail' in f, false);
  assert.equal(f.ownerName, 'O');
});

test('redaction is skipped when elevated', () => {
  const page = { items: [{ id: '1', phone: '999' }] };
  const r = applyRedaction('userList', page, true);
  assert.equal(r.redacted, false);
  assert.equal(r.data.items[0].phone, '999');
});

test('sudo codes: 6 digits, session-bound, constant-time compare', () => {
  const code = newCode();
  assert.match(code, /^\d{6}$/);
  const s1 = hashSession('tokenA');
  const s2 = hashSession('tokenB');
  const stored = hashCode(code, s1);
  assert.ok(codeMatches(code, s1, stored));
  assert.ok(codeMatches(` ${code} `, s1, stored));
  assert.ok(!codeMatches(code, s2, stored)); // another session cannot reuse it
  assert.ok(!codeMatches('000000' === code ? '111111' : '000000', s1, stored));
  assert.ok(!codeMatches(code, s1, ''));
});

test('challenge state: none, expired, locked, ok', () => {
  const now = Date.now();
  assert.equal(evaluateChallenge(null), 'none');
  assert.equal(evaluateChallenge({ expiresAt: new Date(now - 1), attempts: 0 }, now), 'expired');
  assert.equal(evaluateChallenge({ expiresAt: new Date(now + 1000), attempts: CODE_MAX_ATTEMPTS }, now), 'locked');
  assert.equal(evaluateChallenge({ expiresAt: new Date(now + 1000), attempts: 1 }, now), 'ok');
});

test('sudo window expires', () => {
  const now = Date.now();
  assert.ok(sudoActive({ sudoExpiresAt: new Date(now + 1000) }, now));
  assert.ok(!sudoActive({ sudoExpiresAt: new Date(now - 1) }, now));
  assert.ok(!sudoActive(null, now));
});

test('support inbox routes: read for list/detail/notes, write+sudo for reply and notes', () => {
  assert.equal(matchNeeraniRoute('GET', ['feedback']).redact, 'feedbackList');
  assert.equal(matchNeeraniRoute('GET', ['feedback', U]).redact, 'feedbackDetail');
  assert.equal(matchNeeraniRoute('GET', ['feedback', U, 'notes']).need, 'read');
  const upd = matchNeeraniRoute('PATCH', ['feedback', U]);
  assert.equal(upd.need, 'write'); assert.equal(upd.sudo, true); assert.equal(upd.body, 'feedbackUpdate');
  const note = matchNeeraniRoute('POST', ['feedback', U, 'notes']);
  assert.equal(note.need, 'write'); assert.equal(note.sudo, true);
  assert.equal(matchNeeraniRoute('GET', ['analytics']).upstream, 'admin/analytics');
  assert.equal(matchNeeraniRoute('DELETE', ['feedback', U]), null);
});

test('feedback photos are stripped unless elevated', () => {
  const r = { id: 'f', message: 'hi', attachmentPaths: ['a', 'b'], attachmentUrls: ['u1', 'u2'], attachmentThumbUrls: ['t1', 't2'] };
  const out = applyRedaction('feedbackDetail', r, false).data;
  assert.deepEqual(out.attachmentUrls, []);
  assert.equal(out.attachmentCount, 2);
  assert.equal('attachmentPaths' in out, false);
  assert.equal(out.message, 'hi');
  assert.deepEqual(applyRedaction('feedbackDetail', r, true).data.attachmentUrls, ['u1', 'u2']);
});

test('feedback bodies: allowlisted, attribution from the ERP session', () => {
  const user = { firstName: 'Asha', lastName: 'K', username: 'asha' };
  const u = BODY_BUILDERS.feedbackUpdate({ status: 'done', adminResponse: 'Fixed', respondedBy: 'someone else', userId: 'x' }, user);
  assert.deepEqual(u.value, { status: 'done', adminResponse: 'Fixed', respondedBy: 'Asha K' });
  assert.ok(BODY_BUILDERS.feedbackUpdate({ status: 'bogus' }, user).error);
  assert.ok(BODY_BUILDERS.feedbackUpdate({}, user).error);
  assert.deepEqual(BODY_BUILDERS.feedbackUpdate({ assignee: null }, user).value, { assignee: '' });
  const n = BODY_BUILDERS.feedbackNote({ note: '  checked logs ', author: 'fake' }, { username: 'asha' });
  assert.deepEqual(n.value, { note: 'checked logs', author: 'asha' });
  assert.ok(BODY_BUILDERS.feedbackNote({ note: '   ' }, user).error);
});

test('feedback rows never carry unknown fields such as a user relation', () => {
  const r = { id: 'f', message: 'm', user: { email: 'x@y.z', passwordHash: 'h' }, farm: { name: 'F' }, attachmentPaths: [] };
  for (const elevated of [false, true]) {
    const d = applyRedaction('feedbackDetail', r, elevated).data;
    assert.equal('user' in d, false);
    assert.equal('farm' in d, false);
    const l = applyRedaction('feedbackList', [r], elevated).data[0];
    assert.equal('user' in l, false);
  }
});
