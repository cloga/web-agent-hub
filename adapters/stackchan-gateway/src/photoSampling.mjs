export function normalizePhotoSamplingOptions({ maxFrames, sourceMode } = {}) {
  return {
    maxFrames: Math.max(1, Math.min(3, Math.floor(Number(maxFrames) || 1))),
    sourceMode: ['auto', 'single', 'stream_sample'].includes(sourceMode) ? sourceMode : 'auto',
  };
}

export async function samplePhotoFrames({
  visionBuffer, silentCamera, cameraStream, device, deviceId = '', maxFrames, sourceMode, timeoutMs, signal,
}) {
  if (signal?.aborted || sourceMode === 'single') return [];
  const state = cameraStream.getState();
  const recentStream = state.active && state.streaming && Date.now() - Date.parse(state.lastFrameAt) <= 3000;
  if (sourceMode !== 'stream_sample' && maxFrames === 1 && !(sourceMode === 'auto' && recentStream)) return [];
  const frames = visionBuffer.sampleFrames({ seconds: 3, maxFrames, deviceId: device?.id || deviceId });
  if (frames.length >= maxFrames || !device) return frames;
  const lease = silentCamera.acquire(device);
  if (!lease.ok) return frames;
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  try {
    while (frames.length < maxFrames && !signal?.aborted && Date.now() < deadline) {
      const capture = await lease.capture({ signal, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (!capture.frame) break;
      frames.push(capture.frame);
    }
    return frames;
  } finally {
    lease.release();
  }
}
