#!/usr/bin/env bash
# Run ONCE by a subscription Owner (or User Access Administrator + Application Administrator).
# Review before running. Creates:
#   role "Upcheck Workspace Power"    : read, instanceView, start, deallocate   (definable in the workspace RG only)
#   role "Upcheck Workspace Watchdog" : read, instanceView, deallocate (no start)
#   app/SP ws-erp-controller  -> Power role, assigned on the ONE workspace VM; secret written to runtime-erp.env (600)
#   user-assigned identity ws-watchdog-mi (in the workspace RG) -> Watchdog role on the ONE VM,
#     attached to upcheck-ops-vm (no secret anywhere; the watchdog uses IMDS).
# Nothing is printed except ids. Nothing is created outside these scopes.
set -euo pipefail
SUB=01822c9a-42ba-454e-96e0-dc38445cd4f2
RG=upcheck-dev-workspace
VM_ID=/subscriptions/$SUB/resourceGroups/$RG/providers/Microsoft.Compute/virtualMachines/upcheck-dev-workspace-01
OPS_RG=upcheck-azure-growth-2027; OPS_VM=upcheck-ops-vm
OUT=~/.config/upcheck-workspace; install -d -m 700 "$OUT"
az account set --subscription "$SUB"
RG_SCOPE=/subscriptions/$SUB/resourceGroups/$RG

role() { # name, actions-json
  local def; def=$(jq -n --arg n "$1" --argjson a "$2" --arg s "$RG_SCOPE" '{Name:$n,IsCustom:true,Description:("Upcheck Cloud Workspace: "+$n),Actions:$a,NotActions:[],AssignableScopes:[$s]}')
  az role definition list --name "$1" --scope "$RG_SCOPE" --query "[0].id" -o tsv | grep -q . \
    && az role definition update --role-definition "$def" -o none || az role definition create --role-definition "$def" -o none
}
role "Upcheck Workspace Power" '["Microsoft.Compute/virtualMachines/read","Microsoft.Compute/virtualMachines/instanceView/read","Microsoft.Compute/virtualMachines/start/action","Microsoft.Compute/virtualMachines/deallocate/action"]'
role "Upcheck Workspace Watchdog" '["Microsoft.Compute/virtualMachines/read","Microsoft.Compute/virtualMachines/instanceView/read","Microsoft.Compute/virtualMachines/deallocate/action"]'
sleep 30   # role definition replication

# 1) ERP controller (Vercel cannot use a managed identity): app + SP + 180-day secret.
APP=$(az ad app list --display-name ws-erp-controller --query "[0].appId" -o tsv)
[ -n "$APP" ] || APP=$(az ad app create --display-name ws-erp-controller --sign-in-audience AzureADMyOrg --query appId -o tsv)
az ad sp show --id "$APP" -o none 2>/dev/null || az ad sp create --id "$APP" -o none
SP_OID=$(az ad sp show --id "$APP" --query id -o tsv)
SECRET=$(az ad app credential reset --id "$APP" --display-name "vercel-runtime" --end-date "$(date -u -d '+180 days' +%F)" --query password -o tsv)
sleep 20
az role assignment create --assignee-object-id "$SP_OID" --assignee-principal-type ServicePrincipal --role "Upcheck Workspace Power" --scope "$VM_ID" -o none
( umask 077; printf 'AZURE_TENANT_ID=%s\nAZURE_CLIENT_ID=%s\nAZURE_CLIENT_SECRET=%s\nAZURE_VM_ID=%s\n' "$(az account show --query tenantId -o tsv)" "$APP" "$SECRET" "$VM_ID" > "$OUT/runtime-erp.env" )
unset SECRET
echo "ws-erp-controller appId=$APP -> $OUT/runtime-erp.env"

# 2) Watchdog: user-assigned managed identity attached to the ops VM.
MI_ID=$(az identity create -g "$RG" -n ws-watchdog-mi -l centralindia --query id -o tsv)
MI_PID=$(az identity show --ids "$MI_ID" --query principalId -o tsv); MI_CID=$(az identity show --ids "$MI_ID" --query clientId -o tsv)
sleep 20
az role assignment create --assignee-object-id "$MI_PID" --assignee-principal-type ServicePrincipal --role "Upcheck Workspace Watchdog" --scope "$VM_ID" -o none
az vm identity assign -g "$OPS_RG" -n "$OPS_VM" --identities "$MI_ID" -o none   # adds; does not remove existing identities
( umask 077; printf 'AZURE_USE_MSI=1\nAZURE_MSI_CLIENT_ID=%s\nAZURE_VM_ID=%s\n' "$MI_CID" "$VM_ID" > "$OUT/runtime-watchdog.env" )
echo "ws-watchdog-mi clientId=$MI_CID attached to $OPS_VM -> $OUT/runtime-watchdog.env"

az role assignment list --scope "$VM_ID" --query "[].{role:roleDefinitionName,principal:principalName}" -o table
