# Cloud Workspace runbook

Non-secret identifiers only. Secrets live in the operator's `~/.config/upcheck-workspace/` (mode 600) and in Vercel env.

## Resources
| Item | Value |
|---|---|
| ERP page | https://erp.upcheck.in/console/workspace |
| Desktop host | https://workspace.upcheck.in (Cloudflare Access app "Upcheck Dev Workspace", team `cool-hill-4844`) |
| Azure VM | `/subscriptions/01822c9a-42ba-454e-96e0-dc38445cd4f2/resourceGroups/upcheck-dev-workspace/providers/Microsoft.Compute/virtualMachines/upcheck-dev-workspace-01` |
| Size / disk | Standard_D4as_v5, Central India (regional), 512 GiB StandardSSD_LRS E20, Trusted Launch |
| Network | NSG default rules only (no Internet inbound); ufw deny incoming; Standard static IPv4 for egress |
| Tunnel | `upcheck-dev-workspace` (id `bdbe8303-ffe6-4156-b25e-87ea2cfdfd27`), ingress `/launch` -> 127.0.0.1:8090, `/guacamole` -> 127.0.0.1:8080, else 404 |
| Guacamole | 1.6.0 official images (digests in `/opt/upcheck-workspace/guac-digests.txt`), JSON auth only |

## Guest services (systemd)
`ws-guacd`, `ws-guacamole`, `ws-tunnel`, `ws-launch` (DynamicUser, loopback), `ws-agent` (root; accounts, sudo group `wssudo`, heartbeat).
Watchdog on `upcheck-ops-vm`: `ws-watchdog` (python3 stdlib, user-assigned managed identity `ws-watchdog-mi`, `/etc/upcheck-workspace/watchdog.env`).
Env files: `/etc/upcheck-workspace/{agent,launch,guac}.env`, `tunnel.token` (root 600).

## ERP env (Vercel, production)
`WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET`, `WORKSPACE_OIDC_REDIRECT_URI=https://erp.upcheck.in/api/workspace/sso/callback`,
`WORKSPACE_HOST=https://workspace.upcheck.in`, `WORKSPACE_GUAC_KEY`, `WORKSPACE_CRED_KEY`, `WORKSPACE_SERVICE_TOKEN_GUEST`,
`WORKSPACE_SERVICE_TOKEN_WATCHDOG`, `AZURE_WS_TENANT_ID`, `AZURE_WS_CLIENT_ID`, `AZURE_WS_CLIENT_CERT_PEM`, `AZURE_WS_VM_ID`
(the `AZURE_WS_*` values are the **ws-erp-controller** identity with a certificate credential whose private key is generated on the operator host; never the deployment identity, never a client secret).

## Remaining owner/admin setup (in order)
1. Identity admin (role `admin`, verified email, 2FA, session signed in with 2FA): `https://accounts.upcheck.in/admin?tab=clients` -> create two **web** (confidential) clients:
   - `Upcheck ERP Workspace`: redirect `https://erp.upcheck.in/api/workspace/sso/callback`, scopes `openid email`, skip consent on, end session on.
   - `Upcheck Workspace Access`: redirect `https://cool-hill-4844.cloudflareaccess.com/cdn-cgi/access/callback`, scopes `openid email`, skip consent on.
   Save each client id/secret (shown once) into `~/.config/upcheck-workspace/identity-clients.env` (600) as
   `WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET`, `ACCESS_OIDC_CLIENT_ID`, `ACCESS_OIDC_CLIENT_SECRET`.
2. Subscription Owner (Azure Cloud Shell is fine): upload the public `erp-controller.crt`, then `ERP_CERT_FILE=erp-controller.crt bash owner-setup-identities.sh`. It creates custom roles in the workspace RG, assigns them on the one VM, registers the certificate on `ws-erp-controller`, and attaches the watchdog managed identity to `upcheck-ops-vm`. It prints only ids (appId, tenant, MI clientId); no secret is produced.
3. Operator: `scripts/workspace/cloudflare-access-setup.sh`, then `push-vercel-env.sh`, redeploy, install watchdog with `install-watchdog.sh`.

## Budget gate
Starts are refused unless `workspace_policy` doc `_id: "budget"` has `creditOk: true` and no `halt`. A manager sets it only after reconciling actual credit and charges.

## Revocation / rollback
- Remove member access in Manage access; the agent locks the account and kills its sessions within ~1 min (pending sync shown until then).
- Suspected guest compromise: deallocate, rebuild from these scripts, rotate `ws-secrets.env` values, tunnel token and RDP credentials.
- Rollback: remove the Access allow policy (deny all), deallocate the VM, unset `WORKSPACE_*` in Vercel. Keep the disk until the owners decide.
