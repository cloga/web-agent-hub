import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POSTURE_MODEL_DIR,
  DEFAULT_POSTURE_MODEL_FILE,
  DEFAULT_POSTURE_MODEL_PATH,
  DEFAULT_POSTURE_MODEL_URL,
  THUNDER_POSTURE_MODEL_FILE,
  THUNDER_POSTURE_MODEL_PATH,
  THUNDER_POSTURE_MODEL_URL,
  MOVENET_INPUT_SIZE,
  MOVENET_THUNDER_INPUT_SIZE,
  POSTURE_STRICTNESS_THRESHOLDS,
  normalizeStrictness,
  inferModelInputSize,
  resolvePostureModelPath,
  extractPoseMetrics,
  calibratePostureBaseline,
  analyzePoseKeypoints,
  decodeJpegToRgbWithFfmpeg,
  decodeJpegToRgb192WithFfmpeg,
  createOnnxPostureDetector,
} from '../src/onnxPosture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RGB_BYTES = MOVENET_INPUT_SIZE * MOVENET_INPUT_SIZE * 3;

function makeKeypoints(overrides = {}) {
  const kps = Array.from({ length: 17 }, () => [0, 0, 0.05]);
  const defaults = {
    0: [0.32, 0.50, 0.90], // nose
    1: [0.30, 0.47, 0.90], // left_eye
    2: [0.30, 0.53, 0.90], // right_eye
    3: [0.31, 0.44, 0.80], // left_ear
    4: [0.31, 0.56, 0.80], // right_ear
    5: [0.56, 0.38, 0.88], // left_shoulder
    6: [0.56, 0.62, 0.88], // right_shoulder
    9: [0.78, 0.36, 0.65], // left_wrist on desk
    10: [0.78, 0.64, 0.65], // right_wrist on desk
  };
  for (const [idx, val] of Object.entries({ ...defaults, ...overrides })) {
    kps[Number(idx)] = val;
  }
  return kps;
}

function toFlatFloat32(kps) {
  const arr = new Float32Array(51);
  for (let i = 0; i < 17; i += 1) {
    arr[i * 3] = kps[i][0];
    arr[i * 3 + 1] = kps[i][1];
    arr[i * 3 + 2] = kps[i][2];
  }
  return arr;
}

function makeFakeSpawn(behavior) {
  return (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.killedWith = null;
    child.kill = (sig) => { child.killedWith = sig; };
    let stdinData = null;
    child.stdin.end = (buf) => {
      stdinData = buf;
      queueMicrotask(() => behavior({ bin, args, opts, child, stdinData }));
    };
    return child;
  };
}

test('exports expected defaults and strictness thresholds', () => {
  assert.equal(DEFAULT_POSTURE_MODEL_FILE, 'movenet_singlepose_lightning_4.onnx');
  assert.equal(DEFAULT_POSTURE_MODEL_PATH, path.join(DEFAULT_POSTURE_MODEL_DIR, DEFAULT_POSTURE_MODEL_FILE));
  assert.ok(DEFAULT_POSTURE_MODEL_URL.startsWith('https://'));
  assert.equal(MOVENET_INPUT_SIZE, 192);

  assert.equal(normalizeStrictness('gentle'), 'gentle');
  assert.equal(normalizeStrictness(' STRICT '), 'strict');
  assert.equal(normalizeStrictness('Balanced'), 'balanced');
  assert.equal(normalizeStrictness('unknown'), 'balanced');
  assert.equal(normalizeStrictness(null), 'balanced');

  const { gentle, balanced, strict } = POSTURE_STRICTNESS_THRESHOLDS;
  assert.equal(balanced.headDropDelta, 0.15);
  assert.equal(balanced.dropShrinkRatio, 0.42);
  assert.equal(balanced.tiltDeg, 28);
  assert.equal(balanced.absoluteLowHeadY, 0.68);
  assert.equal(balanced.headTurnSuspect, 0.55);

  assert.ok(gentle.headDropDelta > balanced.headDropDelta && balanced.headDropDelta > strict.headDropDelta);
  assert.ok(gentle.dropShrinkRatio > balanced.dropShrinkRatio && balanced.dropShrinkRatio > strict.dropShrinkRatio);
  assert.ok(gentle.tiltDeg > balanced.tiltDeg && balanced.tiltDeg > strict.tiltDeg);
  assert.ok(gentle.absoluteLowHeadY > balanced.absoluteLowHeadY && balanced.absoluteLowHeadY > strict.absoluteLowHeadY);
  assert.ok(gentle.headTurnSuspect > balanced.headTurnSuspect && balanced.headTurnSuspect > strict.headTurnSuspect);
});

test('extractPoseMetrics produces identical metrics for tuple, object, and flat Float32Array keypoints', () => {
  const tuples = makeKeypoints();
  const objects = tuples.map(([y, x, score]) => ({ y, x, score }));
  const flat = toFlatFloat32(tuples);

  const mTuple = extractPoseMetrics(tuples);
  const mObj = extractPoseMetrics(objects);
  const mFlat = extractPoseMetrics(flat);

  assert.equal(mTuple.present, true);
  assert.equal(mTuple.visibleCoreCount, 7);
  assert.ok(Math.abs(mTuple.headY - 0.3079) < 0.01);
  assert.ok(Math.abs(mTuple.headX - 0.50) < 1e-6);
  assert.ok(Math.abs(mTuple.shoulderY - 0.56) < 1e-6);
  assert.ok(Math.abs(mTuple.shoulderWidth - 0.24) < 1e-6);
  assert.ok(mTuple.headToShoulderDrop > 0.24);
  assert.equal(mTuple.headTiltDeg, 0);
  assert.equal(mTuple.wristsNearFace, false);
  assert.equal(mTuple.headTurnRatio, 0);

  for (const key of Object.keys(mTuple)) {
    if (typeof mTuple[key] === 'number') {
      assert.ok(Math.abs(mTuple[key] - mObj[key]) < 1e-6, `object mismatch on ${key}`);
      assert.ok(Math.abs(mTuple[key] - mFlat[key]) < 1e-5, `flat mismatch on ${key}`);
    } else {
      assert.equal(mObj[key], mTuple[key]);
      assert.equal(mFlat[key], mTuple[key]);
    }
  }
});

test('extractPoseMetrics handles head tilt, wrist proximity/raised, head turn, and absent/malformed input', () => {
  // Eyes invisible, ears tilted 45 deg
  const tilted = makeKeypoints({
    1: [0, 0, 0.05],
    2: [0, 0, 0.05],
    3: [0.30, 0.45, 0.80],
    4: [0.40, 0.55, 0.80],
  });
  const mTilted = extractPoseMetrics(tilted);
  assert.ok(Math.abs(mTilted.headTiltDeg - 45) < 0.1);

  // Single wrist near face (distance ~0.08 <= 0.16)
  const nearWrist = extractPoseMetrics(makeKeypoints({ 10: [0.36, 0.55, 0.70] }));
  assert.equal(nearWrist.wristsNearFace, true);

  // Low-confidence wrist near face must NOT trigger (< 0.30)
  const lowScoreWrist = extractPoseMetrics(makeKeypoints({ 10: [0.31, 0.50, 0.20] }));
  assert.equal(lowScoreWrist.wristsNearFace, false);

  // Both wrists raised high (y < headY + 0.12) even if horizontally wide
  const raisedWrists = extractPoseMetrics(makeKeypoints({
    9: [0.38, 0.15, 0.60],
    10: [0.38, 0.85, 0.60],
  }));
  assert.equal(raisedWrists.wristsNearFace, true);

  // Turned head
  const turned = extractPoseMetrics(makeKeypoints({ 0: [0.32, 0.66, 0.90] }));
  assert.ok(turned.headTurnRatio > 0.60);

  // Absent / malformed
  const empty = extractPoseMetrics(Array.from({ length: 17 }, () => [0, 0, 0.05]));
  assert.equal(empty.present, false);
  assert.equal(extractPoseMetrics(null).present, false);
  assert.equal(extractPoseMetrics([1, 2, 3]).present, false);
});

test('calibratePostureBaseline computes robust medians from mixed metrics and raw keypoints', () => {
  assert.equal(calibratePostureBaseline([]), null);
  assert.equal(calibratePostureBaseline([Array.from({ length: 17 }, () => [0, 0, 0.01])]), null);

  const s1 = makeKeypoints({ 0: [0.30, 0.5, 0.9], 1: [0.30, 0.47, 0.9], 2: [0.30, 0.53, 0.9], 3: [0.30, 0.44, 0.9], 4: [0.30, 0.56, 0.9] });
  const s2 = extractPoseMetrics(makeKeypoints({ 0: [0.32, 0.5, 0.9], 1: [0.32, 0.47, 0.9], 2: [0.32, 0.53, 0.9], 3: [0.32, 0.44, 0.9], 4: [0.32, 0.56, 0.9] }));
  // Outlier frame should be damped by median
  const s3 = makeKeypoints({ 0: [0.70, 0.5, 0.9], 1: [0.70, 0.47, 0.9], 2: [0.70, 0.53, 0.9], 3: [0.70, 0.44, 0.9], 4: [0.70, 0.56, 0.9] });
  const absent = Array.from({ length: 17 }, () => [0, 0, 0.02]);

  const baseline = calibratePostureBaseline([s1, absent, s2, s3]);
  assert.ok(baseline);
  assert.equal(baseline.sampleCount, 3);
  assert.ok(Math.abs(baseline.headY - 0.32) < 1e-6);
  assert.ok(Math.abs(baseline.shoulderY - 0.56) < 1e-6);
  assert.ok(Math.abs(baseline.headToShoulderDrop - 0.24) < 1e-6);
  assert.ok(Math.abs(baseline.shoulderWidth - 0.24) < 1e-6);
  assert.equal(typeof baseline.calibratedAt, 'string');
});

test('analyzePoseKeypoints classifies away, focused (incl. normal writing nod), slouching, and distracted_suspect accurately', () => {
  const uprightKps = makeKeypoints();
  const baseline = calibratePostureBaseline([uprightKps, uprightKps, uprightKps]);

  // 1. Away
  const away = analyzePoseKeypoints(Array.from({ length: 17 }, () => [0, 0, 0.05]), baseline);
  assert.equal(away.ok, true);
  assert.equal(away.status, 'away');
  assert.equal(away.needsVlmVerify, false);
  assert.equal(away.reason, 'no_person_detected');

  // 2. Upright focused
  const upright = analyzePoseKeypoints(uprightKps, baseline);
  assert.equal(upright.status, 'focused');
  assert.equal(upright.needsVlmVerify, false);
  assert.equal(upright.reason, 'upright_or_writing');

  // 3. Normal writing head-nod (+0.09 delta) MUST stay focused (zero false positives)
  const writingKps = makeKeypoints({
    0: [0.41, 0.50, 0.90],
    1: [0.39, 0.47, 0.90],
    2: [0.39, 0.53, 0.90],
    3: [0.40, 0.44, 0.80],
    4: [0.40, 0.56, 0.80],
    5: [0.58, 0.38, 0.88],
    6: [0.58, 0.62, 0.88],
  });
  for (const mode of ['gentle', 'balanced', 'strict']) {
    const writing = analyzePoseKeypoints(writingKps, baseline, { strictness: mode });
    assert.equal(writing.status, 'focused', `writing nod should stay focused in ${mode}`);
    assert.equal(writing.needsVlmVerify, false);
  }

  // 4. Slouching via head drop below baseline
  const slouchKps = makeKeypoints({
    0: [0.50, 0.50, 0.90],
    1: [0.48, 0.47, 0.90],
    2: [0.48, 0.53, 0.90],
    3: [0.49, 0.44, 0.80],
    4: [0.49, 0.56, 0.80],
  });
  const slouch = analyzePoseKeypoints(slouchKps, baseline);
  assert.equal(slouch.status, 'slouching');
  assert.equal(slouch.needsVlmVerify, false);

  // 5. Slouching via drop compression (shoulders raised / head tucked)
  const compressedKps = makeKeypoints({
    0: [0.40, 0.50, 0.90],
    1: [0.39, 0.47, 0.90],
    2: [0.39, 0.53, 0.90],
    3: [0.39, 0.44, 0.80],
    4: [0.39, 0.56, 0.80],
    5: [0.51, 0.38, 0.88],
    6: [0.51, 0.62, 0.88],
  });
  const compressed = analyzePoseKeypoints(compressedKps, baseline);
  assert.equal(compressed.status, 'slouching');
  assert.equal(compressed.reason, 'head_shoulder_compressed');

  // 6. Slouching via excessive head tilt
  const tiltedKps = makeKeypoints({
    1: [0.28, 0.47, 0.90],
    2: [0.33, 0.53, 0.90],
  });
  const tilted = analyzePoseKeypoints(tiltedKps, baseline);
  assert.equal(tilted.status, 'slouching');
  assert.equal(tilted.reason, 'head_tilt_excessive');

  // 7. Slouching without baseline (absoluteLowHeadY)
  const lowNoBase = analyzePoseKeypoints(makeKeypoints({
    0: [0.72, 0.50, 0.90],
    1: [0.70, 0.47, 0.90],
    2: [0.70, 0.53, 0.90],
    3: [0.71, 0.44, 0.80],
    4: [0.71, 0.56, 0.80],
  }), null);
  assert.equal(lowNoBase.status, 'slouching');
  assert.equal(lowNoBase.reason, 'head_low_absolute');

  // 8. Distracted suspect (wrists near face & head turned away) -> needsVlmVerify: true
  const phonePlay = analyzePoseKeypoints(makeKeypoints({ 9: [0.35, 0.46, 0.85] }), baseline);
  assert.equal(phonePlay.status, 'distracted_suspect');
  assert.equal(phonePlay.needsVlmVerify, true);
  assert.equal(phonePlay.reason, 'wrists_near_face');

  const lookAway = analyzePoseKeypoints(makeKeypoints({ 0: [0.32, 0.66, 0.90] }), baseline);
  assert.equal(lookAway.status, 'distracted_suspect');
  assert.equal(lookAway.needsVlmVerify, true);
  assert.equal(lookAway.reason, 'head_turned_away');

  // 9. Strictness differentiation on borderline drop (+0.135)
  const borderlineKps = makeKeypoints({
    0: [0.445, 0.50, 0.90],
    1: [0.443, 0.47, 0.90],
    2: [0.443, 0.53, 0.90],
    3: [0.443, 0.44, 0.80],
    4: [0.443, 0.56, 0.80],
    5: [0.64, 0.38, 0.88],
    6: [0.64, 0.62, 0.88],
  });
  assert.equal(analyzePoseKeypoints(borderlineKps, baseline, { strictness: 'strict' }).status, 'slouching');
  assert.equal(analyzePoseKeypoints(borderlineKps, baseline, { strictness: 'balanced' }).status, 'focused');
  assert.equal(analyzePoseKeypoints(borderlineKps, baseline, { strictness: 'gentle' }).status, 'focused');

  // 10. Shoulders-only visible (headY === null) must not falsely trigger slouching
  const shouldersOnly = Array.from({ length: 17 }, () => [0, 0, 0.05]);
  shouldersOnly[5] = [0.56, 0.38, 0.85];
  shouldersOnly[6] = [0.56, 0.62, 0.85];
  assert.equal(analyzePoseKeypoints(shouldersOnly, baseline).status, 'focused');
});

test('decodeJpegToRgb192WithFfmpeg handles happy path, truncated/oversized output, error, and timeout cleanly', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

  // Empty buffer rejected immediately
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(Buffer.alloc(0)), /Empty JPEG buffer/);

  // Happy path + verify exact ffmpeg CLI args
  let capturedArgs = null;
  const happyBuf = Buffer.alloc(RGB_BYTES, 42);
  const res = await decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    ffmpegPath: '/usr/bin/ffmpeg',
    spawnImpl: makeFakeSpawn(({ args, child }) => {
      capturedArgs = args;
      child.stdout.emit('data', happyBuf.subarray(0, 10000));
      child.stdout.emit('data', happyBuf.subarray(10000));
      child.emit('close', 0);
    }),
  });
  assert.equal(res.length, RGB_BYTES);
  assert.equal(res[0], 42);
  assert.deepEqual(capturedArgs, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'mjpeg', '-i', 'pipe:0',
    '-vf', 'scale=192:192:flags=bilinear',
    '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ]);

  // Truncated output
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    spawnImpl: makeFakeSpawn(({ child }) => {
      child.stdout.emit('data', Buffer.alloc(1024));
      child.emit('close', 0);
    }),
  }), /Unexpected RGB24 output size/);

  // Oversized output kills process
  let oversizedChild = null;
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    spawnImpl: makeFakeSpawn(({ child }) => {
      oversizedChild = child;
      child.stdout.emit('data', Buffer.alloc(RGB_BYTES + 16));
    }),
  }), /exceeded/);
  assert.equal(oversizedChild.killedWith, 'SIGKILL');

  // Non-zero exit code with stderr
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    spawnImpl: makeFakeSpawn(({ child }) => {
      child.stderr.emit('data', Buffer.from('Invalid JPEG data'));
      child.emit('close', 1);
    }),
  }), /exited with code 1: Invalid JPEG data/);

  // Spawn error
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    spawnImpl: makeFakeSpawn(({ child }) => {
      child.emit('error', new Error('ENOENT'));
    }),
  }), /ENOENT/);

  // Timeout kills process
  let hangingChild = null;
  await assert.rejects(() => decodeJpegToRgb192WithFfmpeg(fakeJpeg, {
    timeoutMs: 120,
    spawnImpl: makeFakeSpawn(({ child }) => { hangingChild = child; }),
  }), /timed out/);
  assert.equal(hangingChild.killedWith, 'SIGKILL');
});

test('createOnnxPostureDetector falls back cleanly when disabled, missing model, or missing package', async () => {
  const disabled = createOnnxPostureDetector({ enabled: false });
  assert.equal(disabled.available, false);
  assert.equal(disabled.backend, 'vlm_only');
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.analyzeFrame, null);
  await disabled.close();

  const missing = createOnnxPostureDetector({ modelPath: path.join(os.tmpdir(), 'absent-movenet-posture.onnx') });
  assert.equal(missing.available, false);
  assert.equal(missing.backend, 'vlm_only');
  assert.equal(missing.reason, 'model_not_found');

  const noPkg = createOnnxPostureDetector({ skipFileCheck: true, loader: () => null });
  assert.equal(noPkg.available, false);
  assert.equal(noPkg.backend, 'vlm_only');
  assert.equal(noPkg.reason, 'package_not_installed');
});

test('createOnnxPostureDetector lazy-inits single-flight, handles NHWC/NCHW/dtypes, and swallows runtime errors gracefully', async () => {
  const tmpModel = path.join(os.tmpdir(), `mock-movenet-${Date.now()}.onnx`);
  fs.writeFileSync(tmpModel, 'mock-onnx');

  try {
    let createCalls = 0;
    let releaseCalls = 0;
    let lastTensor = null;
    const uprightFlat = toFlatFloat32(makeKeypoints());

    const makeMockOrt = ({ inputMetadata, shouldThrowOnRun = false }) => ({
      Tensor: class {
        constructor(type, data, dims) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      },
      InferenceSession: {
        async create() {
          createCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            inputNames: ['input'],
            outputNames: ['output_0'],
            inputMetadata,
            async run(feeds) {
              lastTensor = feeds.input;
              if (shouldThrowOnRun) throw new Error('ORT execution failure');
              return { output_0: { data: uprightFlat } };
            },
            async release() { releaseCalls += 1; },
          };
        },
      },
    });

    const rgbBuf = Buffer.alloc(RGB_BYTES);
    rgbBuf[0] = 10; rgbBuf[1] = 20; rgbBuf[2] = 30;
    rgbBuf[3] = 40; rgbBuf[4] = 50; rgbBuf[5] = 60;

    // 1. Int32 NHWC + lazy single-flight initialization
    const det = createOnnxPostureDetector({
      modelPath: tmpModel,
      loader: () => makeMockOrt({ inputMetadata: { input: { type: 'int32', dimensions: [1, 192, 192, 3] } } }),
      decodeJpeg: async () => rgbBuf,
      logger: { warn() {} },
    });
    assert.equal(det.available, true);
    assert.equal(det.backend, 'onnxruntime-movenet');
    assert.equal(createCalls, 0); // Must be lazy!

    const [r1, r2] = await Promise.all([
      det.analyzeFrame(Buffer.from('jpg1')),
      det.analyzeFrame(Buffer.from('jpg2')),
    ]);
    assert.equal(createCalls, 1); // Single-flight!
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'focused');
    assert.equal(r1.backend, 'onnxruntime-movenet');
    assert.equal(typeof r1.latencyMs, 'number');
    assert.equal(r2.status, 'focused');
    assert.equal(lastTensor.type, 'int32');
    assert.deepEqual(lastTensor.dims, [1, 192, 192, 3]);
    assert.equal(lastTensor.data[0], 10);
    assert.equal(lastTensor.data[1], 20);
    assert.equal(lastTensor.data[2], 30);

    await det.close();
    assert.equal(releaseCalls, 1);

    // Calling analyzeFrame after close returns graceful inference_error, never throws
    const afterClose = await det.analyzeFrame(Buffer.from('jpg3'));
    assert.equal(afterClose.ok, false);
    assert.equal(afterClose.status, 'unknown');
    assert.equal(afterClose.needsVlmVerify, true);
    assert.equal(afterClose.reason, 'inference_error');

    // 2. Float32 NCHW array-style inputMetadata
    const detNchw = createOnnxPostureDetector({
      skipFileCheck: true,
      loader: () => makeMockOrt({
        inputMetadata: [{ name: 'input', type: 'float32', shape: [1, 3, 192, 192] }],
      }),
      decodeJpeg: async () => rgbBuf,
      logger: { warn() {} },
    });
    const rNchw = await detNchw.analyzeFrame(Buffer.from('jpg'));
    assert.equal(rNchw.ok, true);
    assert.equal(lastTensor.type, 'float32');
    assert.deepEqual(lastTensor.dims, [1, 3, 192, 192]);
    const hw = MOVENET_INPUT_SIZE * MOVENET_INPUT_SIZE;
    assert.equal(lastTensor.data[0], 10);
    assert.equal(lastTensor.data[1], 40);
    assert.equal(lastTensor.data[hw], 20);
    assert.equal(lastTensor.data[hw + 1], 50);
    assert.equal(lastTensor.data[hw * 2], 30);
    assert.equal(lastTensor.data[hw * 2 + 1], 60);
    await detNchw.close();

    // 3. Decode error & runtime error return graceful inference_error without throwing
    const warnings = [];
    const detErr = createOnnxPostureDetector({
      skipFileCheck: true,
      loader: () => makeMockOrt({
        inputMetadata: { input: { type: 'uint8', dimensions: [1, 192, 192, 3] } },
        shouldThrowOnRun: true,
      }),
      decodeJpeg: async () => rgbBuf,
      logger: { warn: (m) => warnings.push(m) },
    });
    const errRes = await detErr.analyzeFrame(Buffer.from('jpg'));
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 'unknown');
    assert.equal(errRes.needsVlmVerify, true);
    assert.equal(errRes.confidence, 0);
    assert.equal(errRes.metrics, null);
    assert.equal(errRes.reason, 'inference_error');
    assert.equal(errRes.backend, 'onnxruntime-movenet');
    assert.equal(warnings.length, 1);
    await detErr.close();

    const detDecodeErr = createOnnxPostureDetector({
      skipFileCheck: true,
      loader: () => makeMockOrt({ inputMetadata: {} }),
      decodeJpeg: async () => { throw new Error('corrupt jpeg'); },
      logger: { warn() {} },
    });
    const decErrRes = await detDecodeErr.analyzeFrame(Buffer.from('bad'));
    assert.equal(decErrRes.ok, false);
    assert.equal(decErrRes.reason, 'inference_error');
    assert.equal(decErrRes.needsVlmVerify, true);
    await detDecodeErr.close();
  } finally {
    fs.unlinkSync(tmpModel);
  }
});

test('install-posture-onnx.sh has clean LF endings, stays <= 80 lines, supports Thunder default + Lightning fallback, and mirrors voiceprint installer', () => {
  const scriptPath = path.resolve(TEST_DIR, '..', 'scripts', 'install-posture-onnx.sh');
  const content = fs.readFileSync(scriptPath, 'utf8');
  if (process.platform !== 'win32') {
    assert.equal(content.includes('\r'), false, 'install-posture-onnx.sh must use LF line endings');
  }
  const lines = content.replace(/\r\n/g, '\n').split('\n').length;
  assert.ok(lines <= 80, `Expected <= 80 lines, got ${lines}`);
  assert.ok(content.includes('STACKCHAN_POSTURE_MODEL_DIR'));
  assert.ok(content.includes('onnxruntime-node'));
  assert.ok(content.includes('movenet_singlepose_thunder_4.onnx'));
  assert.ok(content.includes('movenet_singlepose_lightning_4.onnx'));
  assert.ok(content.includes('movenet-singlepose-thunder/resolve/main/onnx/model.onnx'));
  assert.ok(content.includes('curl -fL --retry 3'));
});

test('MoveNet Thunder (256x256) auto-discovery, dynamic resolution metadata, and Lightning backward-compatibility (#1240)', async () => {
  assert.equal(THUNDER_POSTURE_MODEL_FILE, 'movenet_singlepose_thunder_4.onnx');
  assert.equal(THUNDER_POSTURE_MODEL_PATH, path.join(DEFAULT_POSTURE_MODEL_DIR, THUNDER_POSTURE_MODEL_FILE));
  assert.ok(THUNDER_POSTURE_MODEL_URL.includes('movenet-singlepose-thunder'));
  assert.equal(MOVENET_THUNDER_INPUT_SIZE, 256);
  assert.equal(inferModelInputSize('/tmp/movenet_singlepose_thunder_4.onnx'), 256);
  assert.equal(inferModelInputSize('/tmp/movenet_singlepose_lightning_4.onnx'), 192);

  // Auto-discovery prefers Thunder when both exist, falls back to existing Lightning without degrading to vlm_only
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'posture-models-1240-'));
  try {
    const thunderPath = path.join(tmpDir, THUNDER_POSTURE_MODEL_FILE);
    const lightningPath = path.join(tmpDir, DEFAULT_POSTURE_MODEL_FILE);
    assert.equal(resolvePostureModelPath('', { modelDir: tmpDir }), thunderPath);

    fs.writeFileSync(lightningPath, 'mock-lightning');
    assert.equal(resolvePostureModelPath('', { modelDir: tmpDir }), lightningPath);

    fs.writeFileSync(thunderPath, 'mock-thunder');
    assert.equal(resolvePostureModelPath('', { modelDir: tmpDir }), thunderPath);

    // Explicit path overrides auto-discovery
    assert.equal(resolvePostureModelPath(lightningPath, { modelDir: tmpDir }), lightningPath);

    // decodeJpegToRgbWithFfmpeg scales to 256x256 and enforces 256*256*3 bytes
    const rgb256Bytes = 256 * 256 * 3;
    let capturedArgs = null;
    const buf256 = Buffer.alloc(rgb256Bytes, 77);
    const decoded = await decodeJpegToRgbWithFfmpeg(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
      inputSize: 256,
      spawnImpl: makeFakeSpawn(({ args, child }) => {
        capturedArgs = args;
        child.stdout.emit('data', buf256);
        child.emit('close', 0);
      }),
    });
    assert.equal(decoded.length, rgb256Bytes);
    assert.ok(capturedArgs.includes('scale=256:256:flags=bilinear'));

    // Detector with Thunder model builds [1, 256, 256, 3] tensor and reports modelVariant='thunder'
    let lastTensor = null;
    let seenDecodeSize = null;
    const uprightFlat = toFlatFloat32(makeKeypoints());
    const det = createOnnxPostureDetector({
      modelDir: tmpDir,
      loader: () => ({
        Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
        InferenceSession: {
          async create() {
            return {
              inputNames: ['input'],
              outputNames: ['output_0'],
              inputMetadata: { input: { type: 'int32', dimensions: [1, 256, 256, 3] } },
              async run(feeds) { lastTensor = feeds.input; return { output_0: { data: uprightFlat } }; },
              async release() {},
            };
          },
        },
      }),
      decodeJpeg: async (_jpg, opts) => { seenDecodeSize = opts.inputSize; return buf256; },
      logger: { warn() {} },
    });
    assert.equal(det.available, true);
    assert.equal(det.modelPath, thunderPath);
    assert.equal(det.modelVariant, 'thunder');
    assert.equal(det.inputSize, 256);

    const res = await det.analyzeFrame(Buffer.from('jpg'));
    assert.equal(res.ok, true);
    assert.equal(res.modelVariant, 'thunder');
    assert.equal(res.inputSize, 256);
    assert.equal(seenDecodeSize, 256);
    assert.deepEqual(lastTensor.dims, [1, 256, 256, 3]);
    await det.close();

    // Custom filename without 'thunder' still auto-detects 256x256 from ONNX inputMetadata shape
    const customPath = path.join(tmpDir, 'custom_pose_model.onnx');
    fs.writeFileSync(customPath, 'mock-custom-256');
    const detCustom = createOnnxPostureDetector({
      modelPath: customPath,
      loader: () => ({
        Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
        InferenceSession: {
          async create() {
            return {
              inputNames: ['input'],
              outputNames: ['output_0'],
              inputMetadata: [{ name: 'input', type: 'float32', shape: ['batch', 3, 256, 256] }],
              async run(feeds) { lastTensor = feeds.input; return { output_0: { data: uprightFlat } }; },
              async release() {},
            };
          },
        },
      }),
      decodeJpeg: async (_jpg, opts) => { seenDecodeSize = opts.inputSize; return buf256; },
      logger: { warn() {} },
    });
    assert.equal(detCustom.inputSize, 192);
    const resCustom = await detCustom.analyzeFrame(Buffer.from('jpg'));
    assert.equal(resCustom.ok, true);
    assert.equal(seenDecodeSize, 256);
    assert.equal(detCustom.inputSize, 256);
    assert.equal(detCustom.modelVariant, 'thunder');
    assert.deepEqual(lastTensor.dims, [1, 3, 256, 256]);
    await detCustom.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
