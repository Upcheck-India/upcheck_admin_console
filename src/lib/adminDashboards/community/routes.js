// The ONLY operations the console will perform against the Community service.
// This is an allow-list, not a proxy: a request is matched against a fixed
// table, its inputs are rebuilt from validated fields, and the upstream path is
// assembled here from constants. Nothing from the browser becomes a path,
// header or method upstream unless it passed a matcher below.
//
// `tier` maps onto the console RBAC (see TIERS):
//   view      community:read
//   moderate  community:write            (+ elevated session)
//   power     community:read + community-power:write   (+ elevated session)

import {
  BODY_BUILDERS,
  CONTENT_ACTIONS,
  CONTENT_TYPES,
  QUERY_BUILDERS,
  USER_ACTIONS,
  isUuid,
} from './validation.js';

export const DASHBOARD = 'community';
export const POWER_DASHBOARD = 'community-power';

/** Each tier lists every [dashboard, level] pair the caller must hold. */
export const TIERS = {
  view: [[DASHBOARD, 'read']],
  moderate: [[DASHBOARD, 'write']],
  power: [[DASHBOARD, 'read'], [POWER_DASHBOARD, 'write']],
};

const uuid = (name) => ({ name, test: isUuid });
const oneOf = (name, list) => ({ name, test: (s) => list.includes(s) });

const upstream = (method, path, extra = {}) => ({ method, path, ...extra });

/**
 * kind 'upstream' : forwarded to the Community service.
 * kind 'power'    : handled by the console's own power state machine.
 * kind 'config'   : answered locally (is the section configured).
 */
export const COMMUNITY_ROUTES = [
  { op: 'config.get', method: 'GET', pattern: ['config'], tier: 'view', kind: 'config' },

  // service state (direct API flag) — power tier, because it takes the app offline for users
  {
    op: 'state.get', method: 'GET', pattern: ['state'], tier: 'view', kind: 'upstream',
    build: () => ({ upstream: upstream('GET', '/v1/admin/service-state') }),
  },
  {
    op: 'state.set', method: 'PUT', pattern: ['state'], tier: 'power', sudo: true, audit: true, kind: 'upstream', body: 'serviceState',
    build: (_p, _q, body) => ({ upstream: upstream('PUT', '/v1/admin/service-state', { body }), target: { type: 'service', id: 'community' }, meta: { state: body.state } }),
  },

  {
    op: 'stats.get', method: 'GET', pattern: ['stats'], tier: 'view', kind: 'upstream',
    build: () => ({ upstream: upstream('GET', '/v1/admin/stats') }),
  },

  {
    op: 'reports.list', method: 'GET', pattern: ['reports'], tier: 'view', kind: 'upstream', query: 'reports',
    build: (_p, query) => ({ upstream: upstream('GET', '/v1/admin/reports', { query }) }),
  },
  {
    op: 'reports.resolve', method: 'POST', pattern: ['reports', uuid('id'), 'resolve'], tier: 'moderate', sudo: true, audit: true, kind: 'upstream', body: 'reportResolve',
    build: (p, _q, body) => ({
      upstream: upstream('POST', `/v1/admin/reports/${p.id}/resolve`, { body }),
      target: { type: 'report', id: p.id },
      meta: { action: body.action, days: body.days ?? null },
    }),
  },

  {
    op: 'content.act', method: 'POST', pattern: ['content', oneOf('type', CONTENT_TYPES), uuid('id'), oneOf('action', CONTENT_ACTIONS)], tier: 'moderate', sudo: true, audit: true, kind: 'upstream', body: 'content',
    build: (p, _q, body) => ({
      upstream: upstream('POST', `/v1/admin/content/${p.type}/${p.id}/${p.action}`, { body }),
      target: { type: p.type, id: p.id },
      meta: { action: p.action },
    }),
  },

  {
    op: 'users.list', method: 'GET', pattern: ['users'], tier: 'view', kind: 'upstream', query: 'users',
    build: (_p, query) => ({ upstream: upstream('GET', '/v1/admin/users', { query }) }),
  },
  {
    op: 'users.act', method: 'POST', pattern: ['users', uuid('id'), oneOf('action', USER_ACTIONS)], tier: 'moderate', sudo: true, audit: true, kind: 'upstream', body: 'userAction',
    build: (p, _q, body) => ({
      upstream: upstream('POST', `/v1/admin/users/${p.id}/${p.action}`, { body }),
      target: { type: 'profile', id: p.id },
      meta: { action: p.action, days: body.days ?? null },
    }),
  },

  {
    op: 'audit.list', method: 'GET', pattern: ['audit'], tier: 'view', kind: 'upstream', query: 'audit',
    build: (_p, query) => ({ upstream: upstream('GET', '/v1/admin/audit', { query }) }),
  },

  // power controls: console state machine, never forwarded as-is
  { op: 'power.status', method: 'GET', pattern: ['power'], tier: 'view', kind: 'power' },
  { op: 'power.challenge', method: 'POST', pattern: ['power', 'challenge'], tier: 'power', sudo: true, kind: 'power' },
  { op: 'power.pause', method: 'POST', pattern: ['power', 'pause'], tier: 'power', sudo: true, audit: true, kind: 'power' },
  { op: 'power.resume', method: 'POST', pattern: ['power', 'resume'], tier: 'power', sudo: true, audit: true, kind: 'power' },
  { op: 'power.tick', method: 'POST', pattern: ['power', 'tick'], tier: 'power', sudo: true, audit: true, kind: 'power' },
  { op: 'power.reconcile', method: 'POST', pattern: ['power', 'reconcile'], tier: 'power', sudo: true, audit: true, kind: 'power' },
];

/** The ops the service-side fetch layer may be asked for (used by the client as a second fence). */
export const UPSTREAM_PATH_RES = [
  /^\/v1\/admin\/service-state$/,
  /^\/v1\/admin\/stats$/,
  /^\/v1\/admin\/reports$/,
  /^\/v1\/admin\/reports\/[0-9a-fA-F-]{36}\/resolve$/,
  /^\/v1\/admin\/content\/(post|comment)\/[0-9a-fA-F-]{36}\/(remove|restore|mark_official|unmark_official)$/,
  /^\/v1\/admin\/users$/,
  /^\/v1\/admin\/users\/[0-9a-fA-F-]{36}\/(warn|suspend|ban|unban)$/,
  /^\/v1\/admin\/audit$/,
];

export const isAllowedUpstreamPath = (path) => UPSTREAM_PATH_RES.some((re) => re.test(path));

/**
 * Matches method + catch-all segments. Returns { route, params } or null (404).
 * Anything with an empty, dot, backslash or encoded-separator segment is rejected.
 */
export function matchCommunityRoute(method, segments) {
  if (!Array.isArray(segments) || !segments.length) return null;
  if (segments.some((s) => typeof s !== 'string' || !s || s === '.' || s === '..' || /[\\/%]/.test(s))) return null;
  for (const route of COMMUNITY_ROUTES) {
    if (route.method !== method || route.pattern.length !== segments.length) continue;
    const params = {};
    const ok = route.pattern.every((part, i) => {
      if (typeof part === 'string') return part === segments[i];
      if (!part.test(segments[i])) return false;
      params[part.name] = segments[i];
      return true;
    });
    if (ok) return { route, params };
  }
  return null;
}

/**
 * Validates the query and body for a matched route and produces the upstream
 * request. Returns { error } (400) or { plan } where plan is
 * { upstream: {method,path,query?,body?}, target?, meta? }.
 */
export function planRequest(route, params, searchParams, rawBody) {
  let query;
  if (route.query) {
    const q = QUERY_BUILDERS[route.query](searchParams);
    if (q.error) return { error: q.error };
    query = q.value;
  }
  let body;
  if (route.body) {
    const b = BODY_BUILDERS[route.body](rawBody, params);
    if (b.error) return { error: b.error };
    body = b.value;
  }
  return { plan: route.build(params, query, body) };
}
