import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ONNX_MODEL_DIR, pcm16ToFloat32 } from './onnxVoiceprint.mjs';
import { createOnlineDenoiserPool, createStreamingDenoiseSession as createDenoiseSession, parseStreamingDenoiseEnabled } from './streamingDenoise.mjs';
import { isOverAttenuated } from './asrAudioMetrics.mjs';

export const DEFAULT_AUDIO_MODEL_DIR = path.join(os.homedir(), '.web-agent-hub', 'audio-models');
export const DEFAULT_HIGHPASS_HZ = 80;
export const DEFAULT_DENOISE_ATTENUATION_DB = 12;
export const DEFAULT_SILERO_VAD_THRESHOLD = 0.5;
export const DEFAULT_SILERO_WINDOW_SIZE = 512;

export const DEFAULT_GTCRN_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx';
export const DEFAULT_SILERO_VAD_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';

const DEFAULT_DENOISE_FILENAMES = Object.freeze([
  'dpdfnet2.onnx',
  'dpdfnet.onnx',
  'gtcrn_simple.onnx',
  'gtcrn.onnx',
]);

function defaultLoadSherpaOnnx(extraSearchDirs = []) {
  const localReq = createRequire(import.meta.url);
  try {
    return localReq('sherpa-onnx-node');
  } catch { /* try shared runtime dirs so gateway hot-updates keep native addon */ }
  const dirs = [
    ...(Array.isArray(extraSearchDirs) ? extraSearchDirs : [extraSearchDirs]),
    DEFAULT_AUDIO_MODEL_DIR,
    DEFAULT_ONNX_MODEL_DIR,
  ].filter(Boolean);
  for (const dir of [...new Set(dirs)]) {
    const sharedPkg = path.join(dir, 'package.json');
    if (!existsSync(sharedPkg)) continue;
    try {
      const sharedReq = createRequire(sharedPkg);
      return sharedReq('sherpa-onnx-node');
    } catch { /* try next dir */ }
  }
  return null;
}

function clampInt16(sample) {
  const scaled = Math.round(sample * 32768);
  if (scaled > 32767) return 32767;
  if (scaled < -32768) return -32768;
  return scaled;
}

/**
 * Convert Float32Array samples in [-1, 1] into signed 16-bit little-endian PCM Buffer.
 */
export function float32ToPcm16(samples) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
    return Buffer.alloc(0);
  }
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Number(samples[i]);
    out.writeInt16LE(Number.isFinite(v) ? clampInt16(v) : 0, i * 2);
  }
  return out;
}

function computeHighpassBiquad(sampleRate, cutoffHz) {
  const sr = Math.max(8000, Number(sampleRate) || 16000);
  const fc = Math.max(10, Math.min(sr * 0.45, Number(cutoffHz) || DEFAULT_HIGHPASS_HZ));
  const w0 = (2 * Math.PI * fc) / sr;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / Math.SQRT2; // Q = 1/sqrt(2) -> 2nd-order Butterworth
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW0) / 2) / a0,
    b1: -(1 + cosW0) / a0,
    b2: ((1 + cosW0) / 2) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Create mutable state for continuous chunk-by-chunk 2nd-order Butterworth high-pass filtering.
 */
export function createHighpassState() {
  return { z1: 0, z2: 0 };
}

/**
 * Apply a zero-dependency 2nd-order Butterworth high-pass filter to 16-bit mono LE PCM.
 * Removes DC offset, mains hum (50/60Hz), fan/AC rumble, and desk vibrations without hurting speech.
 */
export function applyHighpassPcm16(
  pcm16Buffer,
  { sampleRate = 16000, cutoffHz = DEFAULT_HIGHPASS_HZ, state = null } = {},
) {
  const buf = Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer || []);
  const fc = Number(cutoffHz);
  if (buf.length < 2 || !Number.isFinite(fc) || fc <= 0) return buf;

  const sampleCount = Math.floor(buf.length / 2);
  const { b0, b1, b2, a1, a2 } = computeHighpassBiquad(sampleRate, fc);
  let z1 = state ? Number(state.z1) || 0 : 0;
  let z2 = state ? Number(state.z2) || 0 : 0;

  const out = Buffer.allocUnsafe(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const x = buf.readInt16LE(i * 2) / 32768;
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out.writeInt16LE(clampInt16(y), i * 2);
  }
  if (state) {
    state.z1 = z1;
    state.z2 = z2;
  }
  return out;
}

export function highpassOnlyPcm16(frontend, pcm, opts) {
  return frontend?.preprocessChunkPcm16?.(pcm, opts) ?? applyHighpassPcm16(pcm, opts);
}

function resolveDefaultDenoiseModelPath(explicitPath = '') {
  const clean = String(explicitPath || '').trim();
  if (clean) return clean;
  for (const dir of [DEFAULT_AUDIO_MODEL_DIR, DEFAULT_ONNX_MODEL_DIR]) {
    for (const name of DEFAULT_DENOISE_FILENAMES) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return path.join(DEFAULT_AUDIO_MODEL_DIR, 'gtcrn_simple.onnx');
}

function inferDenoiseModelType(modelPath, requestedType = 'auto') {
  const req = String(requestedType || 'auto').trim().toLowerCase();
  if (req === 'gtcrn' || req === 'dpdfnet') return req;
  const base = path.basename(String(modelPath || '')).toLowerCase();
  if (base.includes('dpdfnet')) return 'dpdfnet';
  return 'gtcrn';
}

function initSpeechDenoiser(Denoiser, { modelPath, modelType, attenuationLimitDb, numThreads, provider, online = false }) {
  const safeThreads = Math.max(1, Math.min(8, Math.floor(Number(numThreads) || 1)));
  const safeProvider = String(provider || 'cpu');
  // Sherpa's offline DPDFNet treats zero as unlimited suppression.
  const safeAtten = Number.isFinite(Number(attenuationLimitDb)) && Number(attenuationLimitDb) > 0
    ? Math.min(20, Number(attenuationLimitDb))
    : DEFAULT_DENOISE_ATTENUATION_DB;

  const modelConfigs = modelType === 'dpdfnet'
    ? (online ? [{ dpdfnet: { model: modelPath }, numThreads: safeThreads, debug: 0, provider: safeProvider }] : [
      { dpdfnet: { model: modelPath, attenuationLimitDb: safeAtten }, numThreads: safeThreads, debug: 0, provider: safeProvider },
      { dpdfnet: { model: modelPath }, numThreads: safeThreads, debug: 0, provider: safeProvider },
    ])
    : [
      { gtcrn: { model: modelPath }, numThreads: safeThreads, debug: 0, provider: safeProvider },
      { gtcrn: modelPath, numThreads: safeThreads, debug: 0, provider: safeProvider },
    ];

  let lastErr = null;
  for (const model of modelConfigs) {
    try {
      return new Denoiser({ model });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Create a local neural speech denoiser backed by `sherpa-onnx-node` (GTCRN or DPDFNet).
 * Falls back cleanly (`available: false`) when the optional native addon or model file is absent.
 */
export function createOnnxSpeechDenoiser({
  modelPath = '',
  modelType = 'auto',
  attenuationLimitDb = DEFAULT_DENOISE_ATTENUATION_DB,
  numThreads = 1,
  provider = 'cpu',
  enabled = true,
  streamingEnabled = false,
  loader = null,
  logger = console,
} = {}) {
  const resolvedModelPath = resolveDefaultDenoiseModelPath(modelPath);
  const resolvedModelType = inferDenoiseModelType(resolvedModelPath, modelType);
  const fallback = (reason) => ({
    available: false,
    backend: 'none',
    modelType: resolvedModelType,
    modelPath: resolvedModelPath,
    reason,
    denoise: null,
  });

  if (!enabled) return fallback('disabled');
  if (!existsSync(resolvedModelPath)) return fallback('model_not_found');

  const sherpa = typeof loader === 'function'
    ? loader(path.dirname(resolvedModelPath))
    : defaultLoadSherpaOnnx([path.dirname(resolvedModelPath)]);
  const hasOffline = typeof sherpa?.OfflineSpeechDenoiser === 'function';
  const hasOnline = streamingEnabled && typeof sherpa?.OnlineSpeechDenoiser === 'function';
  if (!hasOffline && !hasOnline) {
    return fallback('package_not_installed');
  }

  const model = { modelPath: resolvedModelPath, modelType: resolvedModelType, attenuationLimitDb, numThreads, provider };
  let denoiser = null;
  if (hasOffline) {
    try {
      denoiser = initSpeechDenoiser(sherpa.OfflineSpeechDenoiser, model);
    } catch (err) {
      logger?.warn?.(`[audio-frontend] failed to initialize OfflineSpeechDenoiser (${resolvedModelType}): ${err?.message || err}`);
    }
  }
  let acquireOnline = null;
  if (hasOnline) {
    try {
      acquireOnline = createOnlineDenoiserPool(
        () => initSpeechDenoiser(sherpa.OnlineSpeechDenoiser, { ...model, online: true }), logger,
      );
    } catch (err) {
      logger?.warn?.(`[audio-frontend] failed to initialize OnlineSpeechDenoiser (${resolvedModelType}): ${err?.message || err}`);
    }
  }
  if (!denoiser && !acquireOnline) return fallback('init_failed');

  const backend = `sherpa-onnx-${resolvedModelType}`;

  function denoise(pcm16Buffer, { sampleRate = 16000 } = {}) {
    const t0 = Date.now();
    const raw = Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer || []);
    if (raw.length < 2) {
      return { ok: false, pcm: raw, backend, latencyMs: 0, sampleRate };
    }
    try {
      const { samples } = pcm16ToFloat32(raw);
      const sr = Math.max(8000, Math.floor(Number(sampleRate) || 16000));
      const res = denoiser.run({ samples, sampleRate: sr, enableExternalBuffer: true });
      const outSamples = res?.samples;
      const outSr = Number(res?.sampleRate) || sr;
      if (!outSamples || !outSamples.length) {
        return { ok: false, pcm: raw, backend, latencyMs: Date.now() - t0, sampleRate: sr, reason: 'invalid_output_length' };
      }
      if (outSr !== sr) {
        logger?.warn?.(`[audio-frontend] neural denoiser sampleRate mismatch (${outSr} != ${sr}), falling back to filtered PCM`);
        return { ok: false, pcm: raw, backend, latencyMs: Date.now() - t0, sampleRate: sr, reason: 'sample_rate_mismatch' };
      }
      return {
        ok: true,
        pcm: float32ToPcm16(outSamples),
        backend,
        latencyMs: Date.now() - t0,
        sampleRate: outSr,
      };
    } catch (err) {
      logger?.warn?.(`[audio-frontend] neural denoise error: ${err?.message || err}`);
      return { ok: false, pcm: raw, backend, latencyMs: Date.now() - t0, sampleRate };
    }
  }

  return {
    available: Boolean(denoiser),
    backend,
    modelType: resolvedModelType,
    modelPath: resolvedModelPath,
    sampleRate: denoiser?.sampleRate,
    reason: denoiser ? 'ok' : 'online_only',
    denoise: denoiser ? denoise : null,
    acquireOnline,
  };
}

function resolveDefaultSileroModelPath(explicitPath = '') {
  const clean = String(explicitPath || '').trim();
  if (clean) return clean;
  for (const dir of [DEFAULT_AUDIO_MODEL_DIR, DEFAULT_ONNX_MODEL_DIR]) {
    const candidate = path.join(dir, 'silero_vad.onnx');
    if (existsSync(candidate)) return candidate;
  }
  return path.join(DEFAULT_AUDIO_MODEL_DIR, 'silero_vad.onnx');
}

/**
 * Create a local neural Silero VAD provider backed by `sherpa-onnx-node`.
 * Falls back cleanly (`available: false`, `backend: 'rms'`) when unavailable.
 */
export function createOnnxSileroVad({
  modelPath = '',
  threshold = DEFAULT_SILERO_VAD_THRESHOLD,
  minSpeechDuration = 0.25,
  minSilenceDuration = 0.1,
  windowSize = DEFAULT_SILERO_WINDOW_SIZE,
  maxSpeechDuration = 60,
  sampleRate = 16000,
  bufferSizeInSeconds = 65,
  maxPoolSize = 4,
  numThreads = 1,
  provider = 'cpu',
  enabled = true,
  loader = null,
  logger = console,
} = {}) {
  const resolvedModelPath = resolveDefaultSileroModelPath(modelPath);
  const safeThreshold = Number.isFinite(Number(threshold))
    ? Math.max(0.05, Math.min(0.95, Number(threshold)))
    : DEFAULT_SILERO_VAD_THRESHOLD;
  const safeWindowSize = Math.max(128, Math.floor(Number(windowSize) || DEFAULT_SILERO_WINDOW_SIZE));
  const safeSampleRate = Math.max(8000, Math.floor(Number(sampleRate) || 16000));
  const safeBufferSec = Math.max(5, Math.min(180, Number(bufferSizeInSeconds) || 65));
  const safeMaxPool = Math.max(1, Math.min(16, Math.floor(Number(maxPoolSize) || 4)));

  const fallback = (reason) => ({
    available: false,
    backend: 'rms',
    modelPath: resolvedModelPath,
    threshold: safeThreshold,
    windowSize: safeWindowSize,
    reason,
    createSession: null,
  });

  if (!enabled) return fallback('disabled');
  if (!existsSync(resolvedModelPath)) return fallback('model_not_found');

  const sherpa = typeof loader === 'function'
    ? loader(path.dirname(resolvedModelPath))
    : defaultLoadSherpaOnnx([path.dirname(resolvedModelPath)]);
  if (!sherpa || typeof sherpa.Vad !== 'function') {
    return fallback('package_not_installed');
  }

  const vadConfig = {
    sileroVad: {
      model: resolvedModelPath,
      threshold: safeThreshold,
      minSpeechDuration: Math.max(0.05, Number(minSpeechDuration) || 0.25),
      minSilenceDuration: Math.max(0.05, Number(minSilenceDuration) || 0.1),
      windowSize: safeWindowSize,
      maxSpeechDuration: Math.max(2, Number(maxSpeechDuration) || 60),
    },
    sampleRate: safeSampleRate,
    debug: false,
    numThreads: Math.max(1, Math.min(4, Math.floor(Number(numThreads) || 1))),
    provider: String(provider || 'cpu'),
  };

  // Validate constructor eagerly and keep the native instance in a reusable pool.
  const idlePool = [];
  try {
    idlePool.push(new sherpa.Vad(vadConfig, safeBufferSec));
  } catch (err) {
    logger?.warn?.(`[audio-frontend] failed to initialize Silero Vad: ${err?.message || err}`);
    return fallback('init_failed');
  }

  function resetVadInstance(vad) {
    try { vad.reset?.(); } catch { /* ignore */ }
    try {
      while (typeof vad.isEmpty === 'function' && !vad.isEmpty()) {
        vad.pop?.();
      }
    } catch { /* ignore */ }
  }

  function createSession() {
    let vad = idlePool.length > 0 ? idlePool.pop() : new sherpa.Vad(vadConfig, safeBufferSec);
    resetVadInstance(vad);
    let released = false;
    let remainder = new Float32Array(0);

    function reset() {
      remainder = new Float32Array(0);
      if (vad) resetVadInstance(vad);
    }

    function release() {
      if (released) return;
      released = true;
      remainder = new Float32Array(0);
      if (vad) {
        resetVadInstance(vad);
        if (idlePool.length < safeMaxPool) idlePool.push(vad);
        vad = null;
      }
    }

    function acceptPcm16(pcm16Buffer) {
      if (released || !vad) {
        return {
          isSpeech: false,
          anySpeech: false,
          speechSubFrames: 0,
          trailingSilenceFrames: 0,
          trailingSilenceMs: null,
          detected: false,
          hasSegment: false,
          framesFed: 0,
          rms: 0,
        };
      }
      const { samples, rms } = pcm16ToFloat32(pcm16Buffer);
      if (samples.length === 0) {
        return {
          isSpeech: false,
          anySpeech: false,
          speechSubFrames: 0,
          trailingSilenceFrames: 0,
          trailingSilenceMs: null,
          detected: false,
          hasSegment: false,
          framesFed: 0,
          rms: 0,
        };
      }

      let combined;
      if (remainder.length > 0) {
        combined = new Float32Array(remainder.length + samples.length);
        combined.set(remainder, 0);
        combined.set(samples, remainder.length);
      } else {
        combined = samples;
      }

      let offset = 0;
      let framesFed = 0;
      let endDetected = false;
      let anySpeech = false;
      let speechSubFrames = 0;
      let trailingSilenceFrames = 0;
      let hasSegment = false;

      while (offset + safeWindowSize <= combined.length) {
        const frame = combined.subarray(offset, offset + safeWindowSize);
        vad.acceptWaveform(frame);
        framesFed += 1;
        const detected = typeof vad.isDetected === 'function' ? Boolean(vad.isDetected()) : false;
        endDetected = detected;
        if (detected) {
          anySpeech = true;
          speechSubFrames += 1;
          trailingSilenceFrames = 0;
        } else {
          trailingSilenceFrames += 1;
        }
        while (typeof vad.isEmpty === 'function' && !vad.isEmpty()) {
          if (typeof vad.front === 'function') vad.front();
          vad.pop?.();
          hasSegment = true;
        }
        offset += safeWindowSize;
      }

      remainder = offset < combined.length
        ? combined.slice(offset)
        : new Float32Array(0);

      const subFrameMs = (safeWindowSize / safeSampleRate) * 1000;
      const trailingSilenceMs = framesFed > 0 ? Math.round(trailingSilenceFrames * subFrameMs) : null;

      // Keep isSpeech reflecting end-of-window detection (so trailing drained segments do not
      // look like active speech), while exposing sub-frame anySpeech + trailingSilenceMs so
      // callers avoid over-counting silence on windows where speech stopped near the end.
      return {
        isSpeech: endDetected,
        anySpeech,
        speechSubFrames,
        trailingSilenceFrames,
        trailingSilenceMs,
        detected: endDetected,
        hasSegment,
        framesFed,
        rms,
      };
    }

    return {
      backend: 'silero-onnx',
      windowSize: safeWindowSize,
      acceptPcm16,
      reset,
      release,
    };
  }

  return {
    available: true,
    backend: 'silero-onnx',
    modelPath: resolvedModelPath,
    threshold: safeThreshold,
    windowSize: safeWindowSize,
    reason: 'ok',
    createSession,
  };
}

/**
 * Unified local audio frontend combining zero-dependency high-pass filtering,
 * optional sherpa-onnx neural speech denoising (GTCRN/DPDFNet), and optional Silero VAD.
 */
export function createAudioFrontend({
  highpassHz = DEFAULT_HIGHPASS_HZ,
  denoiseEnabled = true,
  streamingDenoiseEnabled = true,
  denoiseModelPath = '',
  denoiseModelType = 'auto',
  denoiseAttenuationDb = DEFAULT_DENOISE_ATTENUATION_DB,
  sileroVadEnabled = true,
  sileroVadModelPath = '',
  sileroVadThreshold = DEFAULT_SILERO_VAD_THRESHOLD,
  sileroVadWindowSize = DEFAULT_SILERO_WINDOW_SIZE,
  numThreads = 1,
  provider = 'cpu',
  loader = null,
  denoiseNow,
  logger = console,
} = {}) {
  const parsedHp = Number(highpassHz);
  const effectiveHighpassHz = Number.isFinite(parsedHp) && parsedHp > 0 ? Math.min(400, parsedHp) : 0;
  const streamingEnabled = parseStreamingDenoiseEnabled(streamingDenoiseEnabled, logger);
  const fallbackBackend = effectiveHighpassHz ? 'highpass' : 'passthrough';

  const denoiser = createOnnxSpeechDenoiser({
    modelPath: denoiseModelPath,
    modelType: denoiseModelType,
    attenuationLimitDb: denoiseAttenuationDb,
    numThreads,
    provider,
    enabled: Boolean(denoiseEnabled),
    streamingEnabled,
    loader,
    logger,
  });

  const sileroVad = createOnnxSileroVad({
    modelPath: sileroVadModelPath,
    threshold: sileroVadThreshold,
    windowSize: sileroVadWindowSize,
    numThreads,
    provider,
    enabled: Boolean(sileroVadEnabled),
    loader,
    logger,
  });

  function preprocessChunkPcm16(pcm16Buffer, { sampleRate = 16000, state = null } = {}) {
    if (!effectiveHighpassHz) return Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer || []);
    return applyHighpassPcm16(pcm16Buffer, { sampleRate, cutoffHz: effectiveHighpassHz, state });
  }

  function createStreamingDenoiseSession() {
    const state = createHighpassState();
    return createDenoiseSession({
      enabled: streamingEnabled, denoiser, fallbackBackend, now: denoiseNow, logger,
      filter: (pcm, sampleRate) => preprocessChunkPcm16(pcm, { sampleRate, state }),
      toPcm16: float32ToPcm16,
    });
  }

  function processUtterancePcm16(pcm16Buffer, { sampleRate = 16000 } = {}) {
    const t0 = Date.now();
    const raw = Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer || []);
    if (raw.length < 2) {
      return {
        pcm: raw,
        backend: denoiser.available ? denoiser.backend : (effectiveHighpassHz ? 'highpass' : 'passthrough'),
        highpassApplied: false,
        denoised: false,
        latencyMs: 0,
      };
    }

    const filtered = effectiveHighpassHz
      ? applyHighpassPcm16(raw, { sampleRate, cutoffHz: effectiveHighpassHz })
      : raw;

    let denoiseDegraded = '';
    if (denoiser.available && typeof denoiser.denoise === 'function') {
      const res = denoiser.denoise(filtered, { sampleRate });
      if (res?.ok && res.pcm?.length > 0) {
        if (isOverAttenuated(filtered, res.pcm)) denoiseDegraded = 'over_attenuated';
        else return {
          pcm: res.pcm,
          backend: denoiser.backend,
          highpassApplied: effectiveHighpassHz > 0,
          denoised: true,
          latencyMs: Date.now() - t0,
        };
      }
    }

    return {
      pcm: filtered,
      backend: effectiveHighpassHz > 0 ? 'highpass' : 'passthrough',
      highpassApplied: effectiveHighpassHz > 0,
      denoised: false,
      denoiseDegraded,
      latencyMs: Date.now() - t0,
    };
  }

  function createVadSession() {
    if (!sileroVad.available || typeof sileroVad.createSession !== 'function') return null;
    try {
      return sileroVad.createSession();
    } catch (err) {
      logger?.warn?.(`[audio-frontend] failed to create Silero VAD session: ${err?.message || err}`);
      return null;
    }
  }

  function getStatus() {
    return {
      highpassHz: effectiveHighpassHz,
      denoiseAvailable: denoiser.available,
      denoiseBackend: denoiser.available ? denoiser.backend : (effectiveHighpassHz > 0 ? 'highpass' : 'none'),
      denoiseModelType: denoiser.modelType,
      denoiseReason: denoiser.reason,
      streamingDenoiseEnabled: streamingEnabled,
      streamingDenoiseMode: streamingEnabled && denoiser.acquireOnline ? 'online'
        : streamingEnabled && denoiser.available ? 'offline-overlap' : fallbackBackend,
      vadAvailable: sileroVad.available,
      vadBackend: sileroVad.available ? sileroVad.backend : 'rms',
      vadThreshold: sileroVad.threshold,
      vadReason: sileroVad.reason,
    };
  }

  return {
    highpassHz: effectiveHighpassHz,
    denoiser,
    sileroVad,
    preprocessChunkPcm16,
    createStreamingDenoiseSession,
    processUtterancePcm16,
    createVadSession,
    getStatus,
  };
}

export function createAudioFrontendFromOptions(options = {}, env = process.env, logger = console) {
  if (options?.audioFrontend) return options.audioFrontend;
  const cfg = options?.audioFrontendConfig && typeof options.audioFrontendConfig === 'object'
    ? options.audioFrontendConfig
    : {};
  return createAudioFrontend({
    highpassHz: cfg.highpassHz ?? env.STACKCHAN_AUDIO_HIGHPASS_HZ ?? DEFAULT_HIGHPASS_HZ,
    denoiseEnabled: cfg.denoiseEnabled ?? (env.STACKCHAN_ONNX_DENOISE !== 'false'),
    streamingDenoiseEnabled: cfg.streamingDenoiseEnabled ?? env.STACKCHAN_STREAMING_DENOISE,
    denoiseModelPath: cfg.denoiseModelPath ?? env.STACKCHAN_DENOISE_MODEL ?? '',
    denoiseModelType: cfg.denoiseModelType ?? env.STACKCHAN_DENOISE_MODEL_TYPE ?? 'auto',
    denoiseAttenuationDb: cfg.denoiseAttenuationDb ?? env.STACKCHAN_DENOISE_ATTENUATION_DB ?? DEFAULT_DENOISE_ATTENUATION_DB,
    sileroVadEnabled: cfg.sileroVadEnabled ?? (env.STACKCHAN_SILERO_VAD !== 'false'),
    sileroVadModelPath: cfg.sileroVadModelPath ?? env.STACKCHAN_SILERO_VAD_MODEL ?? '',
    sileroVadThreshold: cfg.sileroVadThreshold ?? env.STACKCHAN_SILERO_VAD_THRESHOLD ?? DEFAULT_SILERO_VAD_THRESHOLD,
    logger,
  });
}
