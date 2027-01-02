# Community admin (ERP console)

Staff management of the Neerani **Community** service: overview, moderation
queue, users, verified posts, audit log, and pause/resume of the service.
Web UI: **Console admin → Community** (`/console-admin/community`).

The Community service is a separate backend. Its staff API (`/v1/admin/*`) is
called **server to server** with a secret key. The browser never sees the key
and never calls the service: it calls this console, and the console decides.

```
browser ──(admin_token session)──▶ /api/admin-dashboards/community/<op>   ◀── RBAC, elevation, allow-list, audit
                                        │  x-admin-key + x-staff-id
                                        ▼
                                   Community service /v1/admin/*
```

## Environment variables (names only, set in the server environment)

Required for the section to work:

| Variable | Purpose |
| --- | --- |
| `COMMUNITY_SERVICE_URL` | Base URL of the Community service (https; http only for localhost). No default: unset shows a "not configured" state. |
| `COMMUNITY_ADMIN_API_KEY` | The service's admin key (sent as `x-admin-key`). Also keys the pause/resume confirmation tokens. Never `NEXT_PUBLIC_`. |

Optional, for Azure power controls (all seven must be set, otherwise the UI says
"Azure controls not configured" and pause/resume only switches the Community API):

`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SUBSCRIPTION_ID`,
`AZURE_COMMUNITY_RG`, `COMMUNITY_CONTAINER_APP_NAME`, `COMMUNITY_POSTGRES_SERVER_NAME`

Optional:

| Variable | Purpose |
| --- | --- |
| `COMMUNITY_CRON_SECRET` | Secret for `/api/cron/community-power` (header `x-cron-secret`). Unset = the route refuses everything. |
| `COMMUNITY_POWER_TICK_BUDGET_MS` | How long one power "tick" may work before saving and returning (default 8000, max 50000). Keep below the function time limit. |

Use a dedicated service principal with only: read, start and stop on the one Container
App and the one PostgreSQL Flexible Server (plus read on the Container App's
revisions). Nothing else. Register the admin key's rotation in the Community
service (`ADMIN_API_KEY` / `ADMIN_API_KEY_NEXT`).

## Permissions

Two dashboards in the existing admin-dashboards grant model
(`src/lib/adminDashboards/core.js`). Grants are made in Admin Dashboards → Manage access,
to a person, a role or a team.

| Dashboard | `read` | `write` |
| --- | --- | --- |
| `community` | view overview, reports, users, audit log, service status | moderate: resolve reports, warn / suspend / ban / unban, remove / restore content, mark verified posts |
| `community-power` | (not grantable) | pause, resume, reconcile, direct service-state change. Also needs `community` read |

Enforced on the server, not only in the UI:

- **Console admin**: everything, always.
- **Admin**: may hold both dashboards. Recommended default: `community` write and `community-power` write for Admin.
- **Member**: may hold `community` (read or write) only. Never power, even if a grant is added.
- **Intern**: never. A grant to an Intern (user, team or role) has no effect and a role grant is refused.
- Every write needs the existing **elevated session** (type `ELEVATE`, emailed code), same as Neerani.
- Power actions also need a server-issued **confirmation token** tied to the person and action, plus the typed phrase `PAUSE` / `RESUME`.
- Out of the box nobody but Console admins has access: there are no default grants.

The service is told who acted: `x-staff-id` is the person's email (or `erp:<id>` if none).
Every mutation is also written to the ERP audit collection `admin_dashboard_audit`
(who, operation, target id, outcome; never the reason text).

## Pause and resume

States: `active`, `pausing`, `paused`, `resuming`, `error`. State lives in one MongoDB
document (`admin_community_power`) with a version and an expiring lock.

- **Pause**: set the Community API to paused (drain) → stop the Container App → stop PostgreSQL.
- **Resume**: start PostgreSQL and wait until `Ready` → start the Container App → poll `GET {COMMUNITY_SERVICE_URL}/ready` → set the API active.
- Each step reads the real state first and skips if already in the target state. Repeating an action is safe.
- The open page drives the sequence in short slices (`POST power/tick`). If the tab is closed, the cron route (below) finishes it.
- A failed step leaves state `error`, keeps finished steps, and shows the step and message. Press the same action again to continue.
- Pausing during a resume (or the reverse) is refused until the running one ends.

### What pausing does not save

Storage (database and media), the container registry and backups keep billing while paused.
Only Container App compute and PostgreSQL compute stop.

### Reconcile and the 7-day restart

Azure starts a stopped PostgreSQL Flexible Server again after 7 days. While the service is
paused, **Reconcile** (button, or the cron route) finds the server running again and stops it.
It never changes the service state and does nothing when the service is active or in transition.

### Scheduling (not configured in `vercel.json`)

Call this from any scheduler you control (GitHub Actions, cron-job.org, Azure Logic App), daily is enough:

```
curl -fsS -X POST https://<console-host>/api/cron/community-power -H "x-cron-secret: $COMMUNITY_CRON_SECRET"
```

Each call advances an unfinished pause/resume, otherwise reconciles. No cron entry was added to
`vercel.json`; add one only if you decide to (Vercel sends `Authorization: Bearer $CRON_SECRET`, not `x-cron-secret`, so a scheduled Vercel cron needs a small wrapper).

## Runbook

**Pause for a planned stop**: Community → Service controls → Pause → give a reason (shown to app users) →
type `PAUSE`. Watch the steps go green. Expected: `paused`.

**Resume**: Resume → type `RESUME`. Expect several minutes (database start). Expected: `active`.

**A step failed** (state `error`): read the message, fix the cause (permissions, Azure outage), press the same
action again. If Azure is stuck in a transitional state, wait: steps wait on `Starting`/`Stopping`/`Progressing`.

**Page closed mid-way**: nothing is lost. Open the page again or call the cron route.

**Console unavailable: CLI fallback** (needs `az login` and the right subscription):

```bash
# pause (order matters)
# 1. set the API to paused: PUT /v1/admin/service-state {"state":"paused","reason":"..."} with the admin key
az containerapp stop  -g "$AZURE_COMMUNITY_RG" -n "$COMMUNITY_CONTAINER_APP_NAME"
az postgres flexible-server stop -g "$AZURE_COMMUNITY_RG" -n "$COMMUNITY_POSTGRES_SERVER_NAME"

# resume (order matters)
az postgres flexible-server start -g "$AZURE_COMMUNITY_RG" -n "$COMMUNITY_POSTGRES_SERVER_NAME"
az postgres flexible-server show  -g "$AZURE_COMMUNITY_RG" -n "$COMMUNITY_POSTGRES_SERVER_NAME" --query state   # wait for "Ready"
az containerapp start -g "$AZURE_COMMUNITY_RG" -n "$COMMUNITY_CONTAINER_APP_NAME"
curl -fsS "$COMMUNITY_SERVICE_URL/ready"                                                                        # wait for 200
# 2. then set the API active: PUT /v1/admin/service-state {"state":"active"}
```

**Recovery**: after using the CLI, the console's state may disagree with reality. Open Service controls and run the
matching action (Pause or Resume): every step sees the resource already in its target state and skips, and the state
document ends up correct. If the state is stuck at `pausing`/`resuming` with no worker (lock expired), just press
**Refresh**; the next tick takes over. To clear a wedged lock manually, delete the `lock` field on the
`admin_community_power` document `{ _id: "community" }`; do this only when no tick is running.

## Not shown, on purpose

Request count, error rate, Azure cost and credit show **Not available**: this console has no
metrics or billing source connected, and nothing is estimated.

## Tests

`npm run test:community-admin` (plain `node --test`, no database or network).
