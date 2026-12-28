#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for local neural speaker verification (sherpa-onnx-node + 3D-Speaker Chinese 16kHz ONNX)
# Installs into ~/.web-agent-hub/voiceprint-models so stackchan-gateway hot-updates keep using it automatically.

MODEL_DIR="${STACKCHAN_VOICEPRINT_MODEL_DIR:-$HOME/.web-agent-hub/voiceprint-models}"
MODEL_FILE="3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
MODEL_URL="${STACKCHAN_VOICEPRINT_MODEL_URL:-https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/${MODEL_FILE}}"
MODEL_PATH="${MODEL_DIR}/${MODEL_FILE}"

mkdir -p "${MODEL_DIR}"

if [ ! -f "${MODEL_DIR}/package.json" ]; then
  cat > "${MODEL_DIR}/package.json" <<'JSON'
{
  "name": "stackchan-voiceprint-runtime",
  "private": true,
  "version": "1.0.0"
}
JSON
fi

if [ ! -d "${MODEL_DIR}/node_modules/sherpa-onnx-node" ]; then
  echo "[voiceprint] Installing sherpa-onnx-node into ${MODEL_DIR}..."
  npm --prefix "${MODEL_DIR}" install --no-audit --no-fund sherpa-onnx-node
else
  echo "[voiceprint] sherpa-onnx-node already installed in ${MODEL_DIR}."
fi

if [ ! -s "${MODEL_PATH}" ]; then
  echo "[voiceprint] Downloading 3D-Speaker ONNX model (${MODEL_FILE})..."
  TMP_PATH="${MODEL_PATH}.tmp"
  curl -fL --retry 3 --connect-timeout 20 --max-time 300 -o "${TMP_PATH}" "${MODEL_URL}"
  mv "${TMP_PATH}" "${MODEL_PATH}"
else
  echo "[voiceprint] ONNX model already present at ${MODEL_PATH}."
fi

ls -lh "${MODEL_PATH}"
echo "[voiceprint] Ready. Restart stackchan-gateway (or run scripts/verify-voiceprint.mjs) to verify."
