#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for local ONNX posture pre-screening (onnxruntime-node + MoveNet Thunder/Lightning ONNX)
# Installs into ~/.web-agent-hub/posture-models so stackchan-gateway hot-updates keep using it automatically.

MODEL_DIR="${STACKCHAN_POSTURE_MODEL_DIR:-$HOME/.web-agent-hub/posture-models}"
VARIANT="${STACKCHAN_POSTURE_VARIANT:-thunder}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --variant) [ "$#" -ge 2 ] || { echo "[posture] Missing value for --variant" >&2; exit 2; }; VARIANT="$2"; shift 2 ;;
    --variant=*) VARIANT="${1#*=}"; shift ;;
    *) echo "[posture] Unknown option: $1 (supported: --variant thunder|lightning)" >&2; exit 2 ;;
  esac
done

case "${VARIANT}" in
  thunder)
    MODEL_FILE="movenet_singlepose_thunder_4.onnx"
    DEFAULT_URL="https://huggingface.co/Xenova/movenet-singlepose-thunder/resolve/main/onnx/model.onnx"
    ;;
  lightning)
    MODEL_FILE="movenet_singlepose_lightning_4.onnx"
    DEFAULT_URL="https://huggingface.co/Xenova/movenet-singlepose-lightning/resolve/main/onnx/model.onnx"
    ;;
  *)
    echo "[posture] Unsupported variant '${VARIANT}'. Expected 'thunder' or 'lightning'." >&2
    exit 2
    ;;
esac

MODEL_URL="${STACKCHAN_POSTURE_MODEL_URL:-${DEFAULT_URL}}"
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
  echo "[posture] Downloading MoveNet SinglePose (${VARIANT}) ONNX model (${MODEL_FILE})..."
  TMP_PATH="${MODEL_PATH}.tmp"
  trap 'rm -f "${TMP_PATH}"' EXIT
  curl -fL --retry 3 --connect-timeout 20 --max-time 300 -o "${TMP_PATH}" "${MODEL_URL}"
  mv "${TMP_PATH}" "${MODEL_PATH}"
  trap - EXIT
else
  echo "[posture] ONNX model already present at ${MODEL_PATH}."
fi

ls -lh "${MODEL_PATH}"
echo "[posture] Ready (${VARIANT}). Restart stackchan-gateway to activate local ONNX posture pre-screening."
