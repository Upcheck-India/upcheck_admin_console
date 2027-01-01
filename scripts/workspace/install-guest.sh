#!/usr/bin/env bash
# One-time guest setup (run as root on the workspace VM by the operator, e.g. az vm run-command).
# Installs: Guacamole 1.6.0 (official images, host network, loopback only), cloudflared,
# the guest agent and launch service as systemd units. Secrets are written separately by
# the operator into /etc/upcheck-workspace/*.env (root 600) and are never in this script.
set -euo pipefail
GUAC_VER=1.6.0
install -d -m 700 /etc/upcheck-workspace /opt/upcheck-workspace
ufw default deny incoming; ufw default allow outgoing; ufw --force enable   # no inbound at all

# Guacamole: guacd + web app with JSON auth only (no database, no local users).
docker pull guacamole/guacd:$GUAC_VER; docker pull guacamole/guacamole:$GUAC_VER
docker image inspect --format '{{index .RepoDigests 0}}' guacamole/guacd:$GUAC_VER guacamole/guacamole:$GUAC_VER > /opt/upcheck-workspace/guac-digests.txt
cat > /etc/systemd/system/ws-guacd.service <<UNIT
[Unit]
After=docker.service
Requires=docker.service
[Service]
ExecStartPre=-/usr/bin/docker rm -f ws-guacd
ExecStart=/usr/bin/docker run --rm --name ws-guacd --network host guacamole/guacd:$GUAC_VER /opt/guacamole/sbin/guacd -b 127.0.0.1 -L info -f
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/ws-guacamole.service <<UNIT
[Unit]
After=ws-guacd.service
Requires=docker.service
[Service]
EnvironmentFile=/etc/upcheck-workspace/guac.env
ExecStartPre=-/usr/bin/docker rm -f ws-guacamole
ExecStart=/usr/bin/docker run --rm --name ws-guacamole --network host -e GUACD_HOSTNAME=127.0.0.1 -e JSON_ENABLED=true -e JSON_SECRET_KEY -e WEBAPP_CONTEXT=guacamole -e CATALINA_OPTS=-Dport.http=8080 -e EXTENSION_PRIORITY=json -e SKIP_IF_UNAVAILABLE=json guacamole/guacamole:$GUAC_VER
Restart=always
[Install]
WantedBy=multi-user.target
UNIT

# cloudflared from Cloudflare's signed apt repository; runs with a tunnel token file.
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared noble main" > /etc/apt/sources.list.d/cloudflared.list
apt-get update -q && apt-get install -y -q cloudflared
cat > /etc/systemd/system/ws-tunnel.service <<'UNIT'
[Unit]
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/upcheck-workspace/tunnel.token
Restart=always
[Install]
WantedBy=multi-user.target
UNIT

# Guest agent (root-only, /opt/upcheck-workspace) and launch service (unprivileged DynamicUser,
# world-readable code dir without secrets, /opt/upcheck-workspace-launch).
install -d -m 755 /opt/upcheck-workspace-launch
install -m 644 /opt/upcheck-workspace/launch-service.mjs /opt/upcheck-workspace-launch/launch-service.mjs
cd /opt/upcheck-workspace-launch && [ -d node_modules/jose ] || { npm init -y >/dev/null; npm install --no-audit --no-fund jose@6; }
chmod -R a+rX /opt/upcheck-workspace-launch
cat > /etc/systemd/system/ws-agent.service <<'UNIT'
[Service]
ExecStart=/usr/bin/python3 /opt/upcheck-workspace/guest-agent.py
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/ws-launch.service <<'UNIT'
[Service]
EnvironmentFile=/etc/upcheck-workspace/launch.env
ExecStart=/usr/bin/node /opt/upcheck-workspace-launch/launch-service.mjs
WorkingDirectory=/opt/upcheck-workspace-launch
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
DynamicUser=yes
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable ws-guacd ws-guacamole ws-tunnel ws-agent ws-launch
echo "installed; write /etc/upcheck-workspace/{agent,launch,guac}.env and tunnel.token, then start units"
