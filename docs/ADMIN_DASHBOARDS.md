# Admin dashboards (ERP app)

Dashboards for products the company runs (first one: **Neerani**), opened from
the ERP mobile app: Home → Admin Dashboards. The ERP user signs in as usual.
No Neerani token is involved: this server holds Neerani's staff key.

## Access

- **Console admin**: always read and write on every dashboard. Cannot be revoked.
- Everyone else: only what a Console admin grants in **Admin Dashboards → Manage access**.
  A grant gives a *person*, a *role* (Admin / Member / Intern) or a *team* a level
  (`read` or `write`) on one dashboard. A person gets the highest level they hold
  through any of their own grant, their role, or their teams.
- Collection `admin_dashboard_grants`: `{ dashboardId, subjectType, subjectId, level, label, grantedBy*, grantedAt }`,
  unique on `(dashboardId, subjectType, subjectId)`.
- Every grant, revoke, elevation, write and sensitive read is appended to
  `admin_dashboard_audit` (who, what, target id; never search text, codes or secrets).

## Sensitive data and the elevated ("sudo") session

Without elevation a caller sees name, email, active/suspended, sign-in dates,
counts and aggregates. Truecaller accounts keep the phone number inside their
email, so those emails are shown as "Truecaller sign-in". Searching by digits
(a phone probe) needs elevation.

Needs elevation: phone, language, 2FA/push status, a user's farms, any farm
detail (location, members, ponds, cycles), **every write**, and changing grants.

- The person types `ELEVATE`, then proves identity with a **passkey** (Android)
  or a **6-digit code emailed to their account**. Codes expire in 10 minutes,
  allow 5 tries, and are resendable after 60 s. A code is bound to the session
  that requested it.
- The window lasts **10 minutes**, is bound to that session token, and can be
  ended early from the shield icon. Collection `admin_dashboard_sudo` (TTL-purged).
- Wrong codes answer **422, never 401**: the ERP app signs the user out on 401.

## Neerani proxy

`/api/admin-dashboards/neerani/<path>` forwards only an allowlist (see
`src/lib/adminDashboards/core.js`): app-stats, overview, users, farms, user
account actions, announcements, news, prices. Everything else is 404.
Unelevated list/detail responses are redacted server-side, not in the app.

## Environment (Vercel, production)

| Variable | Value |
| --- | --- |
| `NEERANI_API_URL` | `https://api.upcheck.in/api` |
| `NEERANI_ADMIN_KEY` | a dedicated random key, **not** anyone's personal staff key |

On Render (`upcheck-backend`), add that key's SHA-256 to `ADMIN_STAFF_KEYS`
under the name `erp-console`, keeping every existing entry (the value is a JSON
object `{ "name": "<sha256 hex>" }`):

```bash
node -e "const c=require('crypto');const k=c.randomBytes(32).toString('base64url');console.log('NEERANI_ADMIN_KEY=',k);console.log('erp-console hash=',c.createHash('sha256').update(k,'utf8').digest('hex'))"
```

Never put `NEERANI_ADMIN_KEY` in a `NEXT_PUBLIC_` variable or in the app.

## Tests

`npm run test:admin-dashboards` covers access resolution, the allowlist,
redaction and the sudo code logic.

## Community

Community moderation and the service power controls are two more dashboards
(`community`, `community-power`). See [community-admin.md](./community-admin.md).
