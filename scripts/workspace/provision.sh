#!/usr/bin/env bash
# Provision the Upcheck Cloud Workspace (run by an operator with `az` logged in).
# Creates ONLY: resource group, VNet/subnet, NSG (no inbound), Standard static IPv4,
# NIC, one Standard_D4as_v5 VM with a 512 GiB Standard SSD (E20) OS disk. Then deallocates.
# Does not touch any other resource group. Prints the VM resource id.
set -euo pipefail
RG=${RG:-upcheck-dev-workspace}; LOC=${LOC:-centralindia}; VM=${VM:-upcheck-dev-workspace-01}
SIZE=Standard_D4as_v5; IMAGE=Canonical:ubuntu-24_04-lts:server:latest
: "${CLOUD_INIT:?path to rendered cloud-init file}"

# Zone-only restrictions are fine: the VM is regional (no zone pinned). A Location restriction stops us.
R=$(az vm list-skus -l "$LOC" --size "$SIZE" --query "[0].restrictions[?type=='Location'] | length(@)" -o tsv)
[ "${R:-1}" = "0" ] || { echo "SKU $SIZE restricted in $LOC; stopping (no fallback)"; exit 3; }

az group create -n "$RG" -l "$LOC" --tags purpose=dev-workspace owner=robin -o none
az network nsg create -g "$RG" -n "$VM-nsg" -o none   # default rules only: no inbound from Internet
az network vnet create -g "$RG" -n "$VM-vnet" --address-prefix 10.90.0.0/24 --subnet-name ws --subnet-prefix 10.90.0.0/26 --network-security-group "$VM-nsg" -o none
az network public-ip create -g "$RG" -n "$VM-ip" --sku Standard --allocation-method Static -o none
az network nic create -g "$RG" -n "$VM-nic" --vnet-name "$VM-vnet" --subnet ws --public-ip-address "$VM-ip" --network-security-group "$VM-nsg" -o none
az vm create -g "$RG" -n "$VM" --size "$SIZE" --image "$IMAGE" --nics "$VM-nic" \
  --os-disk-size-gb 512 --storage-sku StandardSSD_LRS --os-disk-name "$VM-os" \
  --admin-username wsadmin --ssh-key-values "$SSH_PUB" --authentication-type ssh \
  --custom-data "$CLOUD_INIT" --security-type TrustedLaunch --enable-secure-boot true --enable-vtpm true -o none
az vm deallocate -g "$RG" -n "$VM" -o none
az vm get-instance-view -g "$RG" -n "$VM" --query "instanceView.statuses[?starts_with(code,'PowerState')].code" -o tsv
az vm show -g "$RG" -n "$VM" --query id -o tsv
