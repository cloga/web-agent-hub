#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ADAPTER_SRC="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${HOME}/.web-agent-hub/rover-device"
ENV_FILE="${HOME}/.web-agent-hub/rover-device.env"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/rover-device.service"

mkdir -p "${INSTALL_DIR}" "${SERVICE_DIR}"
cp -r "${ADAPTER_SRC}/package.json" "${ADAPTER_SRC}/src" "${INSTALL_DIR}/"

if [[ ! -f "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<'EOF'
HUB_URL=https://hub.example.com
HUB_HOST_TOKEN=replace-with-host-token
ROVER_DEVICE_ID=rover-01
ROVER_DISPLAY_NAME=微雪越野小车
ROVER_BASE_URL=
ROVER_POLL_INTERVAL_MS=1000
ROVER_PUBSUB_WAKEUP=true
ROVER_DRIVE_PROTOCOL=t1
ROVER_INVERT_TURN=0
NO_PROXY=127.0.0.1,localhost
EOF
  chmod 600 "${ENV_FILE}"
  echo "[rover-device] Created template ${ENV_FILE} (chmod 600). Fill HUB_URL, HUB_HOST_TOKEN and ROVER_BASE_URL; add the chassis host to NO_PROXY, then rerun."
  exit 0
fi

NODE_BIN="$(command -v node)"
cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=Web Agent Hub Waveshare WAVE ROVER Device Adapter
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/src/index.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now rover-device.service
systemctl --user status rover-device.service --no-pager || true
