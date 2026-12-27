/**
 * Global and per-device voice pipeline mode management.
 *
 * Per-device overrides live on the device connection object so they never mutate
 * the gateway's global `pipelineMode` and are automatically discarded on disconnect.
 */

export const PIPELINE_MODES = Object.freeze(['agent', 'echo', 'stt_only']);

export function normalizePipelineMode(mode) {
  const normalized = String(mode || '').trim().toLowerCase();
  return PIPELINE_MODES.includes(normalized) ? normalized : '';
}

export function extractRequestedPipelineMode(url, req) {
  return String(
    url?.searchParams?.get('pipelineMode')
    || url?.searchParams?.get('pipeline_mode')
    || req?.headers?.['x-pipeline-mode']
    || '',
  ).trim();
}

export function createPipelineModeController({ initialMode = 'agent', devices } = {}) {
  const normalizedInitial = normalizePipelineMode(initialMode);
  let activePipelineMode = normalizedInitial || 'agent';

  const getPipelineMode = () => activePipelineMode;

  const getDevicePipelineMode = (device) => device?.pipelineModeOverride || activePipelineMode;

  function setPipelineMode(nextMode) {
    const normalized = normalizePipelineMode(nextMode);
    if (!normalized) {
      return { ok: false, error: `mode must be one of: ${PIPELINE_MODES.join(', ')}.` };
    }
    activePipelineMode = normalized;
    return { ok: true, mode: activePipelineMode, modes: PIPELINE_MODES };
  }

  function setDevicePipelineMode(deviceId, nextMode) {
    const id = String(deviceId || '').trim();
    if (!id) return { ok: false, error: 'deviceId is required.' };
    const device = devices?.get(id);
    if (!device) return { ok: false, error: `Device not connected: ${id}` };
    const raw = nextMode === null || nextMode === undefined ? '' : String(nextMode).trim().toLowerCase();
    if (!raw || raw === 'inherit' || raw === 'default') {
      device.pipelineModeOverride = null;
      return {
        ok: true,
        deviceId: id,
        mode: null,
        effectivePipelineMode: getDevicePipelineMode(device),
        globalPipelineMode: activePipelineMode,
        modes: PIPELINE_MODES,
      };
    }
    const normalized = normalizePipelineMode(raw);
    if (!normalized) {
      return { ok: false, error: `mode must be one of: ${PIPELINE_MODES.join(', ')}.` };
    }
    device.pipelineModeOverride = normalized;
    return {
      ok: true,
      deviceId: id,
      mode: device.pipelineModeOverride,
      effectivePipelineMode: getDevicePipelineMode(device),
      globalPipelineMode: activePipelineMode,
      modes: PIPELINE_MODES,
    };
  }

  return {
    getPipelineMode,
    setPipelineMode,
    getDevicePipelineMode,
    setDevicePipelineMode,
  };
}
