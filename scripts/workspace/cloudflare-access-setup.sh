#!/usr/bin/env bash
# Attach Upcheck Identity (generic OIDC + PKCE) to the workspace Access app and add the allow policy.
# Inputs (never printed): ~/.config/upcheck-workspace/cloudflare.env (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)
#                         ~/.config/upcheck-workspace/identity-clients.env (ACCESS_OIDC_CLIENT_ID, ACCESS_OIDC_CLIENT_SECRET)
# Until this runs the Access app has no allow policy and denies everyone.
set -euo pipefail
D=~/.config/upcheck-workspace; set -a; . "$D/cloudflare.env"; . "$D/identity-clients.env"; set +a
A=$CLOUDFLARE_ACCOUNT_ID; APP=$(jq -r .id "$D/access-app.json"); B=https://api.cloudflare.com/client/v4
cf() { curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' "$@"; }
IDP=$(cf "$B/accounts/$A/access/identity_providers" | jq -r '.result[] | select(.name=="Upcheck Identity") | .id' | head -1)
BODY=$(jq -n --arg id "$ACCESS_OIDC_CLIENT_ID" --arg s "$ACCESS_OIDC_CLIENT_SECRET" '{name:"Upcheck Identity",type:"oidc",config:{
  client_id:$id, client_secret:$s,
  auth_url:"https://accounts.upcheck.in/api/auth/oauth2/authorize",
  token_url:"https://accounts.upcheck.in/api/auth/oauth2/token",
  certs_url:"https://accounts.upcheck.in/api/auth/jwks",
  pkce_enabled:true, email_claim_name:"email", scopes:["openid","email"], claims:["sub","amr","auth_time"]}}')
if [ -n "$IDP" ]; then cf -X PUT "$B/accounts/$A/access/identity_providers/$IDP" -d "$BODY" | jq -c '{ok:.success,err:.errors}'
else IDP=$(cf -X POST "$B/accounts/$A/access/identity_providers" -d "$BODY" | jq -r '.result.id'); echo "idp=$IDP"; fi
# Only this IdP may be used for the app; no instant auth bypass, no other login methods.
cf -X PUT "$B/accounts/$A/access/apps/$APP" -d "$(cf "$B/accounts/$A/access/apps/$APP" | jq --arg i "$IDP" '.result | {name,domain,type,session_duration,app_launcher_visible,http_only_cookie_attribute,same_site_cookie_attribute,enable_binding_cookie,options_preflight_bypass, allowed_idps:[$i], auto_redirect_to_identity:true}')" | jq -c '{ok:.success,idps:.result.allowed_idps,err:.errors}'
POL=$(cf "$B/accounts/$A/access/apps/$APP/policies" | jq -r '.result[] | select(.name=="Upcheck Identity users") | .id' | head -1)
PB=$(jq -n --arg i "$IDP" '{name:"Upcheck Identity users",decision:"allow",precedence:1,session_duration:"8h",include:[{login_method:{id:$i}}]}')
if [ -n "$POL" ]; then cf -X PUT "$B/accounts/$A/access/apps/$APP/policies/$POL" -d "$PB" | jq -c '{ok:.success,err:.errors}'
else cf -X POST "$B/accounts/$A/access/apps/$APP/policies" -d "$PB" | jq -c '{ok:.success,id:.result.id,err:.errors}'; fi
