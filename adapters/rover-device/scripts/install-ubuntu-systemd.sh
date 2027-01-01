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
ROVER_DEVICE_ID=rover-dell-7400
ROVER_DISPLAY_NAME=微雪越野小车
ROVER_BASE_URL=http://192.168.31.38
ROVER_POLL_INTERVAL_MS=3000
NO_PROXY=127.0.0.1,localhost,192.168.31.38
EOF
  chmod 600 "${ENV_FILE}"
  echo "[rover-device] Created template ${ENV_FILE} (chmod 600). Fill HUB_URL & HUB_HOST_TOKEN before starting."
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
