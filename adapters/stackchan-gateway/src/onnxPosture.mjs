import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_POSTURE_MODEL_DIR = path.join(os.homedir(), '.web-agent-hub', 'posture-models');
export const DEFAULT_POSTURE_MODEL_FILE = 'movenet_singlepose_lightning_4.onnx';
export const DEFAULT_POSTURE_MODEL_PATH = path.join(DEFAULT_POSTURE_MODEL_DIR, DEFAULT_POSTURE_MODEL_FILE);
export const DEFAULT_POSTURE_MODEL_URL =
  process.env.STACKCHAN_POSTURE_MODEL_URL?.trim()
  || 'https://huggingface.co/Xenova/movenet-singlepose-lightning/resolve/main/onnx/model.onnx';
export const THUNDER_POSTURE_MODEL_FILE = 'movenet_singlepose_thunder_4.onnx';
export const THUNDER_POSTURE_MODEL_PATH = path.join(DEFAULT_POSTURE_MODEL_DIR, THUNDER_POSTURE_MODEL_FILE);
export const THUNDER_POSTURE_MODEL_URL =
  process.env.STACKCHAN_POSTURE_MODEL_URL?.trim()
  || 'https://huggingface.co/Xenova/movenet-singlepose-thunder/resolve/main/onnx/model.onnx';
export const MOVENET_INPUT_SIZE = 192;
export const MOVENET_THUNDER_INPUT_SIZE = 256;

const HEAD_INDICES = [0, 1, 2, 3, 4];
const SHOULDER_INDICES = [5, 6];
const CORE_INDICES = [0, 1, 2, 3, 4, 5, 6];
const WRIST_MIN_SCORE = 0.30;
const WRIST_NEAR_FACE_DIST = 0.16;
const WRIST_RAISED_MARGIN = 0.12;

export const POSTURE_STRICTNESS_THRESHOLDS = Object.freeze({
  gentle: Object.freeze({ headDropDelta: 0.18, dropShrinkRatio: 0.50, tiltDeg: 34, absoluteLowHeadY: 0.74, headTurnSuspect: 0.66 }),
  balanced: Object.freeze({ headDropDelta: 0.15, dropShrinkRatio: 0.42, tiltDeg: 28, absoluteLowHeadY: 0.68, headTurnSuspect: 0.55 }),
  strict: Object.freeze({ headDropDelta: 0.12, dropShrinkRatio: 0.34, tiltDeg: 23, absoluteLowHeadY: 0.62, headTurnSuspect: 0.45 }),
});

export function normalizeStrictness(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (val === 'gentle' || val === 'balanced' || val === 'strict') ? val : 'balanced';
}

function emptyPoseMetrics() {
  return {
    present: false, confidence: 0, visibleCoreCount: 0,
    headY: null, headX: null, shoulderY: null, shoulderWidth: null,
    headToShoulderDrop: null, headTiltDeg: 0, wristsNearFace: false, headTurnRatio: 0,
  };
}

function toPoint(rawY, rawX, rawScore) {
  const y = Number(rawY);
  const x = Number(rawX);
  const score = Number(rawScore);
  return (Number.isFinite(y) && Number.isFinite(x) && Number.isFinite(score))
    ? { y, x, score }
    : { y: 0, x: 0, score: 0 };
}

function parseKeypoints(keypoints) {
  if (!keypoints) return null;
  const out = new Array(17);
  const isFlatTyped = ArrayBuffer.isView(keypoints) && !(keypoints instanceof DataView);
  const isFlatArray = Array.isArray(keypoints) && keypoints.length >= 51 && typeof keypoints[0] === 'number';
  if (isFlatTyped || isFlatArray) {
    if (keypoints.length < 51) return null;
    for (let i = 0; i < 17; i += 1) {
      out[i] = toPoint(keypoints[i * 3], keypoints[i * 3 + 1], keypoints[i * 3 + 2]);
    }
    return out;
  }
  if (!Array.isArray(keypoints) || keypoints.length !== 17) return null;
  for (let i = 0; i < 17; i += 1) {
    const item = keypoints[i];
    if (Array.isArray(item) || (ArrayBuffer.isView(item) && !(item instanceof DataView))) {
      if (item.length < 3) return null;
      out[i] = toPoint(item[0], item[1], item[2]);
    } else if (item && typeof item === 'object') {
      out[i] = toPoint(item.y, item.x, item.score);
    } else {
      return null;
    }
  }
  return out;
}

function weightedMean(points, prop) {
  let sumW = 0;
  let sumV = 0;
  for (const pt of points) {
    sumW += pt.score;
    sumV += pt[prop] * pt.score;
  }
  return sumW > 0 ? sumV / sumW : null;
}

function computePairTiltDeg(left, right) {
  const dy = right.y - left.y;
  const dx = Math.abs(right.x - left.x) || 1e-4;
  return Math.abs((Math.atan2(dy, dx) * 180) / Math.PI);
}

export function extractPoseMetrics(keypoints, { minKeypointScore = 0.25 } = {}) {
  const kps = parseKeypoints(keypoints);
  if (!kps) return emptyPoseMetrics();

  const minScore = Number.isFinite(Number(minKeypointScore))
    ? Math.max(0, Math.min(1, Number(minKeypointScore)))
    : 0.25;

  const visibleHead = HEAD_INDICES.map((i) => kps[i]).filter((kp) => kp.score >= minScore);
  const visibleShoulders = SHOULDER_INDICES.map((i) => kps[i]).filter((kp) => kp.score >= minScore);
  const visibleCore = CORE_INDICES.map((i) => kps[i]).filter((kp) => kp.score >= minScore);
  const visibleCoreCount = visibleCore.length;

  const confidence = visibleCoreCount > 0
    ? visibleCore.reduce((acc, kp) => acc + kp.score, 0) / visibleCoreCount
    : CORE_INDICES.reduce((acc, i) => acc + kps[i].score, 0) / CORE_INDICES.length;

  const headY = weightedMean(visibleHead, 'y');
  const headX = weightedMean(visibleHead, 'x');
  const shoulderY = weightedMean(visibleShoulders, 'y');

  const bothShouldersVisible = kps[5].score >= minScore && kps[6].score >= minScore;
  const shoulderWidth = bothShouldersVisible ? Math.abs(kps[5].x - kps[6].x) : null;
  const headToShoulderDrop = headY !== null && shoulderY !== null ? shoulderY - headY : null;

  let headTiltDeg = 0;
  if (kps[1].score >= minScore && kps[2].score >= minScore) {
    headTiltDeg = computePairTiltDeg(kps[1], kps[2]);
  } else if (kps[3].score >= minScore && kps[4].score >= minScore) {
    headTiltDeg = computePairTiltDeg(kps[3], kps[4]);
  }

  let wristsNearFace = false;
  if (headX !== null && headY !== null) {
    const leftWrist = kps[9];
    const rightWrist = kps[10];
    const lwOk = leftWrist.score >= WRIST_MIN_SCORE;
    const rwOk = rightWrist.score >= WRIST_MIN_SCORE;
    const lwNear = lwOk && Math.hypot(leftWrist.x - headX, leftWrist.y - headY) <= WRIST_NEAR_FACE_DIST;
    const rwNear = rwOk && Math.hypot(rightWrist.x - headX, rightWrist.y - headY) <= WRIST_NEAR_FACE_DIST;
    const bothRaised = lwOk && rwOk
      && leftWrist.y < headY + WRIST_RAISED_MARGIN
      && rightWrist.y < headY + WRIST_RAISED_MARGIN;
    wristsNearFace = lwNear || rwNear || bothRaised;
  }

  let headTurnRatio = 0;
  if (kps[0].score >= minScore && bothShouldersVisible) {
    const midShoulderX = (kps[5].x + kps[6].x) / 2;
    headTurnRatio = Math.abs(kps[0].x - midShoulderX) / Math.max(0.08, shoulderWidth);
  }

  const present = visibleCoreCount >= 2 && confidence >= minScore;
  return {
    present, confidence, visibleCoreCount, headY, headX, shoulderY,
    shoulderWidth, headToShoulderDrop, headTiltDeg, wristsNearFace, headTurnRatio,
  };
}

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function sampleToMetrics(sample) {
  if (!sample || typeof sample !== 'object') return null;
  if (Array.isArray(sample) || ArrayBuffer.isView(sample)) return extractPoseMetrics(sample);
  if ('present' in sample && 'headY' in sample) return sample;
  if (sample.metrics && typeof sample.metrics === 'object' && 'present' in sample.metrics) return sample.metrics;
  return null;
}

export function calibratePostureBaseline(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const valid = samples.map(sampleToMetrics)
    .filter((m) => m && m.present === true && typeof m.headY === 'number' && Number.isFinite(m.headY));
  if (valid.length === 0) return null;
  return {
    headY: median(valid.map((m) => m.headY)),
    shoulderY: median(valid.map((m) => m.shoulderY)),
    headToShoulderDrop: median(valid.map((m) => m.headToShoulderDrop)),
    shoulderWidth: median(valid.map((m) => m.shoulderWidth)),
    sampleCount: valid.length,
    calibratedAt: new Date().toISOString(),
  };
}

export function analyzePoseKeypoints(keypoints, baseline = null, { strictness = 'balanced' } = {}) {
  const metrics = extractPoseMetrics(keypoints);
  const t = POSTURE_STRICTNESS_THRESHOLDS[normalizeStrictness(strictness)];
  const result = (status, reason, needsVlmVerify = false) => ({
    ok: true, status, needsVlmVerify, confidence: metrics.confidence, metrics, reason,
  });

  if (!metrics.present) return result('away', 'no_person_detected');

  const hasBaseline = Boolean(
    baseline && typeof baseline === 'object'
    && typeof baseline.headY === 'number' && Number.isFinite(baseline.headY),
  );
  if (hasBaseline) {
    const headDropped = metrics.headY !== null && (metrics.headY - baseline.headY) >= t.headDropDelta;
    const dropCompressed = typeof baseline.headToShoulderDrop === 'number'
      && Number.isFinite(baseline.headToShoulderDrop)
      && baseline.headToShoulderDrop > 0.05
      && metrics.headToShoulderDrop !== null
      && metrics.headToShoulderDrop <= baseline.headToShoulderDrop * (1 - t.dropShrinkRatio);
    const headTilted = metrics.headTiltDeg >= t.tiltDeg;
    if (headDropped || dropCompressed || headTilted) {
      const reason = headDropped ? 'head_drop_below_baseline'
        : (dropCompressed ? 'head_shoulder_compressed' : 'head_tilt_excessive');
      return result('slouching', reason);
    }
  } else {
    const headLow = metrics.headY !== null && metrics.headY >= t.absoluteLowHeadY;
    if (headLow || metrics.headTiltDeg >= t.tiltDeg) {
      return result('slouching', headLow ? 'head_low_absolute' : 'head_tilt_excessive');
    }
  }

  if (metrics.wristsNearFace || metrics.headTurnRatio >= t.headTurnSuspect) {
    return result('distracted_suspect', metrics.wristsNearFace ? 'wrists_near_face' : 'head_turned_away', true);
  }
  return result('focused', 'upright_or_writing');
}

export function inferModelInputSize(modelPath = '') {
  const base = path.basename(String(modelPath || '').trim()).toLowerCase();
  return base.includes('thunder') ? MOVENET_THUNDER_INPUT_SIZE : MOVENET_INPUT_SIZE;
}

export function resolvePostureModelPath(explicitPath = '', {
  modelDir = DEFAULT_POSTURE_MODEL_DIR,
  existsSyncImpl = existsSync,
} = {}) {
  const cleanExplicit = typeof explicitPath === 'string' ? explicitPath.trim() : '';
  if (cleanExplicit) return cleanExplicit;
  const dir = typeof modelDir === 'string' && modelDir.trim() ? modelDir.trim() : DEFAULT_POSTURE_MODEL_DIR;
  const thunderPath = path.join(dir, THUNDER_POSTURE_MODEL_FILE);
  if (existsSyncImpl(thunderPath)) return thunderPath;
  const lightningPath = path.join(dir, DEFAULT_POSTURE_MODEL_FILE);
  if (existsSyncImpl(lightningPath)) return lightningPath;
  return thunderPath;
}

export function decodeJpegToRgbWithFfmpeg(jpegBuffer, {
  inputSize = MOVENET_INPUT_SIZE,
  ffmpegPath = 'ffmpeg',
  timeoutMs = 4000,
  spawnImpl = spawn,
  signal,
} = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!jpegBuffer || (!Buffer.isBuffer(jpegBuffer) && !(jpegBuffer instanceof Uint8Array)) || jpegBuffer.length === 0) {
    return Promise.reject(new Error('Empty JPEG buffer'));
  }
  const safeSize = Number.isInteger(Number(inputSize)) && Number(inputSize) >= 64 && Number(inputSize) <= 1024
    ? Number(inputSize)
    : MOVENET_INPUT_SIZE;
  const expectedBytes = safeSize * safeSize * 3;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0',
    '-vf', `scale=${safeSize}:${safeSize}:flags=bilinear`,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];

  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(signal ? { signal } : {}) });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let settled = false;

    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out);
    };

    const safeTimeout = Math.max(100, Number(timeoutMs) || 4000);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`ffmpeg JPEG decode timed out after ${safeTimeout}ms`));
    }, safeTimeout);

    child.on('error', (err) => finish(err));
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > expectedBytes) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error(`ffmpeg RGB24 output exceeded ${expectedBytes} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const msg = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 300);
        finish(new Error(`ffmpeg exited with code ${code}${msg ? `: ${msg}` : ''}`));
        return;
      }
      const out = Buffer.concat(stdoutChunks);
      if (out.length !== expectedBytes) {
        finish(new Error(`Unexpected RGB24 output size: expected ${expectedBytes}, got ${out.length}`));
        return;
      }
      finish(null, out);
    });

    child.stdin.on('error', () => { /* EPIPE if ffmpeg exits early; handled in close */ });
    child.stdin.end(Buffer.isBuffer(jpegBuffer) ? jpegBuffer : Buffer.from(jpegBuffer));
  });
}

export function decodeJpegToRgb192WithFfmpeg(jpegBuffer, opts = {}) {
  return decodeJpegToRgbWithFfmpeg(jpegBuffer, { ...opts, inputSize: MOVENET_INPUT_SIZE });
}

function defaultLoadOnnxRuntime(extraSearchDir = DEFAULT_POSTURE_MODEL_DIR) {
  try { return createRequire(import.meta.url)('onnxruntime-node'); } catch { /* fall through */ }
  for (const dir of [...new Set([extraSearchDir, DEFAULT_POSTURE_MODEL_DIR].filter(Boolean))]) {
    const sharedPkg = path.join(dir, 'package.json');
    if (!existsSync(sharedPkg)) continue;
    try { return createRequire(sharedPkg)('onnxruntime-node'); } catch { /* try next */ }
  }
  return null;
}

function resolveInputSpec(session, fallbackSize = MOVENET_INPUT_SIZE) {
  const inputName = (Array.isArray(session?.inputNames) && session.inputNames[0]) || 'input';
  const rawMeta = session?.inputMetadata;
  const meta = Array.isArray(rawMeta)
    ? (rawMeta.find((m) => m?.name === inputName) || rawMeta[0] || null)
    : (rawMeta && typeof rawMeta === 'object' ? (rawMeta[inputName] || Object.values(rawMeta)[0] || null) : null);
  const rawType = String(meta?.type || 'int32').toLowerCase();
  const tensorType = rawType.includes('float') ? 'float32' : (rawType.includes('uint8') ? 'uint8' : 'int32');
  const dims = Array.isArray(meta?.shape) ? meta.shape : (Array.isArray(meta?.dimensions) ? meta.dimensions : null);
  const isNchw = Boolean(dims && dims.length === 4 && Number(dims[1]) === 3 && Number(dims[3]) !== 3);
  let inputSize = fallbackSize;
  if (dims && dims.length === 4) {
    const dimH = Number(isNchw ? dims[2] : dims[1]);
    const dimW = Number(isNchw ? dims[3] : dims[2]);
    if (Number.isInteger(dimH) && dimH >= 64 && dimH <= 1024 && dimH === dimW) {
      inputSize = dimH;
    }
  }
  return { inputName, tensorType, isNchw, inputSize };
}

function buildInputTensor(ort, rgbBuf, { tensorType, isNchw, inputSize = MOVENET_INPUT_SIZE }) {
  const expectedBytes = inputSize * inputSize * 3;
  const TypedArr = tensorType === 'float32' ? Float32Array : (tensorType === 'uint8' ? Uint8Array : Int32Array);
  const data = new TypedArr(expectedBytes);
  if (isNchw) {
    const hw = inputSize * inputSize;
    for (let p = 0; p < hw; p += 1) {
      data[p] = rgbBuf[p * 3];
      data[hw + p] = rgbBuf[p * 3 + 1];
      data[hw * 2 + p] = rgbBuf[p * 3 + 2];
    }
    return new ort.Tensor(tensorType, data, [1, 3, inputSize, inputSize]);
  }
  for (let i = 0; i < expectedBytes; i += 1) data[i] = rgbBuf[i];
  return new ort.Tensor(tensorType, data, [1, inputSize, inputSize, 3]);
}

export function createOnnxPostureDetector({
  modelPath = '', modelDir = DEFAULT_POSTURE_MODEL_DIR, enabled = true, numThreads = 2,
  loader = null, decodeJpeg = null, ffmpegPath = 'ffmpeg', skipFileCheck = false, logger = console,
} = {}) {
  const resolvedModelPath = resolvePostureModelPath(modelPath, { modelDir });
  let activeInputSize = inferModelInputSize(resolvedModelPath);
  const variantOf = (size) => (size >= MOVENET_THUNDER_INPUT_SIZE ? 'thunder' : 'lightning');
  const fallback = (reason) => ({
    available: false, backend: 'vlm_only', modelPath: resolvedModelPath,
    modelVariant: 'none', inputSize: null, reason, analyzeFrame: null, close: async () => {},
  });

  if (!enabled) return fallback('disabled');
  if (!skipFileCheck && !existsSync(resolvedModelPath)) return fallback('model_not_found');

  let ort = null;
  try {
    ort = typeof loader === 'function'
      ? loader(path.dirname(resolvedModelPath))
      : defaultLoadOnnxRuntime(path.dirname(resolvedModelPath));
  } catch (err) {
    logger?.warn?.(`[onnx-posture] failed to load onnxruntime-node: ${err?.message || err}`);
  }
  if (!ort?.InferenceSession || typeof ort.InferenceSession.create !== 'function' || typeof ort.Tensor !== 'function') {
    return fallback('package_not_installed');
  }

  const safeThreads = Math.max(1, Math.min(8, Math.floor(Number(numThreads) || 2)));
  let sessionPromise = null;
  let sessionInstance = null;
  let closed = false;

  async function getSession() {
    if (closed) throw new Error('ONNX posture detector is closed');
    if (sessionInstance) return sessionInstance;
    if (!sessionPromise) {
      sessionPromise = Promise.resolve()
        .then(() => ort.InferenceSession.create(resolvedModelPath, {
          executionProviders: ['cpu'], intraOpNumThreads: safeThreads,
        }))
        .then((session) => {
          if (closed) {
            Promise.resolve(session?.release?.()).catch(() => {});
            throw new Error('ONNX posture detector is closed');
          }
          sessionInstance = session;
          return session;
        })
        .catch((err) => { sessionPromise = null; throw err; });
    }
    return sessionPromise;
  }

  async function analyzeFrame(jpegBuffer, { baseline = null, strictness = 'balanced', timeoutMs = 4000, signal } = {}) {
    const t0 = Date.now();
    try {
      const session = await getSession();
      signal?.throwIfAborted();
      const spec = resolveInputSpec(session, activeInputSize);
      activeInputSize = spec.inputSize;
      const expectedBytes = spec.inputSize * spec.inputSize * 3;
      const rgbBuf = typeof decodeJpeg === 'function'
        ? await decodeJpeg(jpegBuffer, { ffmpegPath, timeoutMs, inputSize: spec.inputSize, signal })
        : await decodeJpegToRgbWithFfmpeg(jpegBuffer, { ffmpegPath, timeoutMs, inputSize: spec.inputSize, signal });
      jpegBuffer = null;
      signal?.throwIfAborted();
      if (!rgbBuf || rgbBuf.length !== expectedBytes) {
        throw new Error(`Invalid decoded RGB24 buffer length: ${rgbBuf?.length ?? 0} (expected ${expectedBytes})`);
      }
      const outputs = await session.run({ [spec.inputName]: buildInputTensor(ort, rgbBuf, spec) });
      const outName = (Array.isArray(session.outputNames) && session.outputNames[0])
        || Object.keys(outputs || {})[0];
      const outData = outName ? outputs?.[outName]?.data : null;
      if (!outData || outData.length < 51) {
        throw new Error(`Invalid MoveNet output tensor length: ${outData?.length ?? 0}`);
      }
      const keypoints = outData.subarray ? outData.subarray(0, 51) : outData.slice(0, 51);
      return {
        ...analyzePoseKeypoints(keypoints, baseline, { strictness }),
        latencyMs: Date.now() - t0,
        backend: 'onnxruntime-movenet',
        modelVariant: variantOf(spec.inputSize),
        inputSize: spec.inputSize,
      };
    } catch (err) {
      if (!signal?.aborted) logger?.warn?.(`[onnx-posture] frame analysis error: ${err?.message || err}`);
      return {
        ok: false, status: 'unknown', needsVlmVerify: true, confidence: 0,
        metrics: null, reason: 'inference_error', latencyMs: Date.now() - t0,
        backend: 'onnxruntime-movenet',
        modelVariant: variantOf(activeInputSize),
        inputSize: activeInputSize,
      };
    }
  }

  async function close() {
    closed = true;
    const pending = sessionPromise;
    const current = sessionInstance;
    sessionPromise = null;
    sessionInstance = null;
    const session = current || (pending ? await pending.catch(() => null) : null);
    if (typeof session?.release === 'function') {
      try { await session.release(); } catch { /* ignore release error on shutdown */ }
    }
  }

  return {
    available: true,
    backend: 'onnxruntime-movenet',
    modelPath: resolvedModelPath,
    get modelVariant() { return variantOf(activeInputSize); },
    get inputSize() { return activeInputSize; },
    reason: 'ok',
    analyzeFrame,
    close,
  };
}
