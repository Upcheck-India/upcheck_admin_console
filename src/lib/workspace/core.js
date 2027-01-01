// Pure policy logic for the Cloud Workspace module (no I/O, fully unit-tested).

export const CAPS = ['access', 'power', 'manage', 'sudo'];
export const DEFAULT_ROLE_RULES = {
  'Console admin': { access: 'allow', power: 'allow' },
  Admin: { access: 'allow', power: 'allow' },
  Member: { access: 'allow', power: 'allow' },
  Intern: { access: 'deny', power: 'deny', manage: 'deny', sudo: 'deny' },
};
const DECISIONS = new Set(['allow', 'deny', 'inherit']);
const INACTIVE = new Set(['suspended', 'terminated', 'alumni', 'archived']);

export function isHardDenied(user) {
  return !user || user.role === 'Intern' || INACTIVE.has(user.employmentStatus);
}

// policy: { roles: {Role:{cap:decision}}, members: {userId:{cap:decision}} }
// Any deny (role or member) wins; otherwise any allow grants; absent = deny.
// `manage` never overrides an access deny, and sudo/manage are never implied.
export function resolveCapability(user, cap, policy = {}, { strongAuth = true } = {}) {
  if (!CAPS.includes(cap)) return { allowed: false, reason: 'unknown capability' };
  if (isHardDenied(user)) return { allowed: false, reason: 'account not eligible' };
  if (!strongAuth) return { allowed: false, reason: 'strong sign-in required' };
  const roleRule = { ...(DEFAULT_ROLE_RULES[user.role] || {}), ...((policy.roles || {})[user.role] || {}) };
  const memberRule = (policy.members || {})[String(user._id)] || {};
  const decisions = [roleRule[cap], memberRule[cap]].filter((d) => DECISIONS.has(d) && d !== 'inherit');
  if (decisions.includes('deny')) return { allowed: false, reason: 'denied by rule' };
  const base = resolveCapabilityBase(user, policy, strongAuth);
  if (cap !== 'access' && !base) return { allowed: false, reason: 'no desktop access' };
  if (decisions.includes('allow')) return { allowed: true, reason: 'allowed by rule' };
  return { allowed: false, reason: 'no grant' };
}

function resolveCapabilityBase(user, policy) {
  const roleRule = { ...(DEFAULT_ROLE_RULES[user.role] || {}), ...((policy.roles || {})[user.role] || {}) };
  const memberRule = (policy.members || {})[String(user._id)] || {};
  const d = [roleRule.access, memberRule.access];
  return !d.includes('deny') && d.includes('allow');
}

// Manager may not change own privileges.
export function canMutateRules({ actor, targetUserId, strongFresh }) {
  if (!strongFresh) return { ok: false, reason: 'fresh MFA required' };
  if (targetUserId && String(actor._id) === String(targetUserId)) return { ok: false, reason: 'cannot change own access' };
  return { ok: true };
}

// ---- runtime / lease / budget ----
export const POOL_HOURS = 240;
export const LEASE_CHOICES_H = [1, 2, 4, 8];
export const IDLE_WARN_MS = 20 * 60e3;
export const IDLE_STOP_MS = 30 * 60e3;
export const MAX_SESSIONS = 3;
export const BOOT_SHUTDOWN_RESERVE_MS = 10 * 60e3;

export function remainingPoolMs(usedMs, reservedMs = 0) {
  return Math.max(0, POOL_HOURS * 3600e3 - usedMs - reservedMs);
}

// Decide whether a start may proceed.
export function evaluateStart({ leaseHours, usedMs, azureState, watchdogHealthy, creditKnown, budgetOk, state }) {
  if (!LEASE_CHOICES_H.includes(leaseHours)) return { ok: false, reason: 'invalid lease' };
  if (!watchdogHealthy) return { ok: false, reason: 'watchdog unhealthy' };
  if (!creditKnown || !budgetOk) return { ok: false, reason: 'budget unknown or exhausted' };
  if (azureState === 'unknown') return { ok: false, reason: 'azure state unknown' };
  if (state === 'running' || state === 'starting') return { ok: true, idempotent: true };
  const need = leaseHours * 3600e3 + BOOT_SHUTDOWN_RESERVE_MS;
  if (remainingPoolMs(usedMs) < need) return { ok: false, reason: 'pooled hours exhausted' };
  return { ok: true, reserveMs: need };
}

// Watchdog decision: returns 'none' | 'warn' | 'deallocate'.
export function watchdogDecision({ now, leaseExpiresAt, lastActivityAt, activeSessions, usedMs, keepAliveUntil = 0 }) {
  if (usedMs >= POOL_HOURS * 3600e3) return 'deallocate';
  if (leaseExpiresAt && now >= leaseExpiresAt) return 'deallocate';
  if (activeSessions > 0) return 'none';
  if (keepAliveUntil > now) return 'none';
  const idle = now - lastActivityAt;
  if (idle >= IDLE_STOP_MS) return 'deallocate';
  if (idle >= IDLE_WARN_MS) return 'warn';
  return 'none';
}

// Ordinary stop is refused while other members are connected.
export function evaluateStop({ actorId, activeSessionUserIds, isManager, freshMfa }) {
  const others = activeSessionUserIds.filter((id) => String(id) !== String(actorId));
  if (others.length === 0) return { ok: true };
  if (isManager && freshMfa) return { ok: true, forced: true, warnMs: 10 * 60e3 };
  return { ok: false, reason: 'other sessions active' };
}

// Linux usernames: stable, non-colliding, derived from the ERP id.
export function linuxUsername(userId) {
  return 'u' + String(userId).toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12).padStart(8, '0');
}
