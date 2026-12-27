#!/usr/bin/env bash
set -euo pipefail

# Idempotent Ubuntu systemd --user installer for stackchan-gateway (e.g. dell-7400)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

if [[ -z "${NODE_BIN}" ]]; then
  echo "ERROR: node executable not found in PATH. Install Node.js >= 22 first." >&2
  exit 1
fi

CONFIG_DIR="${HOME}/.web-agent-hub"
ENV_FILE="${CONFIG_DIR}/stackchan-gateway.env"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_FILE="${UNIT_DIR}/stackchan-gateway.service"

mkdir -p "${CONFIG_DIR}" "${UNIT_DIR}"

if [[ ! -f "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<'EOF'
# StackChan Gateway environment configuration
# Bind address (use 0.0.0.0 on LAN so StackChan can connect over Wi-Fi)
STACKCHAN_HOST=0.0.0.0
STACKCHAN_PORT=18790

# Shared secrets (generate strong random tokens before exposing on LAN)
STACKCHAN_DEVICE_TOKEN=
STACKCHAN_CONTROL_TOKEN=

# Dynamic Web Agent Hub session routing
STACKCHAN_DEFAULT_SESSION_ID=
STACKCHAN_SESSION_ALIASES={}
STACKCHAN_SESSION_STATE_FILE=

# Speech provider: azure | mock
STACKCHAN_SPEECH_PROVIDER=azure
AZURE_SPEECH_KEY=
AZURE_SPEECH_REGION=
AZURE_SPEECH_VOICE=zh-CN-XiaoxiaoNeural
AZURE_SPEECH_LANGUAGE=zh-CN

# Web Agent Hub API connection
HUB_URL=
HUB_AUTH_HEADER=
HUB_HOST_TOKEN=
EOF
  chmod 600 "${ENV_FILE}"
  echo "Created environment template at ${ENV_FILE} (chmod 600). Edit it with your tokens."
else
  chmod 600 "${ENV_FILE}"
  echo "Preserving existing ${ENV_FILE} (ensured chmod 600)."
fi

cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=Web Agent Hub StackChan Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${GATEWAY_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${GATEWAY_DIR}/src/index.mjs
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF

echo "Wrote systemd user unit: ${UNIT_FILE}"

systemctl --user daemon-reload
systemctl --user enable --now stackchan-gateway.service
systemctl --user status --no-pager stackchan-gateway.service || true

echo ""
echo "Tip: For 24/7 operation after logout on Ubuntu (e.g. dell-7400), run:"
echo "  sudo loginctl enable-linger \"${USER}\""
echo "View logs with:"
echo "  journalctl --user -u stackchan-gateway.service -f"
