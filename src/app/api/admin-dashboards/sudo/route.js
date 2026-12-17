// /api/admin-dashboards/sudo
//   GET                         → { active, expiresAt }
//   POST { action: 'request', confirm: 'ELEVATE' }  email a 6-digit code
//   POST { action: 'verify', code }                 check it, open the 10-minute window
//   POST { action: 'passkey' }                      after POST /api/auth/reauth/passkey
//   POST { action: 'end' }                          drop the window early
//
// Never answers 401 for a wrong code: the ERP app signs the user out on any 401.

import { audit, authenticate, json } from '../../../../lib/adminDashboards/access.js';
import { elevateWithPasskey, endSudo, ensureSudoIndexes, getSudo, requestEmailCode, verifyEmailCode } from '../../../../lib/adminDashboards/sudo.js';

export async function GET(request) {
  const auth = await authenticate(request);
  if (auth.error) return auth.error;
  const s = await getSudo(auth.db, auth.user, auth.token);
  return json({ active: s.active, expiresAt: s.expiresAt });
}

export async function POST(request) {
  const auth = await authenticate(request);
  if (auth.error) return auth.error;
  const { db, user, token } = auth;
  const body = await request.json().catch(() => ({}));
  await ensureSudoIndexes(db);

  let result;
  switch (body.action) {
    case 'request':
      result = await requestEmailCode(db, user, token, body.confirm);
      break;
    case 'verify':
      result = await verifyEmailCode(db, user, token, body.code);
      if (result.status === 200) await audit(db, user, { kind: 'sudo', method: 'email' });
      break;
    case 'passkey':
      result = await elevateWithPasskey(db, user, token);
      if (result.status === 200) await audit(db, user, { kind: 'sudo', method: 'passkey' });
      break;
    case 'end':
      await endSudo(db, user, token);
      return json({ active: false });
    default:
      return json({ error: 'Unknown action' }, 400);
  }
  const { status, ...rest } = result;
  return json(rest, status);
}
