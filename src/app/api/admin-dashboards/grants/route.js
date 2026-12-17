// /api/admin-dashboards/grants  (Console admin only)
//   GET     list grants, plus the people/teams/roles that can be granted to
//   POST    grant or change a level: { dashboardId, subjectType, subjectId, level }
//   DELETE  revoke: { dashboardId, subjectType, subjectId }
//
// A grant names a user, a role or a team, so one row can open a dashboard to a
// whole team. Console admin is implicit and cannot be granted or revoked.

import { ObjectId } from 'mongodb';
import { AUDIT, GRANTS, audit, json, requireConsoleAdmin } from '../../../../lib/adminDashboards/access.js';
import { DASHBOARDS, GRANTABLE_ROLES, parseGrantInput } from '../../../../lib/adminDashboards/core.js';
import { getSudo } from '../../../../lib/adminDashboards/sudo.js';

// Changing who can see what is sensitive too: it needs the elevated session.
async function requireSudo(auth) {
  const s = await getSudo(auth.db, auth.user, auth.token);
  return s.active ? null : json({ error: 'Confirm your identity to continue', code: 'SUDO_REQUIRED' }, 403);
}

const displayName = (u) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || u.name || u.username || u.email || String(u._id);

async function labelFor(db, { subjectType, subjectId }) {
  if (subjectType === 'role') return subjectId;
  if (!ObjectId.isValid(subjectId)) return subjectId;
  if (subjectType === 'user') {
    const u = await db.collection('admin_users').findOne({ _id: new ObjectId(subjectId) }, { projection: { password: 0, sessionToken: 0 } });
    return u ? displayName(u) : null;
  }
  const t = await db.collection('teams').findOne({ _id: new ObjectId(subjectId) }, { projection: { name: 1 } });
  return t?.name ?? null;
}

export async function GET(request) {
  const auth = await requireConsoleAdmin(request);
  if (auth.error) return auth.error;
  const { db } = auth;

  const [grants, users, teams, log] = await Promise.all([
    db.collection(GRANTS).find({}).sort({ grantedAt: -1 }).toArray(),
    db
      .collection('admin_users')
      .find({}, { projection: { username: 1, firstName: 1, lastName: 1, name: 1, email: 1, role: 1 } })
      .sort({ username: 1 })
      .limit(1000)
      .toArray(),
    db.collection('teams').find({}, { projection: { name: 1 } }).sort({ name: 1 }).limit(500).toArray(),
    db.collection(AUDIT).find({ kind: { $in: ['grant', 'revoke'] } }).sort({ at: -1 }).limit(30).toArray(),
  ]);

  return json({
    dashboards: DASHBOARDS,
    roles: GRANTABLE_ROLES,
    grants: grants.map((g) => ({
      dashboardId: g.dashboardId,
      subjectType: g.subjectType,
      subjectId: g.subjectId,
      label: g.label ?? g.subjectId,
      level: g.level,
      grantedBy: g.grantedByName ?? null,
      grantedAt: g.grantedAt ?? null,
    })),
    users: users.map((u) => ({ id: String(u._id), label: displayName(u), role: u.role ?? null, email: u.email ?? null })),
    teams: teams.map((t) => ({ id: String(t._id), label: t.name || String(t._id) })),
    recent: log.map((l) => ({ at: l.at, actor: l.actorName, kind: l.kind, dashboardId: l.dashboardId, subject: l.subjectLabel, level: l.level })),
  });
}

export async function POST(request) {
  const auth = await requireConsoleAdmin(request);
  if (auth.error) return auth.error;
  const denied = await requireSudo(auth);
  if (denied) return denied;
  const { db, user } = auth;
  const parsed = parseGrantInput(await request.json().catch(() => null));
  if (parsed.error) return json({ error: parsed.error }, 400);
  const g = parsed.value;

  const label = await labelFor(db, g);
  if (g.subjectType !== 'role' && !label) return json({ error: 'That user or team does not exist' }, 404);

  await db.collection(GRANTS).createIndex({ dashboardId: 1, subjectType: 1, subjectId: 1 }, { unique: true }).catch(() => undefined);
  await db.collection(GRANTS).updateOne(
    { dashboardId: g.dashboardId, subjectType: g.subjectType, subjectId: g.subjectId },
    { $set: { level: g.level, label, grantedById: String(user._id), grantedByName: user.username || user.email, grantedAt: new Date() } },
    { upsert: true },
  );
  await audit(db, user, { kind: 'grant', dashboardId: g.dashboardId, subjectType: g.subjectType, subjectId: g.subjectId, subjectLabel: label, level: g.level });
  return json({ ok: true });
}

export async function DELETE(request) {
  const auth = await requireConsoleAdmin(request);
  if (auth.error) return auth.error;
  const denied = await requireSudo(auth);
  if (denied) return denied;
  const { db, user } = auth;
  const body = await request.json().catch(() => null);
  const parsed = parseGrantInput({ ...body, level: 'read' });
  if (parsed.error) return json({ error: parsed.error }, 400);
  const g = parsed.value;

  const existing = await db.collection(GRANTS).findOne({ dashboardId: g.dashboardId, subjectType: g.subjectType, subjectId: g.subjectId });
  if (!existing) return json({ error: 'No such grant' }, 404);
  await db.collection(GRANTS).deleteOne({ _id: existing._id });
  await audit(db, user, { kind: 'revoke', dashboardId: g.dashboardId, subjectType: g.subjectType, subjectId: g.subjectId, subjectLabel: existing.label ?? g.subjectId, level: existing.level });
  return json({ ok: true });
}
