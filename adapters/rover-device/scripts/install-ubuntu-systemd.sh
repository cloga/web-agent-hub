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

umask 077
created=false
if [[ ! -f "${ENV_FILE}" ]]; then
  created=true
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
fi

NODE_BIN="$(command -v node)"
chmod 600 "${ENV_FILE}"
"${NODE_BIN}" --input-type=module - "${ENV_FILE}" "${HOME}/.web-agent-hub/stackchan-gateway.env" <<'NODE'
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
const [file, gateway] = process.argv.slice(2);
let text = readFileSync(file, 'utf8');
const env = parseEnv(text);
const paired = existsSync(gateway) ? parseEnv(readFileSync(gateway, 'utf8')) : {};
function set(key, value) {
  if (env[key] === value) return;
  text = text.replace(new RegExp(`^\\s*${key}\\s*=.*$`, 'gm'), '');
  text = `${text.trimEnd()}\n${key}=${value}\n`;
}
const token = env.ROVER_LOCAL_CONTROL_TOKEN;
if (!token || /\s/u.test(token) || token === env.HUB_HOST_TOKEN || token === paired.HUB_HOST_TOKEN) {
  set('ROVER_LOCAL_CONTROL_TOKEN', randomBytes(32).toString('hex'));
} else if (!env.ROVER_LAN_URL && paired.ROVER_LOCAL_CONTROL_TOKEN === token
  && paired.STACKCHAN_ROVER_CONTROL_URL === `http://127.0.0.1:${env.ROVER_LOCAL_CONTROL_PORT}`
  && /^http:\/\/(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+:\d+\/?$/.test(paired.STACKCHAN_LAN_URL)
  && URL.canParse(paired.STACKCHAN_LAN_URL)) {
  set('ROVER_LAN_URL', new URL(paired.STACKCHAN_LAN_URL).origin);
}
set('ROVER_LOCAL_CONTROL_HOST', '127.0.0.1');
const port = env.ROVER_LOCAL_CONTROL_PORT;
if (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535 || [18792, 18793].includes(+port)) {
  set('ROVER_LOCAL_CONTROL_PORT', '18794');
}
if (!env.ROVER_LINEAR_CALIBRATION_SCALE) set('ROVER_LINEAR_CALIBRATION_SCALE', '1.0');
if (!env.ROVER_YAW_DEG_PER_RAD_SEC) set('ROVER_YAW_DEG_PER_RAD_SEC', '57.3');
writeFileSync(file, text, { mode: 0o600 });
NODE

if [[ "${created}" == true ]]; then
  echo "[rover-device] Created template ${ENV_FILE} (chmod 600). Fill HUB_URL, HUB_HOST_TOKEN and ROVER_BASE_URL; add the chassis host to NO_PROXY, then rerun."
  exit 0
fi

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
systemctl --user is-active rover-device.service
