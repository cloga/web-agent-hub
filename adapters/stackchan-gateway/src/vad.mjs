import { transcodeOpusPacketsToPcm16 } from './audioCodec.mjs';

/**
 * Compute root-mean-square amplitude (0..32768) of signed 16-bit little-endian PCM audio.
 */
export function computePcm16Rms(pcmBuffer) {
  const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || []);
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = buf.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export const DEFAULT_SPEECH_RMS_THRESHOLD = 180;
export const DEFAULT_PRE_ROLL_FRAMES = 10;

/**
 * Server-side VAD / end-of-speech detector for xiaozhi-esp32 `mode: "auto"` continuous Opus streams.
 */
export function createAutoListenVad({
  device,
  onSpeechEnd,
  onNoSpeech = null,
  onWindowMetrics = null,
  audioCodec = null,
  speechDetector = null,
  preprocessPcm16 = null,
  speechRmsThreshold = DEFAULT_SPEECH_RMS_THRESHOLD,
  preRollFrames = DEFAULT_PRE_ROLL_FRAMES,
  keepListeningOnNoSpeech = false,
  dtxMaxBytes = 8,
  fallbackSpeechBytes = 24,
  windowFrames = 5,
  silenceDurationMs = 550,
  minSpeechFrames = 2,
  inactivityTimeoutMs = 850,
  noSpeechTimeoutMs = 8000,
  maxUtteranceMs = 15_000,
  logger = console,
} = {}) {
  const safeWindowFrames = Math.max(1, Math.floor(Number(windowFrames) || 5));
  const safeMinSpeechFrames = Math.max(1, Math.floor(Number(minSpeechFrames) || 2));
  const safeSilenceMs = Math.max(120, Math.floor(Number(silenceDurationMs) || 550));
  const safeInactivityMs = Math.max(200, Math.floor(Number(inactivityTimeoutMs) || 850));
  const safeNoSpeechMs = Math.max(500, Math.floor(Number(noSpeechTimeoutMs) || 8000));
  const safeMaxUtteranceMs = Math.max(1000, Math.floor(Number(maxUtteranceMs) || 15_000));
  const safeRmsThreshold = Math.max(1, Number(speechRmsThreshold) || DEFAULT_SPEECH_RMS_THRESHOLD);
  const parsedPreRoll = Number(preRollFrames);
  const safePreRollFrames = Number.isFinite(parsedPreRoll) && parsedPreRoll >= 0
    ? Math.floor(parsedPreRoll)
    : DEFAULT_PRE_ROLL_FRAMES;
  const keepAliveOnNoSpeech = Boolean(keepListeningOnNoSpeech || typeof onNoSpeech === 'function');
  const safeDtxMaxBytes = Math.max(0, Math.floor(Number(dtxMaxBytes) || 8));
  const safeFallbackSpeechBytes = Math.max(1, Math.floor(Number(fallbackSpeechBytes) || 24));

  let active = false;
  let ended = false;
  let speechDetected = false;
  let speechFrames = 0;
  let silenceMs = 0;
  let checkedIndex = 0;
  let evaluating = false;
  let pendingEval = false;
  let inactivityTimer = null;
  let noSpeechTimer = null;
  let maxUtteranceTimer = null;

  function clearTimers() {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    if (noSpeechTimer) {
      clearTimeout(noSpeechTimer);
      noSpeechTimer = null;
    }
    if (maxUtteranceTimer) {
      clearTimeout(maxUtteranceTimer);
      maxUtteranceTimer = null;
    }
  }

  function stop() {
    active = false;
    pendingEval = false;
    clearTimers();
    try {
      if (typeof speechDetector?.release === 'function') speechDetector.release();
      else speechDetector?.reset?.();
    } catch { /* ignore */ }
  }

  function triggerEnd(reason) {
    if (!active || ended) return;
    ended = true;
    stop();
    if (typeof onSpeechEnd === 'function') {
      onSpeechEnd(reason);
    }
  }

  function trimPreRoll() {
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : null;
    if (!chunks || evaluating || chunks.length <= safePreRollFrames) {
      return { trimmedFrames: 0, remainingFrames: chunks ? chunks.length : 0 };
    }
    const maxDrop = Math.min(checkedIndex, chunks.length - safePreRollFrames);
    if (maxDrop <= 0) {
      return { trimmedFrames: 0, remainingFrames: chunks.length };
    }
    const removed = chunks.splice(0, maxDrop);
    checkedIndex = Math.max(0, checkedIndex - removed.length);
    if (typeof device.audioBytes === 'number') {
      const removedBytes = removed.reduce((sum, chunk) => sum + (chunk?.length || 0), 0);
      device.audioBytes = Math.max(0, device.audioBytes - removedBytes);
    }
    return { trimmedFrames: removed.length, remainingFrames: chunks.length };
  }

  function scheduleNoSpeechTimer() {
    if (noSpeechTimer) clearTimeout(noSpeechTimer);
    noSpeechTimer = setTimeout(() => {
      if (!active || ended || speechDetected) return;
      handleNoSpeech();
    }, safeNoSpeechMs);
    noSpeechTimer.unref?.();
  }

  function scheduleMaxUtteranceTimer() {
    if (maxUtteranceTimer) clearTimeout(maxUtteranceTimer);
    maxUtteranceTimer = setTimeout(() => {
      if (active && !ended) {
        triggerEnd('max_duration');
      }
    }, safeMaxUtteranceMs);
    maxUtteranceTimer.unref?.();
  }

  function handleNoSpeech() {
    if (!active || ended || speechDetected) return;
    if (keepAliveOnNoSpeech) {
      const { trimmedFrames, remainingFrames } = trimPreRoll();
      if (typeof onNoSpeech === 'function') {
        onNoSpeech({ reason: 'no_speech', trimmedFrames, remainingFrames });
      }
      if (active && !ended && !speechDetected) {
        scheduleNoSpeechTimer();
      }
      return;
    }
    triggerEnd('no_speech');
  }

  function resetInactivityTimer() {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      if (!active || ended) return;
      const chunkCount = Array.isArray(device?.audioChunks) ? device.audioChunks.length : 0;
      if (speechDetected || (checkedIndex === 0 && chunkCount >= safeMinSpeechFrames)) {
        triggerEnd('inactivity');
      } else {
        handleNoSpeech();
      }
    }, safeInactivityMs);
    inactivityTimer.unref?.();
  }

  function classifyPcm16(rawPcm, fallbackMethod) {
    const sampleRate = device?.audioSampleRate || 16000;
    const pcm = typeof preprocessPcm16 === 'function'
      ? (preprocessPcm16(rawPcm, { sampleRate }) || rawPcm)
      : rawPcm;
    const rms = computePcm16Rms(pcm);
    if (speechDetector && typeof speechDetector.acceptPcm16 === 'function') {
      try {
        const res = speechDetector.acceptPcm16(pcm);
        if (res && typeof res.isSpeech === 'boolean') {
          return { isSpeech: res.isSpeech, rms, method: speechDetector.backend || 'silero-onnx' };
        }
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] neural VAD failed, falling back to RMS: ${err?.message || err}`);
      }
    }
    return { isSpeech: rms >= safeRmsThreshold, rms, method: fallbackMethod };
  }

  async function classifyWindow(windowChunks) {
    if (device?.audioFormat === 'opus') {
      const allDtx = windowChunks.every((pkt) => pkt.length <= safeDtxMaxBytes);
      if (allDtx) {
        return { isSpeech: false, rms: 0, method: 'dtx' };
      }
      const decode = audioCodec?.decodeOpusToPcm16 || transcodeOpusPacketsToPcm16;
      try {
        const pcm = await decode(windowChunks, {
          sampleRate: device.audioSampleRate || 16000,
          channels: device.audioChannels || 1,
          frameDurationMs: device.audioFrameDurationMs || 60,
        });
        return classifyPcm16(pcm, 'rms');
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] VAD Opus decode failed, using packet-size fallback: ${err?.message || err}`);
        const totalBytes = windowChunks.reduce((sum, pkt) => sum + pkt.length, 0);
        const avgBytes = totalBytes / windowChunks.length;
        return { isSpeech: avgBytes >= safeFallbackSpeechBytes, rms: null, method: 'size_fallback' };
      }
    }

    const pcm = Buffer.concat(windowChunks);
    return classifyPcm16(pcm, 'pcm_rms');
  }

  async function evaluateWindow() {
    if (!active || ended || evaluating) {
      if (active && !ended) pendingEval = true;
      return;
    }
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
    const available = chunks.length - checkedIndex;
    if (available < safeWindowFrames) return;

    evaluating = true;
    pendingEval = false;
    const windowChunks = chunks.slice(checkedIndex, chunks.length);
    checkedIndex = chunks.length;

    try {
      const { isSpeech, rms, method } = await classifyWindow(windowChunks);
      if (!active || ended) return;

      if (typeof onWindowMetrics === 'function') {
        onWindowMetrics({ rms, isSpeech, method, threshold: safeRmsThreshold });
      }

      const frameMs = Math.max(10, Number(device?.audioFrameDurationMs) || 60);
      const windowMs = windowChunks.length * frameMs;

      if (isSpeech) {
        speechFrames += windowChunks.length;
        if (!speechDetected && speechFrames >= safeMinSpeechFrames) {
          speechDetected = true;
          if (noSpeechTimer) {
            clearTimeout(noSpeechTimer);
            noSpeechTimer = null;
          }
          scheduleMaxUtteranceTimer();
        }
        silenceMs = 0;
      } else if (speechDetected) {
        silenceMs += windowMs;
        if (silenceMs >= safeSilenceMs) {
          triggerEnd('silence');
          return;
        }
      } else {
        speechFrames = 0;
      }
    } finally {
      evaluating = false;
      if (active && !ended && !speechDetected && keepAliveOnNoSpeech) {
        trimPreRoll();
      }
      if (active && !ended && pendingEval) {
        pendingEval = false;
        const nextChunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
        if (nextChunks.length - checkedIndex >= safeWindowFrames) {
          void evaluateWindow();
        }
      }
    }
  }

  function start() {
    active = false;
    pendingEval = false;
    clearTimers();
    try { speechDetector?.reset?.(); } catch { /* ignore */ }
    active = true;
    ended = false;
    speechDetected = false;
    speechFrames = 0;
    silenceMs = 0;
    checkedIndex = 0;
    evaluating = false;
    pendingEval = false;

    scheduleNoSpeechTimer();
  }

  function onFrame() {
    if (!active || ended) return;
    resetInactivityTimer();
    const chunks = Array.isArray(device?.audioChunks) ? device.audioChunks : [];
    if (chunks.length - checkedIndex >= safeWindowFrames) {
      void evaluateWindow();
    }
  }

  return {
    start,
    stop,
    onFrame,
    isActive: () => active,
    hasSpeech: () => speechDetected,
  };
}
