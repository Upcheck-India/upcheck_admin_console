// Pure helper for /api/auth/permissions: maps a session-resolution result to
// an HTTP status and body. Only the authenticated account's own permissions
// are ever returned.
const INACTIVE = new Set(['suspended', 'terminated']);

export function buildPermissionsResponse(result) {
  if (!result || result.status === 'unauthenticated') {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  if (result.status !== 'ok') {
    return { status: 503, body: { error: 'Service unavailable' } };
  }
  const user = result.user;
  if (!user || INACTIVE.has(user.employmentStatus)) {
    return { status: 401, body: { error: 'Unauthorized' } };
  }
  return {
    status: 200,
    body: {
      authenticated: true,
      permissions: Array.isArray(user.perms) ? user.perms : [],
    },
  };
}
