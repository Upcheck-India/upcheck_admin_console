// Input validation for the Community admin proxy. Pure: no Next.js, no network.
// Every function returns { error } or { value }. Nothing is forwarded to the
// Community service unless it has been rebuilt from these allow-lists.

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

export const REPORT_STATUSES = ['open', 'actioned', 'dismissed'];
export const USER_STATUSES = ['active', 'suspended', 'banned'];
export const REPORT_ACTIONS = ['dismiss', 'remove', 'warn', 'suspend', 'ban'];
export const CONTENT_TYPES = ['post', 'comment'];
export const CONTENT_ACTIONS = ['remove', 'restore', 'mark_official', 'unmark_official'];
export const USER_ACTIONS = ['warn', 'suspend', 'ban', 'unban'];
export const SERVICE_STATES = ['active', 'paused'];

export const REASON_MIN = 3;
export const REASON_MAX = 500;
export const STATE_REASON_MAX = 300;
export const DAYS_MIN = 1;
export const DAYS_MAX = 365;

// Control characters (other than a plain space) never belong in a reason.
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** Trims, collapses whitespace runs and strips control characters. */
export const cleanText = (v) => String(v ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

export function parseReason(v, { required = true, min = REASON_MIN, max = REASON_MAX } = {}) {
  if (v === undefined || v === null || v === '') {
    return required ? { error: `A reason of ${min} to ${max} characters is required` } : { value: undefined };
  }
  if (typeof v !== 'string') return { error: 'Reason must be text' };
  const text = cleanText(v);
  if (text.length < min || text.length > max) return { error: `Reason must be ${min} to ${max} characters` };
  return { value: text };
}

export function parseDays(v) {
  if (!Number.isInteger(v) || v < DAYS_MIN || v > DAYS_MAX) return { error: `Days must be a whole number from ${DAYS_MIN} to ${DAYS_MAX}` };
  return { value: v };
}

const CURSOR_RE = /^[A-Za-z0-9_\-=.+/]{1,300}$/;
const TARGET_TYPE_RE = /^[a-z_]{1,30}$/;
const TARGET_ID_RE = /^[A-Za-z0-9:_.\-]{1,80}$/;

const int = (v, min, max) => {
  if (!/^\d{1,9}$/.test(String(v))) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
};

/** Builds a URLSearchParams from an allow-list of query fields. */
export const QUERY_BUILDERS = {
  none: () => ({ value: new URLSearchParams() }),
  reports: (q) => {
    const out = new URLSearchParams();
    if (q.has('status')) {
      if (!REPORT_STATUSES.includes(q.get('status'))) return { error: 'Unknown report status' };
      out.set('status', q.get('status'));
    }
    return withPaging(q, out, 100);
  },
  users: (q) => {
    const out = new URLSearchParams();
    if (q.has('q') && q.get('q') !== '') {
      const text = cleanText(q.get('q'));
      if (text.length > 60) return { error: 'Search is at most 60 characters' };
      if (text) out.set('q', text);
    }
    if (q.has('status')) {
      if (!USER_STATUSES.includes(q.get('status'))) return { error: 'Unknown user status' };
      out.set('status', q.get('status'));
    }
    return withPaging(q, out, 100);
  },
  audit: (q) => {
    const out = new URLSearchParams();
    if (q.has('targetType')) {
      if (!TARGET_TYPE_RE.test(q.get('targetType'))) return { error: 'Bad targetType' };
      out.set('targetType', q.get('targetType'));
    }
    if (q.has('targetId')) {
      if (!TARGET_ID_RE.test(q.get('targetId'))) return { error: 'Bad targetId' };
      out.set('targetId', q.get('targetId'));
    }
    if (q.has('before')) {
      const n = int(q.get('before'), 1, 2_000_000_000);
      if (n === null) return { error: 'Bad before' };
      out.set('before', String(n));
    }
    if (q.has('limit')) {
      const n = int(q.get('limit'), 1, 200);
      if (n === null) return { error: 'limit must be 1 to 200' };
      out.set('limit', String(n));
    }
    return { value: out };
  },
};

function withPaging(q, out, maxLimit) {
  if (q.has('cursor')) {
    if (!CURSOR_RE.test(q.get('cursor'))) return { error: 'Bad cursor' };
    out.set('cursor', q.get('cursor'));
  }
  if (q.has('limit')) {
    const n = int(q.get('limit'), 1, maxLimit);
    if (n === null) return { error: `limit must be 1 to ${maxLimit}` };
    out.set('limit', String(n));
  }
  return { value: out };
}

/** Request bodies, rebuilt field by field. `p` holds the validated path params. */
export const BODY_BUILDERS = {
  serviceState: (body) => {
    const state = body?.state;
    if (!SERVICE_STATES.includes(state)) return { error: 'state must be active or paused' };
    const reason = parseReason(body?.reason, { required: state === 'paused', max: STATE_REASON_MAX });
    if (reason.error) return reason;
    return { value: { state, ...(reason.value ? { reason: reason.value } : {}) } };
  },
  reportResolve: (body) => {
    const action = body?.action;
    if (!REPORT_ACTIONS.includes(action)) return { error: `action must be one of ${REPORT_ACTIONS.join(', ')}` };
    // The service lets a dismissal go without a reason; everything else needs one.
    const reason = parseReason(body?.reason, { required: action !== 'dismiss' });
    if (reason.error) return reason;
    const out = { action };
    if (reason.value) out.reason = reason.value;
    if (action === 'suspend') {
      const days = parseDays(body?.days);
      if (days.error) return days;
      out.days = days.value;
    }
    return { value: out };
  },
  content: (body, p) => {
    if (p.action === 'mark_official' || p.action === 'unmark_official') {
      if (p.type !== 'post') return { error: 'Only posts can be marked as verified' };
    }
    const reason = parseReason(body?.reason, { required: p.action === 'remove' });
    if (reason.error) return reason;
    return { value: reason.value ? { reason: reason.value } : {} };
  },
  userAction: (body, p) => {
    const reason = parseReason(body?.reason, { required: true });
    if (reason.error) return reason;
    const out = { reason: reason.value };
    if (p.action === 'suspend') {
      const days = parseDays(body?.days);
      if (days.error) return days;
      out.days = days.value;
    }
    return { value: out };
  },
};
