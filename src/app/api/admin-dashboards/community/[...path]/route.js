// /api/admin-dashboards/community/<path>
//
// The only door from the ERP console to the Community service's staff API.
// All logic is in src/lib/adminDashboards/community/handler.js (session, tiered
// RBAC, elevation, allow-list, validation, audit). This file only adapts Next.js.

import { json } from '../../../../../lib/adminDashboards/access.js';
import { getCommunityRuntime } from '../../../../../lib/adminDashboards/community/runtime.js';

// A power tick may wait on Azure for several seconds.
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

async function handle(request, { params }, method) {
  try {
    const { path } = await params;
    const { handler } = await getCommunityRuntime();
    return await handler.handle(request, { segments: path, method });
  } catch (err) {
    console.error('community route failure:', err?.name ?? 'Error');
    return json({ error: 'Unexpected error' }, 500);
  }
}

export const GET = (req, ctx) => handle(req, ctx, 'GET');
export const POST = (req, ctx) => handle(req, ctx, 'POST');
export const PUT = (req, ctx) => handle(req, ctx, 'PUT');
