// Server-side access for the ERP admin dashboards: resolves the signed-in ERP
// user (the normal admin_token session, nothing extra), their grants, and the
// shared audit log. Pure decisions live in ./core.js.

import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import clientPromise from '../mongodb.js';
import { getAuthUserResult } from '../auth.js';
import { DASHBOARDS, isConsoleAdmin, levelAtLeast, resolveLevel } from './core.js';

export const GRANTS = 'admin_dashboard_grants';
export const AUDIT = 'admin_dashboard_audit';

export const json = (body, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The same token the ERP app already sends: Bearer header (mobile) or admin_token cookie (web). */
export function sessionToken(req) {
  const bearer = req.headers.get('authorization');
  if (bearer?.startsWith('Bearer ')) {
    const t = bearer.slice(7).trim();
    if (t && t !== 'null' && t !== 'undefined') return t;
  }
  return req.cookies?.get?.('admin_token')?.value ?? null;
}

/** Resolves the session. 503 (not 401) when the DB is briefly unreachable, so the app does not log the user out. */
export async function authenticate(req) {
  const result = await getAuthUserResult(req);
  if (result.status === 'db_unavailable') return { error: json({ error: 'Service temporarily unavailable' }, 503) };
  if (result.status !== 'ok') return { error: json({ error: 'Unauthorized' }, 401) };
  return { user: result.user, db: result.db, token: sessionToken(req) };
}

export async function teamIdsOf(db, user) {
  const uid = String(user._id);
  const ids = [uid];
  if (ObjectId.isValid(uid)) ids.push(new ObjectId(uid));
  const teams = await db.collection('teams').find({ members: { $in: ids } }, { projection: { _id: 1 } }).toArray();
  return teams.map((t) => String(t._id));
}

export async function levelFor(db, user, dashboardId) {
  if (isConsoleAdmin(user)) return 'write';
  const [grants, teamIds] = await Promise.all([
    db.collection(GRANTS).find({ dashboardId }).toArray(),
    teamIdsOf(db, user),
  ]);
  return resolveLevel({ user, teamIds, grants, dashboardId });
}

/** Authenticate and require `need` on one dashboard. */
export async function requireDashboard(req, dashboardId, need = 'read') {
  const auth = await authenticate(req);
  if (auth.error) return auth;
  const level = await levelFor(auth.db, auth.user, dashboardId);
  if (!levelAtLeast(level, need)) {
    // 404 would hide the dashboard's existence; 403 is clearer for an internal tool.
    return { error: json({ error: 'You do not have access to this dashboard' }, 403) };
  }
  return { ...auth, level };
}

export async function requireConsoleAdmin(req) {
  const auth = await authenticate(req);
  if (auth.error) return auth;
  if (!isConsoleAdmin(auth.user)) return { error: json({ error: 'Console admin only' }, 403) };
  return auth;
}

export async function accessibleDashboards(db, user) {
  const out = [];
  for (const d of DASHBOARDS) {
    const level = await levelFor(db, user, d.id);
    if (level !== 'none') out.push({ ...d, level });
  }
  return out;
}

/**
 * Append-only. Never stores search text, passwords, codes or sensitive
 * values: who, what, which dashboard, and the target id.
 */
export async function audit(db, user, entry) {
  try {
    await db.collection(AUDIT).insertOne({
      at: new Date(),
      actorId: String(user._id),
      actorName: user.username || user.email || String(user._id),
      ...entry,
    });
  } catch (err) {
    console.error('dashboard audit write failed:', err);
  }
}

export async function getDb() {
  return (await clientPromise).db('resources');
}
