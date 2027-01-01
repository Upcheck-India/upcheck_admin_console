#!/usr/bin/env bash
# Install the watchdog on upcheck-ops-vm (run as root there, e.g. via az vm run-command).
# Expects /opt/upcheck-workspace-watchdog/watchdog.py and /etc/upcheck-workspace/watchdog.env (root 600).
# Uses only the system python3 (no packages installed on the ops VM).
set -euo pipefail
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || { echo "python3 >= 3.8 required"; exit 3; }
chmod 755 /opt/upcheck-workspace-watchdog; chmod 644 /opt/upcheck-workspace-watchdog/watchdog.py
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
ExecStart=/usr/bin/python3 /opt/upcheck-workspace-watchdog/watchdog.py
Restart=always
RestartSec=15
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/ws-watchdog
MemoryMax=64M
CPUQuota=20%
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now ws-watchdog && sleep 5 && systemctl is-active ws-watchdog
