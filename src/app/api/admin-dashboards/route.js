// GET /api/admin-dashboards
// The dashboards the signed-in ERP user may open, each with their level.
// Empty list = show nothing in the app (the hub entry is hidden).

import { accessibleDashboards, authenticate, json } from '../../../lib/adminDashboards/access.js';
import { isConsoleAdmin } from '../../../lib/adminDashboards/core.js';

export async function GET(request) {
  const auth = await authenticate(request);
  if (auth.error) return auth.error;
  const dashboards = await accessibleDashboards(auth.db, auth.user);
  return json({ dashboards, isConsoleAdmin: isConsoleAdmin(auth.user) });
}
