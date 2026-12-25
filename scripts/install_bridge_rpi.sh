#!/usr/bin/env bash
set -euo pipefail

# Install Skywalker Black Knight Headless Hardware Bridge on Raspberry Pi
# Usage:
#   ROASTER_CLOUD_WS_URL="wss://roast.meetate.cc/ws/bridge" \
#   ROASTER_BRIDGE_TOKEN="<your-bridge-token>" \
#   ./scripts/install_bridge_rpi.sh

CLOUD_WS_URL="${ROASTER_CLOUD_WS_URL:-wss://roast.meetate.cc/ws/bridge}"
BRIDGE_TOKEN="${ROASTER_BRIDGE_TOKEN:-}"
SERIAL_PORT="${ROASTER_SERIAL_PORT:-/dev/ttyUSB0}"
SAFETY_SEC="${ROASTER_DISCONNECT_SAFETY_SEC:-120}"
TARGET_USER="${SUDO_USER:-$USER}"
INSTALL_DIR="/home/${TARGET_USER}/roaster-bridge"

if [[ -z "$BRIDGE_TOKEN" ]]; then
  echo "ERROR: Please set ROASTER_BRIDGE_TOKEN environment variable before running." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

echo "[1/4] Copying app/bridge -> ${INSTALL_DIR}"
mkdir -p "${INSTALL_DIR}"
cp -r "${REPO_ROOT}/app/bridge/bridge.py" "${REPO_ROOT}/app/bridge/requirements.txt" "${REPO_ROOT}/app/bridge/drivers" "${INSTALL_DIR}/"
chown -R "${TARGET_USER}:${TARGET_USER}" "${INSTALL_DIR}"

echo "[2/4] Creating lightweight Python venv (pyserial + websockets)..."
sudo -u "${TARGET_USER}" bash -lc "cd '${INSTALL_DIR}' && ([ -d .venv ] || python3 -m venv .venv) && .venv/bin/pip install -q -r requirements.txt"

echo "[3/4] Writing /etc/roaster-bridge.env & systemd service..."
sudo tee /etc/roaster-bridge.env > /dev/null <<EOF
ROASTER_CLOUD_WS_URL=${CLOUD_WS_URL}
ROASTER_BRIDGE_TOKEN=${BRIDGE_TOKEN}
ROASTER_SERIAL_PORT=${SERIAL_PORT}
ROASTER_DISCONNECT_SAFETY_SEC=${SAFETY_SEC}
EOF
sudo chown "root:${TARGET_USER}" /etc/roaster-bridge.env
sudo chmod 640 /etc/roaster-bridge.env

sudo tee /etc/systemd/system/roaster-bridge.service > /dev/null <<EOF
[Unit]
Description=Skywalker Black Knight Hardware Bridge (Cloudflare WSS)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${TARGET_USER}
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=/etc/roaster-bridge.env
ExecStart=${INSTALL_DIR}/.venv/bin/python3 ${INSTALL_DIR}/bridge.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "[4/4] Disabling legacy local port-8600 service and starting roaster-bridge.service..."
sudo systemctl stop roaster-console.service 2>/dev/null || true
sudo systemctl disable roaster-console.service 2>/dev/null || true
sudo systemctl daemon-reload
sudo systemctl enable roaster-bridge.service
sudo systemctl restart roaster-bridge.service
sleep 3
sudo systemctl status roaster-bridge.service --no-pager -l
