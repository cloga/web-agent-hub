#!/usr/bin/env bash
set -euo pipefail

# Foolproof idempotent Ubuntu systemd --user installer for stackchan-gateway (e.g. dell-7400)
# Auto-detects HUB_URL & HUB_HOST_TOKEN, auto-generates strong random tokens, and runs under supervisor.mjs.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [[ -z "${NODE_BIN}" ]]; then
  echo "ERROR: node executable not found in PATH. Install Node.js >= 22 first." >&2
  exit 1
fi

CLI_HUB_URL=""
CLI_HOST_TOKEN=""
CLI_LAN_IP=""
CLI_DEVICE_ID=""
CLI_DISPLAY_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-url) CLI_HUB_URL="${2:-}"; shift 2 ;;
    --host-token) CLI_HOST_TOKEN="${2:-}"; shift 2 ;;
    --lan-ip) CLI_LAN_IP="${2:-}"; shift 2 ;;
    --device-id) CLI_DEVICE_ID="${2:-}"; shift 2 ;;
    --display-name) CLI_DISPLAY_NAME="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--hub-url URL] [--host-token TOKEN] [--lan-ip IP] [--device-id ID] [--display-name NAME]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

CONFIG_DIR="${HOME}/.web-agent-hub"
ENV_FILE="${CONFIG_DIR}/stackchan-gateway.env"
CAMERA_ENV="${CONFIG_DIR}/camera-device.env"
ROVER_ENV="${CONFIG_DIR}/rover-device.env"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_FILE="${UNIT_DIR}/stackchan-gateway.service"

mkdir -p "${CONFIG_DIR}" "${UNIT_DIR}"

read_env_key() {
  local file="$1" key="$2"
  [[ -f "${file}" ]] || return 0
  awk -F= -v k="${key}" '$1 == k {
    sub(/^[^=]*=/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); gsub(/^["'\'']|["'\'']$/, "")
    value = $0
  } END { print value }' "${file}"
}

detect_from_copilot_units() {
  local key="$1" unit envf val=""
  for unit in "${UNIT_DIR}"/*copilot*.service; do
    [[ -f "${unit}" ]] || continue
    val="$(sed -n "s/^[[:space:]]*Environment=.*[\"']\\{0,1\\}${key}=\\([^\"'[:space:]]*\\).*/\\1/p" "${unit}" | head -n 1 || true)"
    if [[ -n "${val}" ]]; then echo "${val}"; return 0; fi
    envf="$(sed -n 's/^[[:space:]]*EnvironmentFile=-\{0,1\}\(.*\)$/\1/p' "${unit}" | head -n 1 || true)"
    envf="${envf/#\~/${HOME}}"
    if [[ -n "${envf}" && -f "${envf}" ]]; then
      val="$(read_env_key "${envf}" "${key}")"
      if [[ -n "${val}" ]]; then echo "${val}"; return 0; fi
    fi
  done
}

detect_from_hub_configs() {
  local key="$1" f val=""
  for f in "${ENV_FILE}" "${CONFIG_DIR}"/*.env "${CONFIG_DIR}"/config.env; do
    [[ -f "${f}" ]] || continue
    if [[ "${f}" == "${ROVER_ENV}" ]]; then continue; fi
    if [[ "${f}" == "${CAMERA_ENV}" && "${key}" != HUB_URL ]]; then continue; fi
    val="$(read_env_key "${f}" "${key}")"
    if [[ -n "${val}" ]]; then echo "${val}"; return 0; fi
  done
  detect_from_copilot_units "${key}"
}

gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    "${NODE_BIN}" -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
  fi
}

detect_lan_ip() {
  local ip
  for ip in $(hostname -I 2>/dev/null || true); do
    case "${ip}" in
      192.168.*|10.*|172.1[6-9].*|172.2[0-9].*|172.3[0-1].*) echo "${ip}"; return 0 ;;
    esac
  done
  echo "127.0.0.1"
}

STACKCHAN_PORT="$(read_env_key "${ENV_FILE}" STACKCHAN_PORT)"
STACKCHAN_PORT="${STACKCHAN_PORT:-18790}"
TZ="${TZ:-$(read_env_key "${ENV_FILE}" TZ)}"
TZ="${TZ:-Asia/Shanghai}"
STACKCHAN_TIMEZONE="${STACKCHAN_TIMEZONE:-$(read_env_key "${ENV_FILE}" STACKCHAN_TIMEZONE)}"
STACKCHAN_TIMEZONE="${STACKCHAN_TIMEZONE:-Asia/Shanghai}"

HUB_URL="${CLI_HUB_URL:-$(detect_from_hub_configs HUB_URL)}"
HUB_HOST_TOKEN="${CLI_HOST_TOKEN:-$(detect_from_hub_configs HUB_HOST_TOKEN)}"
if [[ -z "${HUB_HOST_TOKEN}" ]]; then
  HUB_HOST_TOKEN="$(detect_from_hub_configs HOST_TOKEN)"
fi

STACKCHAN_DEVICE_TOKEN="$(read_env_key "${ENV_FILE}" STACKCHAN_DEVICE_TOKEN)"
STACKCHAN_CONTROL_TOKEN="$(read_env_key "${ENV_FILE}" STACKCHAN_CONTROL_TOKEN)"
[[ -n "${STACKCHAN_DEVICE_TOKEN}" ]] || STACKCHAN_DEVICE_TOKEN="$(gen_token)"
[[ -n "${STACKCHAN_CONTROL_TOKEN}" ]] || STACKCHAN_CONTROL_TOKEN="$(gen_token)"

LAN_IP="${CLI_LAN_IP:-$(detect_lan_ip)}"
STACKCHAN_LAN_URL="$(read_env_key "${ENV_FILE}" STACKCHAN_LAN_URL)"
if [[ -n "${CLI_LAN_IP}" || -z "${STACKCHAN_LAN_URL}" ]]; then
  STACKCHAN_LAN_URL="http://${LAN_IP}:${STACKCHAN_PORT}"
fi

STACKCHAN_HOST="$(read_env_key "${ENV_FILE}" STACKCHAN_HOST)"
STACKCHAN_HOST="${STACKCHAN_HOST:-0.0.0.0}"

STACKCHAN_DEVICE_ID="${CLI_DEVICE_ID:-$(read_env_key "${ENV_FILE}" STACKCHAN_DEVICE_ID)}"
STACKCHAN_DEVICE_ID="${STACKCHAN_DEVICE_ID:-stackchan-$(hostname -s 2>/dev/null || echo host)}"
STACKCHAN_DISPLAY_NAME="${CLI_DISPLAY_NAME:-$(read_env_key "${ENV_FILE}" STACKCHAN_DISPLAY_NAME)}"
STACKCHAN_DISPLAY_NAME="${STACKCHAN_DISPLAY_NAME:-${STACKCHAN_DEVICE_ID}}"

STACKCHAN_DEFAULT_SESSION_ID="$(read_env_key "${ENV_FILE}" STACKCHAN_DEFAULT_SESSION_ID)"
STACKCHAN_SESSION_ALIASES="$(read_env_key "${ENV_FILE}" STACKCHAN_SESSION_ALIASES)"
STACKCHAN_SESSION_ALIASES="${STACKCHAN_SESSION_ALIASES:-{}}"
STACKCHAN_SESSION_STATE_FILE="$(read_env_key "${ENV_FILE}" STACKCHAN_SESSION_STATE_FILE)"
STACKCHAN_SPEECH_PROVIDER="$(read_env_key "${ENV_FILE}" STACKCHAN_SPEECH_PROVIDER)"
STACKCHAN_SPEECH_PROVIDER="${STACKCHAN_SPEECH_PROVIDER:-hub}"
STACKCHAN_HUB_SPEECH_PROVIDER="$(read_env_key "${ENV_FILE}" STACKCHAN_HUB_SPEECH_PROVIDER)"
STACKCHAN_HUB_SPEECH_PROVIDER="${STACKCHAN_HUB_SPEECH_PROVIDER:-auto}"
AZURE_SPEECH_VOICE="$(read_env_key "${ENV_FILE}" AZURE_SPEECH_VOICE)"
AZURE_SPEECH_VOICE="${AZURE_SPEECH_VOICE:-zh-CN-XiaoxiaoNeural}"
AZURE_SPEECH_LANGUAGE="$(read_env_key "${ENV_FILE}" AZURE_SPEECH_LANGUAGE)"
AZURE_SPEECH_LANGUAGE="${AZURE_SPEECH_LANGUAGE:-zh-CN}"
HUB_AUTH_HEADER="$(read_env_key "${ENV_FILE}" HUB_AUTH_HEADER)"

STACKCHAN_CAMERA_SOURCES_JSON="$(read_env_key "${ENV_FILE}" STACKCHAN_CAMERA_SOURCES_JSON)"
CAMERA_STREAM_TOKEN="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_TOKEN)"

register_local_camera() {
  local token camera_hub_token device host port
  [[ -z "${STACKCHAN_CAMERA_SOURCES_JSON}" && -f "${CAMERA_ENV}" ]] || return 0
  token="$(read_env_key "${CAMERA_ENV}" CAMERA_STREAM_TOKEN)"
  camera_hub_token="$(read_env_key "${CAMERA_ENV}" HUB_HOST_TOKEN)"
  [[ "${token}" =~ ^[^[:space:]]+$ && "${token}" != "${camera_hub_token}" &&
     "${token}" != "${HUB_HOST_TOKEN}" && ( -z "${CAMERA_STREAM_TOKEN}" || "${CAMERA_STREAM_TOKEN}" == "${token}" ) ]] || return 0
  device="$(read_env_key "${CAMERA_ENV}" CAMERA_DEVICE_ID)"
  if [[ -n "${device}" && ( "${device}" == "${token}" || "${device}" == "${camera_hub_token}" || "${device}" == "${HUB_HOST_TOKEN}" ) ]]; then return 0; fi
  host="$(read_env_key "${CAMERA_ENV}" CAMERA_STREAM_HOST)"
  port="$(read_env_key "${CAMERA_ENV}" CAMERA_STREAM_PORT)"
  STACKCHAN_CAMERA_SOURCES_JSON="$(cd "${GATEWAY_DIR}" && "${NODE_BIN}" --input-type=module - "${device}" "${host:-127.0.0.1}" "${port:-18792}" <<'NODE'
import { isIPv4 } from 'node:net';
import { hostname } from 'node:os';
import { isPrivateOrLoopbackAddress } from './src/httpSecurity.mjs';

const [id, address, port] = process.argv.slice(2);
const deviceId = id || `camera-${hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'host'}`;
const host = address === 'localhost' ? '127.0.0.1' : address;
const streamPort = Number(port);
if (/^[\w.:-]{1,80}$/.test(deviceId) && isIPv4(host) && isPrivateOrLoopbackAddress(host)
    && (!host.startsWith('127.') || host === '127.0.0.1')
    && /^\d+$/.test(port) && streamPort >= 1 && streamPort <= 65535) {
  process.stdout.write(JSON.stringify([{ kind: 'camera', deviceId, host, streamPort, tokenEnv: 'CAMERA_STREAM_TOKEN' }]));
}
NODE
)"
  if [[ -n "${STACKCHAN_CAMERA_SOURCES_JSON}" ]]; then CAMERA_STREAM_TOKEN="${token}"; fi
}
register_local_camera

STACKCHAN_ROVER_CONTROL_URL="$(read_env_key "${ENV_FILE}" STACKCHAN_ROVER_CONTROL_URL)"
ROVER_LOCAL_CONTROL_TOKEN="$(read_env_key "${ENV_FILE}" ROVER_LOCAL_CONTROL_TOKEN)"
register_local_rover() {
  local host port token rover_hub
  if [[ "${STACKCHAN_ROVER_CONTROL_URL}" == off ]] || { [[ -z "${STACKCHAN_ROVER_CONTROL_URL}" && -f "${ENV_FILE}" ]] &&
    grep -q '^STACKCHAN_ROVER_CONTROL_URL=' "${ENV_FILE}"; }; then
    STACKCHAN_ROVER_CONTROL_URL=off
    ROVER_LOCAL_CONTROL_TOKEN=""
    return
  fi
  rover_hub="$(read_env_key "${ROVER_ENV}" HUB_HOST_TOKEN)"
  if [[ -f "${ROVER_ENV}" ]]; then
    host="$(read_env_key "${ROVER_ENV}" ROVER_LOCAL_CONTROL_HOST)"
    port="$(read_env_key "${ROVER_ENV}" ROVER_LOCAL_CONTROL_PORT)"
    token="$(read_env_key "${ROVER_ENV}" ROVER_LOCAL_CONTROL_TOKEN)"
    STACKCHAN_ROVER_CONTROL_URL="http://${host:-127.0.0.1}:${port:-18794}"
    ROVER_LOCAL_CONTROL_TOKEN="${token}"
  fi
  if [[ "${STACKCHAN_ROVER_CONTROL_URL}" =~ ^http://(localhost|127\.0\.0\.1):([1-9][0-9]{0,4})/?$ ]]; then
    port="${BASH_REMATCH[2]}"
    if [[ "${port}" -le 65535 && "${port}" != 18792 && "${port}" != 18793 &&
      "${ROVER_LOCAL_CONTROL_TOKEN}" =~ ^[A-Za-z0-9._~+/=-]+$ &&
      "${ROVER_LOCAL_CONTROL_TOKEN}" != "${HUB_HOST_TOKEN}" && "${ROVER_LOCAL_CONTROL_TOKEN}" != "${rover_hub}" ]]; then
      STACKCHAN_ROVER_CONTROL_URL="http://127.0.0.1:${port}"
      return
    fi
  fi
  STACKCHAN_ROVER_CONTROL_URL=""
  ROVER_LOCAL_CONTROL_TOKEN=""
}
register_local_rover

umask 077
if [[ -f "${ENV_FILE}" ]]; then chmod 600 "${ENV_FILE}"; fi
cat > "${ENV_FILE}" <<EOF
# StackChan Gateway environment configuration (managed by install-ubuntu-systemd.sh)
STACKCHAN_HOST=${STACKCHAN_HOST}
STACKCHAN_PORT=${STACKCHAN_PORT}
TZ=${TZ}
STACKCHAN_TIMEZONE=${STACKCHAN_TIMEZONE}
STACKCHAN_LAN_URL=${STACKCHAN_LAN_URL}
STACKCHAN_DEVICE_ID=${STACKCHAN_DEVICE_ID}
STACKCHAN_DISPLAY_NAME=${STACKCHAN_DISPLAY_NAME}

# Shared secrets (auto-generated when missing; never printed to stdout)
STACKCHAN_DEVICE_TOKEN=${STACKCHAN_DEVICE_TOKEN}
STACKCHAN_CONTROL_TOKEN=${STACKCHAN_CONTROL_TOKEN}

# Local camera registration (use [] to disable automatic registration)
STACKCHAN_CAMERA_SOURCES_JSON=${STACKCHAN_CAMERA_SOURCES_JSON}
CAMERA_STREAM_TOKEN=${CAMERA_STREAM_TOKEN}

# Set STACKCHAN_ROVER_CONTROL_URL=off to disable automatic local registration.
${STACKCHAN_ROVER_CONTROL_URL:+STACKCHAN_ROVER_CONTROL_URL=${STACKCHAN_ROVER_CONTROL_URL}}
ROVER_LOCAL_CONTROL_TOKEN=${ROVER_LOCAL_CONTROL_TOKEN}

# Dynamic Web Agent Hub session routing
STACKCHAN_DEFAULT_SESSION_ID=${STACKCHAN_DEFAULT_SESSION_ID}
STACKCHAN_SESSION_ALIASES=${STACKCHAN_SESSION_ALIASES}
STACKCHAN_SESSION_STATE_FILE=${STACKCHAN_SESSION_STATE_FILE}

# Speech provider: hub (zero-secret edge via Hub broker) | azure | mock
STACKCHAN_SPEECH_PROVIDER=${STACKCHAN_SPEECH_PROVIDER}
STACKCHAN_HUB_SPEECH_PROVIDER=${STACKCHAN_HUB_SPEECH_PROVIDER}
AZURE_SPEECH_VOICE=${AZURE_SPEECH_VOICE}
AZURE_SPEECH_LANGUAGE=${AZURE_SPEECH_LANGUAGE}

# Web Agent Hub API & Device Control Plane sync
HUB_URL=${HUB_URL}
HUB_AUTH_HEADER=${HUB_AUTH_HEADER}
HUB_HOST_TOKEN=${HUB_HOST_TOKEN}
EOF
chmod 600 "${ENV_FILE}"

cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=Web Agent Hub StackChan Gateway (Auto-Updating Supervisor)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${GATEWAY_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${GATEWAY_DIR}/src/supervisor.mjs
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF

echo "Configured ${ENV_FILE} (chmod 600)"
echo "  STACKCHAN_DEVICE_TOKEN: [configured]"
echo "  STACKCHAN_CONTROL_TOKEN: [configured]"
echo "  HUB_URL: ${HUB_URL:-[not set]}"
echo "  HUB_HOST_TOKEN: $([[ -n "${HUB_HOST_TOKEN}" ]] && echo '[configured]' || echo '[not set]')"
echo "Wrote systemd user unit: ${UNIT_FILE}"

systemctl --user daemon-reload
if [[ -n "${HUB_URL}" && -n "${HUB_HOST_TOKEN}" ]]; then
  systemctl --user enable --now stackchan-gateway.service
  systemctl --user is-active stackchan-gateway.service
else
  echo "Service installed but not auto-started yet. Re-run with --hub-url and --host-token (or set HUB_URL and HUB_HOST_TOKEN in ${ENV_FILE}), then run:"
  echo "  systemctl --user enable --now stackchan-gateway.service"
fi

echo ""
echo "Ready LAN endpoints:"
echo "  Companion Stage: ${STACKCHAN_LAN_URL}/stage"
echo "  Xiaozhi OTA:     ${STACKCHAN_LAN_URL}/xiaozhi/ota/"
echo ""
echo "Tip: For 24/7 operation after logout on Ubuntu, run:"
echo "  sudo loginctl enable-linger \"${USER}\""
echo "View logs with:"
echo "  journalctl --user -u stackchan-gateway.service -f"
