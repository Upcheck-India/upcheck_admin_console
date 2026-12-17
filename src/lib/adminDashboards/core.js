// Pure logic for the ERP admin dashboards: access resolution, the Neerani
// proxy allowlist, field redaction and the sudo code helpers. No Next.js, no
// database, no network, so it can be unit-tested with `node --test`.

import crypto from 'node:crypto';

// ── Dashboards ──────────────────────────────────────────────────────────────

/** Add a dashboard here and it appears in the hub and in the grant UI. */
export const DASHBOARDS = [
  {
    id: 'neerani',
    name: 'Neerani',
    description: 'Downloads, users, farms and daily activity for the Neerani farming app.',
  },
];

export const LEVELS = ['read', 'write'];
const RANK = { none: 0, read: 1, write: 2 };

export const isDashboardId = (id) => DASHBOARDS.some((d) => d.id === id);
export const maxLevel = (a, b) => (RANK[a] >= RANK[b] ? a : b);
export const levelAtLeast = (have, need) => RANK[have ?? 'none'] >= RANK[need];

export const SUBJECT_TYPES = ['user', 'role', 'team'];
export const GRANTABLE_ROLES = ['Admin', 'Member', 'Intern'];

export const isConsoleAdmin = (user) => user?.role === 'Console admin';

/**
 * Highest level this user holds on one dashboard.
 *  - Console admin: always `write`, no grant row needed (and none can remove it).
 *  - Otherwise the best of: a grant to the user, to their role, or to any team
 *    they belong to. A grant never has to be repeated per person.
 */
export function resolveLevel({ user, teamIds = [], grants = [], dashboardId }) {
  if (!user) return 'none';
  if (isConsoleAdmin(user)) return 'write';
  const uid = String(user._id);
  const role = String(user.role || '').toLowerCase();
  const teams = new Set(teamIds.map(String));
  let best = 'none';
  for (const g of grants) {
    if (g.dashboardId !== dashboardId) continue;
    const hit =
      (g.subjectType === 'user' && String(g.subjectId) === uid) ||
      (g.subjectType === 'role' && String(g.subjectId).toLowerCase() === role) ||
      (g.subjectType === 'team' && teams.has(String(g.subjectId)));
    if (hit && RANK[g.level]) best = maxLevel(best, g.level);
  }
  return best;
}

/** Validates a grant payload from the Console admin. Returns { error } or { value }. */
export function parseGrantInput(body) {
  const dashboardId = String(body?.dashboardId || '');
  const subjectType = String(body?.subjectType || '');
  const subjectId = String(body?.subjectId || '').trim();
  const level = String(body?.level || '');
  if (!isDashboardId(dashboardId)) return { error: 'Unknown dashboard' };
  if (!SUBJECT_TYPES.includes(subjectType)) return { error: 'subjectType must be user, role or team' };
  if (!subjectId || subjectId.length > 100) return { error: 'subjectId is required' };
  if (!LEVELS.includes(level)) return { error: 'level must be read or write' };
  if (subjectType === 'role') {
    const role = GRANTABLE_ROLES.find((r) => r.toLowerCase() === subjectId.toLowerCase());
    if (!role) return { error: 'Console admin always has access; grant Admin, Member or Intern' };
    return { value: { dashboardId, subjectType, subjectId: role, level } };
  }
  return { value: { dashboardId, subjectType, subjectId, level } };
}

// ── Neerani proxy allowlist ─────────────────────────────────────────────────
//
// Nothing outside this table is reachable. `need` is the dashboard level, and
// `sudo` means the caller must hold an elevated session. `redact` names the
// stripping applied when the caller is NOT elevated.

const UUID = '[0-9a-fA-F-]{36}';
const ROUTES = [
  // aggregates only
  { method: 'GET', re: /^overview$/, need: 'read', sudo: false },
  { method: 'GET', re: /^app-stats$/, need: 'read', sudo: false },
  // directory: name/email visible, everything else only when elevated
  { method: 'GET', re: /^users$/, need: 'read', sudo: false, redact: 'userList' },
  { method: 'GET', re: new RegExp(`^users/${UUID}$`), need: 'read', sudo: false, redact: 'userDetail' },
  { method: 'GET', re: /^farms$/, need: 'read', sudo: false, redact: 'farmList' },
  { method: 'GET', re: new RegExp(`^farms/${UUID}$`), need: 'read', sudo: true },
  // account actions
  {
    method: 'POST',
    re: new RegExp(`^users/${UUID}/(suspend|reactivate|reset-2fa|clear-push-token)$`),
    need: 'write',
    sudo: true,
    audit: true,
  },
  // announcements
  { method: 'GET', re: /^announcements$/, need: 'read', sudo: false },
  { method: 'GET', re: new RegExp(`^announcements/${UUID}$`), need: 'read', sudo: false },
  { method: 'POST', re: /^announcements$/, need: 'write', sudo: true, audit: true },
  { method: 'PATCH', re: new RegExp(`^announcements/${UUID}$`), need: 'write', sudo: true, audit: true },
  { method: 'PATCH', re: new RegExp(`^announcements/${UUID}/(publish|unpublish)$`), need: 'write', sudo: true, audit: true },
  { method: 'DELETE', re: new RegExp(`^announcements/${UUID}$`), need: 'write', sudo: true, audit: true },
  // news
  { method: 'GET', re: /^news\/sources$/, need: 'read', sudo: false },
  { method: 'GET', re: /^news\/queue$/, need: 'read', sudo: false },
  { method: 'POST', re: /^news\/ingest$/, need: 'write', sudo: true, audit: true },
  { method: 'POST', re: /^news\/drafts$/, need: 'write', sudo: true, audit: true },
  { method: 'PATCH', re: new RegExp(`^news/queue/${UUID}/publish$`), need: 'write', sudo: true, audit: true },
  // prices (upstream path is /india/price-feeds)
  { method: 'GET', re: /^prices$/, need: 'read', sudo: false, upstream: 'india/price-feeds' },
  { method: 'POST', re: /^prices$/, need: 'write', sudo: true, audit: true, upstream: 'india/price-feeds' },
];

/** `segments` is the catch-all path. Returns the matching rule plus the upstream path, or null. */
export function matchNeeraniRoute(method, segments) {
  if (!Array.isArray(segments) || segments.some((s) => !s || s === '.' || s === '..' || s.includes('\\'))) return null;
  const path = segments.join('/');
  const rule = ROUTES.find((r) => r.method === method && r.re.test(path));
  if (!rule) return null;
  return { ...rule, path, upstream: rule.upstream ?? `admin/${path}` };
}

// ── Redaction ───────────────────────────────────────────────────────────────

const TRUECALLER = /@truecaller\.temp$/i;

/** Truecaller accounts keep the person's phone number inside the email. */
export const maskEmail = (email) => (email && TRUECALLER.test(email) ? 'Truecaller sign-in' : email ?? null);

/**
 * A 4+ digit search term is a phone-number probe (the backend matches digits
 * against phone and Truecaller emails). Only an elevated session may do it.
 */
export const isPhoneProbe = (q) => /\d{4,}/.test(String(q ?? '').replace(/[\s\-+()]/g, ''));

const userBase = (u) => ({
  id: u.id,
  email: maskEmail(u.email),
  firstName: u.firstName ?? null,
  lastName: u.lastName ?? null,
  createdAt: u.createdAt ?? null,
  lastLoginAt: u.lastLoginAt ?? null,
  isActive: u.isActive,
  authProvider: u.authProvider ?? null,
});

export const REDACTORS = {
  userList: (page) => ({
    ...page,
    items: (page.items || []).map((u) => ({ ...userBase(u), farmCount: u.farmCount ?? 0 })),
  }),
  userDetail: (u) => ({ ...userBase(u), farmCount: Array.isArray(u.farms) ? u.farms.length : 0 }),
  farmList: (page) => ({
    ...page,
    items: (page.items || []).map((f) => ({
      id: f.id,
      name: f.name,
      farmCode: f.farmCode ?? null,
      ownerName: f.ownerName ?? null,
      pondCount: f.pondCount ?? 0,
      activePondCount: f.activePondCount ?? 0,
      memberCount: f.memberCount ?? 0,
      lastActivityAt: f.lastActivityAt ?? null,
      createdAt: f.createdAt ?? null,
      deletedAt: f.deletedAt ?? null,
    })),
  }),
};

/** Non-elevated callers get the redacted shape; elevated callers get the upstream payload as is. */
export function applyRedaction(kind, data, elevated) {
  if (!kind || elevated) return { data, redacted: false };
  const fn = REDACTORS[kind];
  return fn ? { data: fn(data), redacted: true } : { data, redacted: false };
}

// ── Sudo ────────────────────────────────────────────────────────────────────

export const SUDO_TTL_MS = 10 * 60 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const CODE_RESEND_MS = 60 * 1000;
export const CODE_MAX_ATTEMPTS = 5;
export const CONFIRM_PHRASE = 'ELEVATE';

export const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

/** Salted by the session so a code cannot be replayed from another session. */
export const hashCode = (code, sessionHash) =>
  crypto.createHash('sha256').update(`${sessionHash}:${code}`).digest('hex');

export const hashSession = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

export function codeMatches(code, sessionHash, expectedHash) {
  const a = Buffer.from(hashCode(String(code ?? '').trim(), sessionHash), 'hex');
  const b = Buffer.from(String(expectedHash ?? ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Pure state check used by the verify route: what to do with a pending challenge. */
export function evaluateChallenge(challenge, now = Date.now()) {
  if (!challenge) return 'none';
  if (new Date(challenge.expiresAt).getTime() <= now) return 'expired';
  if ((challenge.attempts ?? 0) >= CODE_MAX_ATTEMPTS) return 'locked';
  return 'ok';
}

export const sudoActive = (doc, now = Date.now()) =>
  !!doc?.sudoExpiresAt && new Date(doc.sudoExpiresAt).getTime() > now;
