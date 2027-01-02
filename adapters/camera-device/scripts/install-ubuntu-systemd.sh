#!/usr/bin/env bash
set -euo pipefail

# Idempotent Ubuntu systemd --user installer for camera-device (USB UVC / webcam / RTSP)
# Auto-detects HUB_URL & HUB_HOST_TOKEN from ~/.web-agent-hub/ or existing copilot-worker units.
# Never prints plaintext credentials to stdout.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ADAPTER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [[ -z "${NODE_BIN}" ]]; then
  echo "ERROR: node executable not found in PATH. Install Node.js >= 22.1 first." >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "WARNING: ffmpeg not found in PATH. Install it before capturing frames:" >&2
  echo "  sudo apt-get update && sudo apt-get install -y ffmpeg" >&2
fi

CLI_HUB_URL=""
CLI_HOST_TOKEN=""
CLI_SOURCE=""
CLI_RESOLUTION=""
CLI_DEVICE_ID=""
CLI_DISPLAY_NAME=""
CLI_SESSION_ID=""
INSTANCE=""
CLI_STREAM_PORT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance)
      [[ "${2:-}" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]] || { echo 'Invalid instance slug' >&2; exit 1; }
      INSTANCE="-$2"; shift 2 ;;
    --stream-port)
      [[ "${2:-}" =~ ^[1-9][0-9]{0,4}$ && "$2" -le 65535 ]] || { echo 'Invalid stream port' >&2; exit 1; }
      CLI_STREAM_PORT="$2"; shift 2 ;;
    --hub-url) CLI_HUB_URL="${2:-}"; shift 2 ;;
    --host-token) CLI_HOST_TOKEN="${2:-}"; shift 2 ;;
    --source) CLI_SOURCE="${2:-}"; shift 2 ;;
    --resolution) CLI_RESOLUTION="${2:-}"; shift 2 ;;
    --device-id) CLI_DEVICE_ID="${2:-}"; shift 2 ;;
    --display-name) CLI_DISPLAY_NAME="${2:-}"; shift 2 ;;
    --session-id) CLI_SESSION_ID="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--instance SLUG] [--stream-port PORT] [--hub-url URL] [--host-token TOKEN] [--source /dev/video0] [--resolution 1280x720] [--device-id ID] [--display-name NAME] [--session-id ID]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

CONFIG_DIR="${HOME}/.web-agent-hub"
NAME="camera-device${INSTANCE}"
ENV_FILE="${CONFIG_DIR}/${NAME}.env"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_FILE="${UNIT_DIR}/${NAME}.service"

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
    val="$(read_env_key "${f}" "${key}")"
    if [[ -n "${val}" ]]; then echo "${val}"; return 0; fi
  done
  detect_from_copilot_units "${key}"
}

HUB_URL="${CLI_HUB_URL:-$(detect_from_hub_configs HUB_URL)}"
HUB_HOST_TOKEN="${CLI_HOST_TOKEN:-$(detect_from_hub_configs HUB_HOST_TOKEN)}"
if [[ -z "${HUB_HOST_TOKEN}" ]]; then
  HUB_HOST_TOKEN="$(detect_from_hub_configs HOST_TOKEN)"
fi

HOST_SHORT="$(hostname -s 2>/dev/null || echo host)"
CAMERA_DEVICE_ID="${CLI_DEVICE_ID:-$(read_env_key "${ENV_FILE}" CAMERA_DEVICE_ID)}"
CAMERA_DEVICE_ID="${CAMERA_DEVICE_ID:-camera-${HOST_SHORT}${INSTANCE}}"
CAMERA_DISPLAY_NAME="${CLI_DISPLAY_NAME:-$(read_env_key "${ENV_FILE}" CAMERA_DISPLAY_NAME)}"
CAMERA_DISPLAY_NAME="${CAMERA_DISPLAY_NAME:-USB Camera}"
CAMERA_SOURCE="${CLI_SOURCE:-$(read_env_key "${ENV_FILE}" CAMERA_SOURCE)}"
CAMERA_SOURCE="${CAMERA_SOURCE:-/dev/video0}"
CAMERA_RESOLUTION="${CLI_RESOLUTION:-$(read_env_key "${ENV_FILE}" CAMERA_RESOLUTION)}"
CAMERA_RESOLUTION="${CAMERA_RESOLUTION:-1280x720}"
CAMERA_DEFAULT_SESSION_ID="${CLI_SESSION_ID:-$(read_env_key "${ENV_FILE}" CAMERA_DEFAULT_SESSION_ID)}"
CAMERA_POLL_INTERVAL_MS="$(read_env_key "${ENV_FILE}" CAMERA_POLL_INTERVAL_MS)"
CAMERA_POLL_INTERVAL_MS="${CAMERA_POLL_INTERVAL_MS:-5000}"
CAMERA_STREAM_ENABLED="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_ENABLED)"
CAMERA_STREAM_HOST="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_HOST)"
CAMERA_STREAM_PORT="${CLI_STREAM_PORT:-$(read_env_key "${ENV_FILE}" CAMERA_STREAM_PORT)}"
CAMERA_STREAM_FPS="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_FPS)"
CAMERA_STREAM_RESOLUTION="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_RESOLUTION)"
CAMERA_STREAM_TOKEN="$(read_env_key "${ENV_FILE}" CAMERA_STREAM_TOKEN)"
CAMERA_PTZ_URL="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_URL)"
CAMERA_PTZ_PROFILE_TOKEN="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_PROFILE_TOKEN)"
CAMERA_PTZ_USERNAME="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_USERNAME)"
CAMERA_PTZ_PASSWORD="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_PASSWORD)"
CAMERA_PTZ_INVERT_PAN="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_INVERT_PAN)"
CAMERA_PTZ_INVERT_TILT="$(read_env_key "${ENV_FILE}" CAMERA_PTZ_INVERT_TILT)"
CAMERA_PUBSUB_WAKEUP="$(read_env_key "${ENV_FILE}" CAMERA_PUBSUB_WAKEUP)"
if [[ ! "${CAMERA_STREAM_TOKEN}" =~ ^[^[:space:]]+$ || "${CAMERA_STREAM_TOKEN}" == "${HUB_HOST_TOKEN}" ||
      "${CAMERA_STREAM_TOKEN}" == "$(read_env_key "${ENV_FILE}" HUB_HOST_TOKEN)" ]]; then
  CAMERA_STREAM_TOKEN="$("${NODE_BIN}" -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
fi

umask 077
if [[ -f "${ENV_FILE}" ]]; then chmod 600 "${ENV_FILE}"; fi
cat > "${ENV_FILE}" <<EOF
# Camera Device Adapter environment configuration (managed by install-ubuntu-systemd.sh)
HUB_URL=${HUB_URL}
HUB_HOST_TOKEN=${HUB_HOST_TOKEN}
CAMERA_DEVICE_ID=${CAMERA_DEVICE_ID}
CAMERA_DISPLAY_NAME=${CAMERA_DISPLAY_NAME}
CAMERA_SOURCE=${CAMERA_SOURCE}
CAMERA_RESOLUTION=${CAMERA_RESOLUTION}
CAMERA_DEFAULT_SESSION_ID=${CAMERA_DEFAULT_SESSION_ID}
CAMERA_POLL_INTERVAL_MS=${CAMERA_POLL_INTERVAL_MS}
CAMERA_STREAM_ENABLED=${CAMERA_STREAM_ENABLED:-false}
CAMERA_STREAM_HOST=${CAMERA_STREAM_HOST:-127.0.0.1}
CAMERA_STREAM_PORT=${CAMERA_STREAM_PORT:-18792}
CAMERA_STREAM_FPS=${CAMERA_STREAM_FPS:-5}
CAMERA_STREAM_RESOLUTION=${CAMERA_STREAM_RESOLUTION:-640x360}
CAMERA_STREAM_TOKEN=${CAMERA_STREAM_TOKEN}
CAMERA_PTZ_URL=${CAMERA_PTZ_URL}
CAMERA_PTZ_PROFILE_TOKEN=${CAMERA_PTZ_PROFILE_TOKEN}
CAMERA_PTZ_USERNAME=${CAMERA_PTZ_USERNAME}
CAMERA_PTZ_PASSWORD=${CAMERA_PTZ_PASSWORD}
CAMERA_PTZ_INVERT_PAN=${CAMERA_PTZ_INVERT_PAN}
CAMERA_PTZ_INVERT_TILT=${CAMERA_PTZ_INVERT_TILT}
CAMERA_PUBSUB_WAKEUP=${CAMERA_PUBSUB_WAKEUP:-true}
EOF
chmod 600 "${ENV_FILE}"

cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=Web Agent Hub Camera Device Adapter (On-Demand Capture)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${ADAPTER_DIR}
EnvironmentFile=${ENV_FILE}
Environment=PATH=%h/.local/bin:%h/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${NODE_BIN} ${ADAPTER_DIR}/src/index.mjs
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF

echo "Configured ${ENV_FILE} (chmod 600)"
echo "  CAMERA_DEVICE_ID:    ${CAMERA_DEVICE_ID}"
echo "  CAMERA_DISPLAY_NAME: ${CAMERA_DISPLAY_NAME}"
echo "  CAMERA_SOURCE:       [configured]"
echo "  CAMERA_RESOLUTION:   ${CAMERA_RESOLUTION}"
echo "  HUB_URL:             ${HUB_URL:-[not set]}"
echo "  HUB_HOST_TOKEN:      $([[ -n "${HUB_HOST_TOKEN}" ]] && echo '[configured]' || echo '[not set]')"
echo "Wrote systemd user unit: ${UNIT_FILE}"

systemctl --user daemon-reload
if [[ -n "${HUB_URL}" && -n "${HUB_HOST_TOKEN}" ]]; then
  systemctl --user enable --now "${NAME}.service"
  systemctl --user is-active "${NAME}.service"
else
  echo "Service installed but not started yet. Re-run with --hub-url and --host-token, then run:"
  echo "  systemctl --user enable --now ${NAME}.service"
fi

echo ""
echo "Tips:"
echo "  Ensure your user can access /dev/video*: sudo usermod -aG video \"${USER}\""
echo "  Enable 24/7 user service after logout:   sudo loginctl enable-linger \"${USER}\""
echo "  View logs:                               journalctl --user -u ${NAME}.service -f"
