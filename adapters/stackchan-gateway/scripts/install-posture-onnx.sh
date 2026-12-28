#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for local ONNX posture pre-screening (onnxruntime-node + MoveNet Lightning ONNX)
# Installs into ~/.web-agent-hub/posture-models so stackchan-gateway hot-updates keep using it automatically.

MODEL_DIR="${STACKCHAN_POSTURE_MODEL_DIR:-$HOME/.web-agent-hub/posture-models}"
MODEL_FILE="movenet_singlepose_lightning_4.onnx"
MODEL_URL="${STACKCHAN_POSTURE_MODEL_URL:-https://huggingface.co/Xenova/movenet-singlepose-lightning/resolve/main/onnx/model.onnx}"
MODEL_PATH="${MODEL_DIR}/${MODEL_FILE}"

mkdir -p "${MODEL_DIR}"

if [ ! -f "${MODEL_DIR}/package.json" ]; then
  cat > "${MODEL_DIR}/package.json" <<'JSON'
{
  "name": "stackchan-posture-runtime",
  "private": true,
  "version": "1.0.0"
}
JSON
fi

if [ ! -d "${MODEL_DIR}/node_modules/onnxruntime-node" ]; then
  echo "[posture] Installing onnxruntime-node into ${MODEL_DIR}..."
  npm --prefix "${MODEL_DIR}" install --no-audit --no-fund onnxruntime-node
else
  echo "[posture] onnxruntime-node already installed in ${MODEL_DIR}."
fi

if [ ! -s "${MODEL_PATH}" ]; then
  echo "[posture] Downloading MoveNet SinglePose Lightning ONNX model (${MODEL_FILE})..."
  TMP_PATH="${MODEL_PATH}.tmp"
  trap 'rm -f "${TMP_PATH}"' EXIT
  curl -fL --retry 3 --connect-timeout 20 --max-time 300 -o "${TMP_PATH}" "${MODEL_URL}"
  mv "${TMP_PATH}" "${MODEL_PATH}"
  trap - EXIT
else
  echo "[posture] ONNX model already present at ${MODEL_PATH}."
fi

ls -lh "${MODEL_PATH}"
echo "[posture] Ready. Restart stackchan-gateway to enable local ONNX posture pre-screening."
