// Server-side confirmation for pause/resume. The UI makes the person type
// PAUSE or RESUME, but that alone is only a UI guard. The server also requires:
//   1. the typed phrase in the request, matching the action, and
//   2. a short-lived token it issued (POST power/challenge) to THIS staff member
//      for THIS action. So a stray or replayed request without the challenge
//      step cannot pause the service.
// The token is an HMAC, so no extra storage is needed. The HMAC key is derived
// from the service key with a domain label; without the key no token verifies.

import crypto from 'node:crypto';

export const CONFIRM_PHRASES = { paused: 'PAUSE', active: 'RESUME' };
export const CONFIRM_TTL_MS = 2 * 60 * 1000;

const deriveKey = (secret) => crypto.createHmac('sha256', String(secret)).update('community-power-confirm/v1').digest();
const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function issueConfirmToken({ secret, staffId, target, now = Date.now(), ttlMs = CONFIRM_TTL_MS }) {
  if (!secret) throw new Error('No confirmation secret');
  const payload = b64(JSON.stringify({ s: String(staffId), t: target, e: now + ttlMs, n: crypto.randomBytes(8).toString('hex') }));
  const sig = b64(crypto.createHmac('sha256', deriveKey(secret)).update(payload).digest());
  return { token: `${payload}.${sig}`, expiresAt: new Date(now + ttlMs) };
}

/** Returns { ok: true } or { ok: false, error }. */
export function verifyConfirm({ secret, staffId, target, phrase, token, now = Date.now() }) {
  if (String(phrase ?? '').trim() !== CONFIRM_PHRASES[target]) return { ok: false, error: `Type ${CONFIRM_PHRASES[target]} to confirm` };
  if (!secret || typeof token !== 'string' || token.length > 500) return { ok: false, error: 'Confirmation expired. Open the dialog again.' };
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return { ok: false, error: 'Confirmation expired. Open the dialog again.' };
  const expect = crypto.createHmac('sha256', deriveKey(secret)).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expect.length || !crypto.timingSafeEqual(given, expect)) return { ok: false, error: 'Confirmation expired. Open the dialog again.' };
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'Confirmation expired. Open the dialog again.' };
  }
  if (data.s !== String(staffId) || data.t !== target || !(data.e > now)) {
    return { ok: false, error: 'Confirmation expired. Open the dialog again.' };
  }
  return { ok: true };
}
