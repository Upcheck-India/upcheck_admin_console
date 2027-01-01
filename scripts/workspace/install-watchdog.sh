#!/usr/bin/env bash
# Install the watchdog on upcheck-ops-vm (run as root there, e.g. via az vm run-command).
# Expects /opt/upcheck-workspace-watchdog/watchdog.mjs and /etc/upcheck-workspace/watchdog.env (root 600).
set -euo pipefail
command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "node >= 18 required"; exit 3; }
id ws-watchdog >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ws-watchdog
install -d -m 700 -o ws-watchdog /var/lib/ws-watchdog
cat > /etc/systemd/system/ws-watchdog.service <<'UNIT'
[Unit]
Description=Upcheck Cloud Workspace watchdog
After=network-online.target
Wants=network-online.target
[Service]
User=ws-watchdog
EnvironmentFile=/etc/upcheck-workspace/watchdog.env
Environment=STATE_FILE=/var/lib/ws-watchdog/state.json
ExecStart=/usr/bin/node /opt/upcheck-workspace-watchdog/watchdog.mjs
Restart=always
RestartSec=15
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/ws-watchdog
MemoryMax=128M
CPUQuota=20%
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now ws-watchdog && sleep 5 && systemctl is-active ws-watchdog
