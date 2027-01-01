#!/usr/bin/env bash
# Run ONCE by a subscription Owner (Robin). Creates the two least-privilege runtime identities:
#  1) ws-erp-controller  : read, instanceView, start, deallocate on the ONE workspace VM (used by ERP/Vercel)
#  2) ws-watchdog        : read, instanceView, deallocate (no start) on the same VM (used on upcheck-ops-vm)
# Secrets are written to files under ~/.config/upcheck-workspace (600), never printed.
set -euo pipefail
: "${VM_ID:?workspace VM resource id}"
SUB=$(echo "$VM_ID" | cut -d/ -f3)
OUT=~/.config/upcheck-workspace; install -d -m 700 "$OUT"
mkrole() { # name, json-actions
  az role definition create --role-definition "{\"Name\":\"$1\",\"IsCustom\":true,\"Description\":\"Upcheck workspace $1\",\"Actions\":$2,\"AssignableScopes\":[\"$VM_ID\"]}" -o none 2>/dev/null \
    || az role definition update --role-definition "{\"Name\":\"$1\",\"IsCustom\":true,\"Description\":\"Upcheck workspace $1\",\"Actions\":$2,\"AssignableScopes\":[\"$VM_ID\"]}" -o none; }
mkrole "Upcheck Workspace Power" '["Microsoft.Compute/virtualMachines/read","Microsoft.Compute/virtualMachines/instanceView/read","Microsoft.Compute/virtualMachines/start/action","Microsoft.Compute/virtualMachines/deallocate/action"]'
mkrole "Upcheck Workspace Watchdog" '["Microsoft.Compute/virtualMachines/read","Microsoft.Compute/virtualMachines/instanceView/read","Microsoft.Compute/virtualMachines/deallocate/action"]'
sleep 30
mksp() { # spname, role, outfile
  local appId secret
  appId=$(az ad app create --display-name "$1" --query appId -o tsv)
  az ad sp create --id "$appId" -o none
  secret=$(az ad app credential reset --id "$appId" --display-name runtime --years 1 --query password -o tsv)
  sleep 20
  az role assignment create --assignee "$appId" --role "$2" --scope "$VM_ID" -o none
  umask 077; printf 'AZURE_TENANT_ID=%s\nAZURE_CLIENT_ID=%s\nAZURE_CLIENT_SECRET=%s\nAZURE_VM_ID=%s\n' \
    "$(az account show --query tenantId -o tsv)" "$appId" "$secret" "$VM_ID" > "$3"
  echo "created $1 ($appId) -> $3"
}
mksp ws-erp-controller "Upcheck Workspace Power" "$OUT/runtime-erp.env"
mksp ws-watchdog "Upcheck Workspace Watchdog" "$OUT/runtime-watchdog.env"
