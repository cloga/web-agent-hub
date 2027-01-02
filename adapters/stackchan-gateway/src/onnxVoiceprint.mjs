import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ONNX_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx';
export const DEFAULT_ONNX_MODEL_DIR = path.join(os.homedir(), '.web-agent-hub', 'voiceprint-models');
export const DEFAULT_ONNX_MODEL_PATH = path.join(
  DEFAULT_ONNX_MODEL_DIR,
  '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
);
export const DEFAULT_ONNX_MIN_SCORE = 0.48;
export const DEFAULT_ONNX_MIN_RMS = 80;
const MIN_ONNX_SAMPLES = 3200; // 200ms @ 16kHz

function stripWavHeader(buf) {
  if (
    buf.length >= 44 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45
  ) {
    return buf.subarray(44);
  }
  return buf;
}

function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) return null;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) return null;
  return Array.from(vec, (v) => Number(v) / norm);
}

/**
 * Convert 16-bit signed LE PCM (or WAV) buffer into Float32Array in [-1, 1] plus RMS.
 */
export function pcm16ToFloat32(pcm16Buffer) {
  if (!pcm16Buffer || (!Buffer.isBuffer(pcm16Buffer) && !(pcm16Buffer instanceof Uint8Array))) {
    return { samples: new Float32Array(0), rms: 0, sampleCount: 0 };
  }
  const raw = stripWavHeader(Buffer.isBuffer(pcm16Buffer) ? pcm16Buffer : Buffer.from(pcm16Buffer));
  const sampleCount = Math.floor(raw.length / 2);
  if (sampleCount === 0) return { samples: new Float32Array(0), rms: 0, sampleCount: 0 };
  const samples = new Float32Array(sampleCount);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = raw.readInt16LE(i * 2);
    sumSq += s * s;
    samples[i] = s / 32768;
  }
  return { samples, rms: Math.round(Math.sqrt(sumSq / sampleCount)), sampleCount };
}

function defaultLoadSherpaOnnx(extraSearchDir = DEFAULT_ONNX_MODEL_DIR) {
  const localReq = createRequire(import.meta.url);
  try {
    return localReq('sherpa-onnx-node');
  } catch { /* try shared runtime dirs so gateway hot-updates keep native addon */ }
  const searchDirs = [...new Set([extraSearchDir, DEFAULT_ONNX_MODEL_DIR].filter(Boolean))];
  for (const dir of searchDirs) {
    const sharedPkg = path.join(dir, 'package.json');
    if (!existsSync(sharedPkg)) continue;
    try {
      const sharedReq = createRequire(sharedPkg);
      return sharedReq('sherpa-onnx-node');
    } catch { /* try next dir */ }
  }
  return null;
}

/**
 * Create a local neural speaker-embedding extractor backed by `sherpa-onnx-node`
 * (3D-Speaker ERes2Net / WeSpeaker ONNX). Falls back cleanly (`available: false`)
 * when the optional native package or model file is not installed.
 */
export function createOnnxVoiceprintExtractor({
  modelPath = DEFAULT_ONNX_MODEL_PATH,
  numThreads = 2,
  provider = 'cpu',
  enabled = true,
  loader = null,
  logger = console,
} = {}) {
  const resolvedModelPath = typeof modelPath === 'string' && modelPath.trim()
    ? modelPath.trim()
    : DEFAULT_ONNX_MODEL_PATH;
  const fallback = (reason) => ({
    available: false,
    backend: 'spectral',
    modelPath: resolvedModelPath,
    dim: 32,
    minScore: null,
    minRms: null,
    reason,
    extract: null,
  });

  if (!enabled) return fallback('disabled');
  if (!existsSync(resolvedModelPath)) return fallback('model_not_found');

  const sherpa = typeof loader === 'function'
    ? loader(path.dirname(resolvedModelPath))
    : defaultLoadSherpaOnnx(path.dirname(resolvedModelPath));
  if (!sherpa || typeof sherpa.SpeakerEmbeddingExtractor !== 'function') {
    return fallback('package_not_installed');
  }

  let extractor;
  try {
    extractor = new sherpa.SpeakerEmbeddingExtractor({
      model: resolvedModelPath,
      numThreads: Math.max(1, Math.min(8, Math.floor(Number(numThreads) || 2))),
      debug: 0,
      provider: String(provider || 'cpu'),
    });
  } catch (err) {
    logger?.warn?.(`[onnx-voiceprint] failed to initialize SpeakerEmbeddingExtractor: ${err?.message || err}`);
    return fallback('init_failed');
  }

  const dim = Number(extractor.dim) || 192;

  function extract(pcm16Buffer, { sampleRate = 16000, minRms = DEFAULT_ONNX_MIN_RMS } = {}) {
    const t0 = Date.now();
    const { samples, rms, sampleCount } = pcm16ToFloat32(pcm16Buffer);
    const rmsFloor = Number.isFinite(Number(minRms)) && Number(minRms) > 0 ? Number(minRms) : DEFAULT_ONNX_MIN_RMS;
    if (sampleCount < MIN_ONNX_SAMPLES || rms < rmsFloor) {
      return {
        ok: false,
        embedding: null,
        rms,
        voicedFrames: Math.floor(sampleCount / 400),
        dim,
        backend: 'sherpa-onnx',
        latencyMs: Date.now() - t0,
      };
    }
    try {
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples, sampleRate: Number(sampleRate) || 16000 });
      if (typeof stream.inputFinished === 'function') stream.inputFinished();
      const rawVec = extractor.compute(stream);
      if (!rawVec || !rawVec.length) {
        return { ok: false, embedding: null, rms, voicedFrames: 0, dim, backend: 'sherpa-onnx', latencyMs: Date.now() - t0 };
      }
      const embedding = l2Normalize(rawVec);
      if (!embedding) {
        return { ok: false, embedding: null, rms, voicedFrames: 0, dim, backend: 'sherpa-onnx', latencyMs: Date.now() - t0 };
      }
      return {
        ok: true,
        embedding,
        rms,
        voicedFrames: Math.floor(sampleCount / 400),
        dim: embedding.length,
        backend: 'sherpa-onnx',
        latencyMs: Date.now() - t0,
      };
    } catch (err) {
      logger?.warn?.(`[onnx-voiceprint] extraction error: ${err?.message || err}`);
      return { ok: false, embedding: null, rms, voicedFrames: 0, dim, backend: 'sherpa-onnx', latencyMs: Date.now() - t0 };
    }
  }

  return {
    available: true,
    backend: 'sherpa-onnx',
    modelPath: resolvedModelPath,
    dim,
    minScore: DEFAULT_ONNX_MIN_SCORE,
    minRms: DEFAULT_ONNX_MIN_RMS,
    reason: 'ok',
    extract,
  };
}
