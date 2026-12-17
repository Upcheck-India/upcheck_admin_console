// Elevated ("sudo") sessions for sensitive dashboard data and every write.
//
// One elevation lasts 10 minutes and is bound to the session token that earned
// it, so another logged-in device of the same person is not elevated. The
// proof is either a fresh passkey assertion (the existing /auth/reauth/passkey
// ceremony) or a 6-digit code emailed to the account address. Before a code is
// sent, the person must type the confirm phrase (a deliberate act, enforced
// here and not only in the app).

import { sendTemplatedEmail, EMAIL_TYPES } from '../emailService.js';
import {
  CODE_MAX_ATTEMPTS,
  CODE_RESEND_MS,
  CODE_TTL_MS,
  CONFIRM_PHRASE,
  SUDO_TTL_MS,
  codeMatches,
  evaluateChallenge,
  hashCode,
  hashSession,
  newCode,
  sudoActive,
} from './core.js';

export const SUDO = 'admin_dashboard_sudo';

const key = (user, token) => ({ userId: String(user._id), sessionHash: hashSession(token) });

export async function ensureSudoIndexes(db) {
  // Documents vanish on their own once both the grant and any challenge are stale.
  await db.collection(SUDO).createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
}

export async function getSudo(db, user, token) {
  const doc = await db.collection(SUDO).findOne(key(user, token));
  return { active: sudoActive(doc), expiresAt: sudoActive(doc) ? doc.sudoExpiresAt : null, doc };
}

export async function endSudo(db, user, token) {
  await db.collection(SUDO).deleteOne(key(user, token));
}

/** Step 1 (email path): needs the typed phrase, then mails a code. */
export async function requestEmailCode(db, user, token, confirm) {
  if (String(confirm ?? '').trim() !== CONFIRM_PHRASE) {
    return { status: 400, error: `Type ${CONFIRM_PHRASE} to confirm` };
  }
  if (!user.email) return { status: 400, error: 'Your account has no email address for a verification code' };
  const k = key(user, token);
  const doc = await db.collection(SUDO).findOne(k);
  const sentAt = doc?.challenge?.sentAt ? new Date(doc.challenge.sentAt).getTime() : 0;
  if (Date.now() - sentAt < CODE_RESEND_MS) {
    const wait = Math.ceil((CODE_RESEND_MS - (Date.now() - sentAt)) / 1000);
    return { status: 429, error: `Wait ${wait}s before requesting another code` };
  }
  const code = newCode();
  const now = Date.now();
  await db.collection(SUDO).updateOne(
    k,
    {
      $set: {
        challenge: {
          codeHash: hashCode(code, k.sessionHash),
          sentAt: new Date(now),
          expiresAt: new Date(now + CODE_TTL_MS),
          attempts: 0,
        },
        purgeAt: new Date(now + CODE_TTL_MS + SUDO_TTL_MS),
      },
    },
    { upsert: true },
  );
  try {
    await sendTemplatedEmail(
      EMAIL_TYPES.VERIFICATION_CODE,
      { code, expiryMinutes: Math.round(CODE_TTL_MS / 60000), userName: user.username },
      { to: user.email },
    );
  } catch (err) {
    console.error('sudo code email failed:', err);
    await db.collection(SUDO).updateOne(k, { $unset: { challenge: '' } });
    return { status: 502, error: 'Could not send the verification email. Try again.' };
  }
  return { status: 200, sentTo: maskAddress(user.email), expiresInSeconds: CODE_TTL_MS / 1000 };
}

/** Step 2 (email path): attempts are counted before the comparison, so a crash cannot grant free guesses. */
export async function verifyEmailCode(db, user, token, code) {
  const k = key(user, token);
  const doc = await db.collection(SUDO).findOne(k);
  const state = evaluateChallenge(doc?.challenge);
  if (state === 'none') return { status: 400, error: 'Request a code first' };
  if (state === 'expired') return { status: 400, error: 'That code expired. Request a new one.' };
  if (state === 'locked') return { status: 429, error: 'Too many wrong codes. Request a new one.' };

  await db.collection(SUDO).updateOne(k, { $inc: { 'challenge.attempts': 1 } });
  if (!codeMatches(code, k.sessionHash, doc.challenge.codeHash)) {
    const left = CODE_MAX_ATTEMPTS - (doc.challenge.attempts ?? 0) - 1;
    // 422, never 401: the ERP app treats any 401 as "session over" and signs the user out.
    return { status: 422, error: left > 0 ? `Wrong code. ${left} tries left.` : 'Wrong code. Request a new one.' };
  }
  return grant(db, k);
}

/** Passkey path: the reauth/passkey route stamped `reauthAt`; it must be fresh (60s) and is consumed. */
export async function elevateWithPasskey(db, user, token) {
  const fresh = user.reauthAt && Date.now() - new Date(user.reauthAt).getTime() < 60 * 1000;
  const open = user.reauthExpires && new Date(user.reauthExpires).getTime() > Date.now();
  if (!fresh || !open) return { status: 403, error: 'Passkey confirmation required' };
  await db.collection('admin_users').updateOne({ _id: user._id }, { $unset: { reauthAt: '', reauthExpires: '' } });
  return grant(db, key(user, token));
}

async function grant(db, k) {
  const expiresAt = new Date(Date.now() + SUDO_TTL_MS);
  await db.collection(SUDO).updateOne(
    k,
    { $set: { sudoExpiresAt: expiresAt, purgeAt: expiresAt }, $unset: { challenge: '' } },
    { upsert: true },
  );
  return { status: 200, active: true, expiresAt };
}

function maskAddress(email) {
  const [name, domain] = String(email).split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
}
