// src/app/api/auth/permissions/route.js
import { NextResponse } from 'next/server';
import { getAuthUserResult } from '../../../../lib/auth';
import { buildPermissionsResponse } from '../../../../lib/permissionsResponse';

// Returns the permissions of the authenticated caller only. The session is
// resolved through the canonical resolver (admin_sessions, with the legacy
// sessionToken fallback); it is never looked up by anything the client sends.
export async function GET(req) {
  try {
    const result = await getAuthUserResult(req);
    const { status, body } = buildPermissionsResponse(result);
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Permissions check error:', error);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
