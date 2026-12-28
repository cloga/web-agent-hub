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
export const DEFAULT_SILENCE_DURATION_MS = 900;
export const DEFAULT_COMPLETE_SILENCE_MS = 650;
export const DEFAULT_INCOMPLETE_SILENCE_MS = 1500;
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 1200;

const INCOMPLETE_PUNCT_RE = /(?:[,，、：:…—-]|\.{2,})$/;
const INCOMPLETE_STUTTER_RE = /([我你他她它这那的就但想说看是在])\1$/;
const INCOMPLETE_WORD_RE = /(?:但是|不过|而且|所以|因为|如果|虽然|然而|然后|就是|那个|这个|我觉得|我想|我的意思是|比如说|或者|还有|以及|关于|对于|其实|好像|可能|应该|需要|想要|打算|准备|正在|刚想|是不是|能不能|要不要|怎么|什么|为什么|但|的|得|地|叫|想|说|看|是|在|和|跟|与|把|被|给|让|向|往|从|到)$/;
const COMPLETE_PUNCT_RE = /[？?！!。]$/;
const COMPLETE_PARTICLE_RE = /(?:吗|呢|吧|呀|啊|嘛|哦|啦|咯|了|谢谢|好的|可以|行|没事|算了|拜拜|再见)$/;

/**
 * Compute dynamic VAD silence threshold from the live streaming ASR partial transcript.
 * Incomplete/dangling clauses get extended patience so mid-sentence thinking pauses are not cut off;
 * clearly finished sentences/questions cut faster to keep turn latency low.
 */
export function computeSemanticSilenceMs(
  partialText,
  {
    baseSilenceMs = DEFAULT_SILENCE_DURATION_MS,
    completeSilenceMs = DEFAULT_COMPLETE_SILENCE_MS,
    incompleteSilenceMs = DEFAULT_INCOMPLETE_SILENCE_MS,
  } = {},
) {
  const safeBase = Math.max(120, Math.floor(Number(baseSilenceMs) || DEFAULT_SILENCE_DURATION_MS));
  const text = String(partialText || '').trim();
  if (!text) return safeBase;

  const safeIncomplete = Math.max(safeBase, Math.floor(Number(incompleteSilenceMs) || DEFAULT_INCOMPLETE_SILENCE_MS));
  if (INCOMPLETE_PUNCT_RE.test(text) || INCOMPLETE_STUTTER_RE.test(text) || INCOMPLETE_WORD_RE.test(text)) {
    return safeIncomplete;
  }

  const safeComplete = Math.max(120, Math.min(safeBase, Math.floor(Number(completeSilenceMs) || DEFAULT_COMPLETE_SILENCE_MS)));
  if (COMPLETE_PUNCT_RE.test(text) || (text.length >= 2 && COMPLETE_PARTICLE_RE.test(text))) {
    return safeComplete;
  }

  return safeBase;
}

/**
 * Server-side VAD / end-of-speech detector for xiaozhi-esp32 `mode: "auto"` continuous Opus streams.
 */
export function createAutoListenVad({
  device,
  onSpeechEnd,
  onNoSpeech = null,
  onWindowMetrics = null,
  getPartialTranscript = null,
  audioCodec = null,
  speechDetector = null,
  preprocessPcm16 = null,
  speechRmsThreshold = DEFAULT_SPEECH_RMS_THRESHOLD,
  preRollFrames = DEFAULT_PRE_ROLL_FRAMES,
  keepListeningOnNoSpeech = false,
  dtxMaxBytes = 8,
  fallbackSpeechBytes = 24,
  windowFrames = 5,
  silenceDurationMs = DEFAULT_SILENCE_DURATION_MS,
  completeSilenceMs = DEFAULT_COMPLETE_SILENCE_MS,
  incompleteSilenceMs = DEFAULT_INCOMPLETE_SILENCE_MS,
  minSpeechFrames = 2,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
  noSpeechTimeoutMs = 8000,
  maxUtteranceMs = 15_000,
  logger = console,
} = {}) {
  const safeWindowFrames = Math.max(1, Math.floor(Number(windowFrames) || 5));
  const safeMinSpeechFrames = Math.max(1, Math.floor(Number(minSpeechFrames) || 2));
  const safeSilenceMs = Math.max(120, Math.floor(Number(silenceDurationMs) || DEFAULT_SILENCE_DURATION_MS));
  const safeCompleteSilenceMs = Math.max(120, Math.floor(Number(completeSilenceMs) || DEFAULT_COMPLETE_SILENCE_MS));
  const safeIncompleteSilenceMs = Math.max(safeSilenceMs, Math.floor(Number(incompleteSilenceMs) || DEFAULT_INCOMPLETE_SILENCE_MS));
  const safeInactivityMs = Math.max(200, Math.floor(Number(inactivityTimeoutMs) || DEFAULT_INACTIVITY_TIMEOUT_MS));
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

  function resolveSilenceThresholdMs() {
    if (typeof getPartialTranscript !== 'function') return safeSilenceMs;
    try {
      const partial = getPartialTranscript();
      return computeSemanticSilenceMs(partial, {
        baseSilenceMs: safeSilenceMs,
        completeSilenceMs: safeCompleteSilenceMs,
        incompleteSilenceMs: safeIncompleteSilenceMs,
      });
    } catch {
      return safeSilenceMs;
    }
  }

  function resetInactivityTimer() {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    const waitMs = speechDetected
      ? Math.max(safeInactivityMs, resolveSilenceThresholdMs())
      : safeInactivityMs;
    inactivityTimer = setTimeout(() => {
      if (!active || ended) return;
      const chunkCount = Array.isArray(device?.audioChunks) ? device.audioChunks.length : 0;
      if (speechDetected || (checkedIndex === 0 && chunkCount >= safeMinSpeechFrames)) {
        triggerEnd('inactivity');
      } else {
        handleNoSpeech();
      }
    }, waitMs);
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
        if (silenceMs >= resolveSilenceThresholdMs()) {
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
