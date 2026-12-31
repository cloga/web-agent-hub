import test from 'node:test';
import assert from 'node:assert/strict';
import { createSilentCamera } from '../src/silentCamera.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';
import {
  DEFAULT_GAZE_PITCH,
  DEFAULT_IDLE_PITCH,
  estimateSpeakerGazeFromRgb,
  decodeJpegToRgb,
  createSpeakerGazeController,
} from '../src/speakerGaze.mjs';

const SKIN_RGB = [215, 165, 130]; // Y≈176, Cb≈104, Cr≈155 (inside YCbCr skin bounds)
const BG_RGB = [20, 30, 50];      // Dark cool background (outside skin bounds)

function makeRgbFrame(width, height, rects = []) {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    buf[i * 3] = BG_RGB[0];
    buf[i * 3 + 1] = BG_RGB[1];
    buf[i * 3 + 2] = BG_RGB[2];
  }
  for (const rect of rects) {
    const [r, g, b] = rect.color || SKIN_RGB;
    const x0 = Math.max(0, Math.floor(rect.x * width));
    const x1 = Math.min(width, Math.ceil((rect.x + rect.w) * width));
    const y0 = Math.max(0, Math.floor(rect.y * height));
    const y1 = Math.min(height, Math.ceil((rect.y + rect.h) * height));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const idx = (y * width + x) * 3;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
      }
    }
  }
  return buf;
}

test('estimateSpeakerGazeFromRgb: centered face stays near neutral target', () => {
  const rgb = makeRgbFrame(64, 48, [{ x: 0.4, y: 0.32, w: 0.2, h: 0.2 }]);
  const res = estimateSpeakerGazeFromRgb(rgb, 64, 48, { yaw: 0, pitch: DEFAULT_GAZE_PITCH });
  assert.equal(res.found, true);
  assert.ok(Math.abs(res.yaw) <= 2, `expected centered yaw near 0, got ${res.yaw}`);
  assert.ok(Math.abs(res.pitch - DEFAULT_GAZE_PITCH) <= 2, `expected centered pitch near ${DEFAULT_GAZE_PITCH}, got ${res.pitch}`);
  assert.ok(res.coverage >= 0.03);
});

test('estimateSpeakerGazeFromRgb: right-top face turns right (+yaw) and looks up (+pitch)', () => {
  const rgb = makeRgbFrame(64, 48, [{ x: 0.72, y: 0.08, w: 0.2, h: 0.22 }]);
  const res = estimateSpeakerGazeFromRgb(rgb, 64, 48, { yaw: 0, pitch: DEFAULT_GAZE_PITCH });
  assert.equal(res.found, true);
  assert.ok(res.yaw > 8, `expected positive yaw (right), got ${res.yaw}`);
  assert.ok(res.pitch > DEFAULT_GAZE_PITCH, `expected pitch > ${DEFAULT_GAZE_PITCH}, got ${res.pitch}`);
  assert.ok(res.cx > 0.7);
  assert.ok(res.cy < 0.3);
});

test('estimateSpeakerGazeFromRgb: left-bottom face turns left (-yaw) and looks down (-pitch)', () => {
  const rgb = makeRgbFrame(64, 48, [{ x: 0.08, y: 0.68, w: 0.2, h: 0.22 }]);
  const res = estimateSpeakerGazeFromRgb(rgb, 64, 48, { yaw: 0, pitch: DEFAULT_GAZE_PITCH });
  assert.equal(res.found, true);
  assert.ok(res.yaw < -8, `expected negative yaw (left), got ${res.yaw}`);
  assert.ok(res.pitch < DEFAULT_GAZE_PITCH, `expected pitch < ${DEFAULT_GAZE_PITCH}, got ${res.pitch}`);
  assert.ok(res.cx < 0.3);
  assert.ok(res.cy > 0.65);
});

test('estimateSpeakerGazeFromRgb: dark/empty or invalid frames return found=false and keep currentPose', () => {
  const dark = makeRgbFrame(64, 48, []);
  const res = estimateSpeakerGazeFromRgb(dark, 64, 48, { yaw: 12, pitch: 25 });
  assert.deepEqual(res, { found: false, yaw: 12, pitch: 25, cx: 0.5, cy: 0.5, coverage: 0 });

  const invalid = estimateSpeakerGazeFromRgb(Buffer.alloc(10), 64, 48, { yaw: -5, pitch: 18 });
  assert.equal(invalid.found, false);
  assert.equal(invalid.yaw, -5);
  assert.equal(invalid.pitch, 18);

  const tiny = estimateSpeakerGazeFromRgb(Buffer.alloc(4 * 4 * 3), 4, 4, { yaw: 3, pitch: 20 });
  assert.equal(tiny.found, false);
});

test('estimateSpeakerGazeFromRgb: clamps extreme poses to safe yaw [-45, 45] and pitch [10, 42]', () => {
  const rightTop = makeRgbFrame(64, 48, [{ x: 0.78, y: 0.02, w: 0.2, h: 0.2 }]);
  const hi = estimateSpeakerGazeFromRgb(rightTop, 64, 48, { yaw: 44, pitch: 41 });
  assert.equal(hi.found, true);
  assert.equal(hi.yaw, 45);
  assert.equal(hi.pitch, 42);

  const leftBottom = makeRgbFrame(64, 48, [{ x: 0.02, y: 0.78, w: 0.2, h: 0.2 }]);
  const lo = estimateSpeakerGazeFromRgb(leftBottom, 64, 48, { yaw: -44, pitch: 11 });
  assert.equal(lo.found, true);
  assert.equal(lo.yaw, -45);
  assert.equal(lo.pitch, 10);
});

test('estimateSpeakerGazeFromRgb: selects strongest upper-preferred cluster instead of averaging two distant blobs', () => {
  // Equal-sized blob in upper-right vs lower-left: upper-right should win rather than averaging to (0.5, 0.5).
  const rgb = makeRgbFrame(64, 48, [
    { x: 0.72, y: 0.08, w: 0.16, h: 0.18 },
    { x: 0.10, y: 0.72, w: 0.16, h: 0.18 },
  ]);
  const res = estimateSpeakerGazeFromRgb(rgb, 64, 48, { yaw: 0, pitch: DEFAULT_GAZE_PITCH });
  assert.equal(res.found, true);
  assert.ok(res.cx > 0.65, `expected upper-right cluster cx > 0.65, got ${res.cx}`);
  assert.ok(res.cy < 0.35, `expected upper-right cluster cy < 0.35, got ${res.cy}`);
});

test('decodeJpegToRgb returns null gracefully on invalid input or missing binary', async () => {
  assert.equal(await decodeJpegToRgb(null), null);
  assert.equal(await decodeJpegToRgb(Buffer.alloc(0)), null);
  const res = await decodeJpegToRgb(Buffer.from([0xff, 0xd8, 0xff]), {
    ffmpegPath: 'nonexistent-ffmpeg-binary-for-test',
    timeoutMs: 300,
  });
  assert.equal(res, null);
});

test('createSpeakerGazeController: state postures, thinking flip, deadband deduplication, and Werewolf pan', () => {
  const moves = [];
  const ctrl = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
  });
  const dev = { id: 'dev-1', mcpSupported: true, conn: { readyState: 'open' } };

  // listening -> sends initial attentive pose
  assert.equal(ctrl.applyStatePosture(dev, 'listening'), true);
  assert.deepEqual(moves.at(-1), { yaw: 0, pitch: DEFAULT_GAZE_PITCH, speed: 220, deviceId: 'dev-1' });

  // speaking has same (0, 22) -> skipped by deadband (<2 deg)
  assert.equal(ctrl.applyStatePosture(dev, 'speaking'), false);
  assert.equal(moves.length, 1);

  // force bypasses deadband
  assert.equal(ctrl.applyStatePosture(dev, 'speaking', { force: true }), true);
  assert.equal(moves.length, 2);

  // thinking -> tilts +8 yaw, +4 pitch on first entry
  assert.equal(ctrl.applyStatePosture(dev, 'thinking'), true);
  assert.deepEqual(moves.at(-1), { yaw: 8, pitch: DEFAULT_GAZE_PITCH + 4, speed: 150, deviceId: 'dev-1' });

  // speaking -> returns to target (0, 22)
  assert.equal(ctrl.applyStatePosture(dev, 'speaking'), true);
  assert.deepEqual(moves.at(-1), { yaw: 0, pitch: DEFAULT_GAZE_PITCH, speed: 180, deviceId: 'dev-1' });

  // second thinking -> flips direction to -8 yaw
  assert.equal(ctrl.applyStatePosture(dev, 'thinking'), true);
  assert.deepEqual(moves.at(-1), { yaw: -8, pitch: DEFAULT_GAZE_PITCH + 4, speed: 150, deviceId: 'dev-1' });

  // Werewolf pan uses explicit pan with attentive pitch
  assert.equal(ctrl.applyStatePosture(dev, 'speaking', { pan: 65 }), true);
  assert.deepEqual(moves.at(-1), { yaw: 65, pitch: DEFAULT_GAZE_PITCH, speed: 200, deviceId: 'dev-1' });

  // idle -> relaxes to (0, DEFAULT_IDLE_PITCH)
  assert.equal(ctrl.applyStatePosture(dev, 'idle'), true);
  assert.deepEqual(moves.at(-1), { yaw: 0, pitch: DEFAULT_IDLE_PITCH, speed: 120, deviceId: 'dev-1' });

  // Closed device returns false
  assert.equal(ctrl.applyStatePosture({ id: 'dev-1', conn: { readyState: 'closed' } }, 'listening'), false);
});

test('createSpeakerGazeController: setTarget, nudgeTarget, resetTarget, and clearDevice', () => {
  const moves = [];
  const ctrl = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
  });

  ctrl.setTarget('dev-2', { yaw: 20, pitch: 26 });
  assert.equal(ctrl.getTarget('dev-2').yaw, 20);
  assert.equal(ctrl.getTarget('dev-2').pitch, 26);

  // Nudge within bounds and clamp
  const nudged = ctrl.nudgeTarget('dev-2', { deltaYaw: 35, deltaPitch: -30 });
  assert.deepEqual(nudged, { yaw: 45, pitch: 8 });
  assert.deepEqual(moves.at(-1), { yaw: 45, pitch: 8, speed: 180, deviceId: 'dev-2' });

  // Reset returns to neutral defaultPitch
  const reset = ctrl.resetTarget('dev-2');
  assert.deepEqual(reset, { yaw: 0, pitch: DEFAULT_GAZE_PITCH });
  assert.deepEqual(moves.at(-1), { yaw: 0, pitch: DEFAULT_GAZE_PITCH, speed: 180, deviceId: 'dev-2' });

  ctrl.clearDevice('dev-2');
  assert.equal(ctrl.getTarget('dev-2').yaw, 0);
  assert.equal(ctrl.getTarget('dev-2').lastVisualScanAt, 0);
});

test('createSpeakerGazeController: trackSpeakerVisually success, cooldown, concurrent guard, and graceful fallbacks', async () => {
  const moves = [];
  let photoRequests = 0;
  let releaseWait = null;
  let mode = 'right_top';

  const ctrl = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
    requestMcpPhoto: async () => {
      photoRequests += 1;
      return true;
    },
    waitForFrame: async () => {
      if (mode === 'hold') {
        await new Promise((resolve) => { releaseWait = resolve; });
      }
      if (mode === 'empty') return [];
      return [{ data: Buffer.from('fake-jpeg') }];
    },
    decodeJpeg: async () => {
      if (mode === 'decode_fail') return null;
      if (mode === 'no_face') return makeRgbFrame(64, 48, []);
      return makeRgbFrame(64, 48, [{ x: 0.72, y: 0.1, w: 0.2, h: 0.22 }]);
    },
    scanCooldownMs: 60_000,
    logger: { warn() {} },
  });

  const dev = { id: 'dev-vis', mcpSupported: true, conn: { readyState: 'open' } };

  // 1. Successful scan updates target and moves head
  const first = await ctrl.trackSpeakerVisually(dev);
  assert.equal(first.ok, true);
  assert.equal(first.found, true);
  assert.ok(first.yaw > 5);
  assert.ok(first.pitch > DEFAULT_GAZE_PITCH);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].speed, 180);
  assert.equal(ctrl.getTarget('dev-vis').yaw, first.yaw);

  // 2. Cooldown blocks immediate second scan unless force=true
  const cooled = await ctrl.trackSpeakerVisually(dev);
  assert.equal(cooled.ok, false);
  assert.equal(cooled.reason, 'cooldown');
  assert.equal(photoRequests, 1);

  // 3. Concurrent guard prevents overlapping scans
  mode = 'hold';
  const inflight = ctrl.trackSpeakerVisually(dev, { force: true });
  const concurrent = await ctrl.trackSpeakerVisually(dev, { force: true });
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.reason, 'scan_in_progress');
  releaseWait();
  await inflight;

  // 4. Graceful fallback when no face is found
  mode = 'no_face';
  const noFace = await ctrl.trackSpeakerVisually(dev, { force: true });
  assert.equal(noFace.ok, true);
  assert.equal(noFace.found, false);
  assert.equal(noFace.reason, 'no_face');

  // 5. Graceful fallback when JPEG decode fails
  mode = 'decode_fail';
  const decFail = await ctrl.trackSpeakerVisually(dev, { force: true });
  assert.equal(decFail.ok, false);
  assert.equal(decFail.found, false);
  assert.equal(decFail.reason, 'decode_failed');

  // 6. Graceful fallback when waitForFrame returns no frame
  mode = 'empty';
  const noFrame = await ctrl.trackSpeakerVisually(dev, { force: true });
  assert.equal(noFrame.ok, false);
  assert.equal(noFrame.found, false);
  assert.equal(noFrame.reason, 'no_frame');
});

test('createSpeakerGazeController: idlePitch=0, explicit pan/tilt when disabled, and post-await disconnect/idle guards', async () => {
  const moves = [];
  const disabledCtrl = createSpeakerGazeController({
    moveHead: (cmd) => moves.push(cmd),
    enabled: false,
    idlePitch: 0,
  });
  const dev = { id: 'dev-guard', mcpSupported: true, conn: { readyState: 'open' } };
  assert.equal(disabledCtrl.applyStatePosture(dev, 'listening'), false);
  assert.equal(disabledCtrl.applyStatePosture(dev, 'speaking', { pan: 35, tilt: 30, force: true }), true);
  assert.deepEqual(moves.at(-1), { yaw: 35, pitch: 30, speed: 200, deviceId: 'dev-guard' });

  const zeroMoves = [];
  let releaseFrame;
  const zeroCtrl = createSpeakerGazeController({
    moveHead: (cmd) => zeroMoves.push(cmd),
    idlePitch: '0',
    requestMcpPhoto: () => true,
    waitForFrame: () => new Promise((resolve) => { releaseFrame = () => resolve([{ jpeg: Buffer.from([0xff, 0xd8]) }]); }),
    decodeJpeg: async () => makeRgbFrame(64, 48, [{ x: 0.65, y: 0.15, w: 0.25, h: 0.3 }]),
  });
  zeroCtrl.applyStatePosture(dev, 'idle');
  assert.equal(zeroMoves.at(-1).pitch, 0);

  // Non-forced scan completing while idle should defer movement instead of snapping up
  const scanIdle = zeroCtrl.trackSpeakerVisually(dev);
  await Promise.resolve();
  releaseFrame();
  const idleRes = await scanIdle;
  assert.equal(idleRes.found, true);
  assert.equal(idleRes.deferred, true);
  assert.equal(zeroMoves.length, 1);

  // Disconnected/cleared device mid-scan must not move a reconnected session
  const scanDisc = zeroCtrl.trackSpeakerVisually(dev, { force: true });
  await Promise.resolve();
  zeroCtrl.clearDevice('dev-guard');
  releaseFrame();
  const discRes = await scanDisc;
  assert.equal(discRes.reason, 'device_disconnected');
  assert.equal(zeroMoves.length, 1);
});

test('silent speaker gaze and homework share a stream, cancel independently and never request a photo', async () => {
  const streamCalls = [];
  const dev = { id: 'dev-silent', mcpSupported: true, conn: { readyState: 'open' } };
  const cam = createSilentCamera({
    devices: new Map([[dev.id, dev]]),
    visionBuffer: createVisionRingBuffer(),
    hardwareCtrl: { setCameraStream: (args) => { streamCalls.push(args); return { deviceCount: 1 }; } },
  });
  const ctrl = createSpeakerGazeController({
    requestMcpPhoto: () => assert.fail('silent gaze must not request a photo'),
    captureSilentFrame: cam.captureFrame,
    decodeJpeg: async () => makeRgbFrame(64, 48, [{ x: 0.72, y: 0.1, w: 0.2, h: 0.22 }]),
    scanCooldownMs: 0,
  });

  const inspect = ctrl.trackSpeakerVisually(dev);
  const signal = new AbortController();
  const homework = cam.captureFrame(dev, { signal: signal.signal });
  signal.abort();
  assert.equal((await homework).reason, 'capture_cancelled');
  assert.deepEqual(streamCalls.map((call) => call.enabled), [true], 'homework cancellation must not stop gaze');

  const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
  const nextHomework = cam.captureFrame(dev);
  assert.equal(cam.routeUpload(Buffer.from([0xff, 0xd8, 0x10]), { deviceId: 'another-robot', isStreamFrame: true }), false);
  cam.routeUpload(jpeg, { deviceId: dev.id, isStreamFrame: true });
  assert.deepEqual((await nextHomework).jpeg, jpeg);
  assert.equal((await inspect).found, true);
  assert.deepEqual(streamCalls.map((call) => [call.deviceId, call.enabled]), [[dev.id, true], [dev.id, false]]);

  streamCalls.length = 0;
  assert.equal((await cam.captureFrame(dev, { timeoutMs: 200 })).reason, 'silent_capture_timeout');
  assert.deepEqual(streamCalls.map((call) => call.enabled), [true, false]);

  const pending = cam.captureFrame(dev);
  dev.conn.readyState = 'closed';
  cam.disconnect(dev);
  assert.equal((await pending).reason, 'capture_cancelled');
});

test('createSpeakerGazeController: circuit-breaker backs off after consecutive silent_capture_timeout and resets on cooldown expiry or success', async () => {
  let nowMs = 100_000;
  let captureCalls = 0;
  let shouldTimeout = true;
  const dev = { id: 'dev-backoff', mcpSupported: true, conn: { readyState: 'open' } };

  const ctrl = createSpeakerGazeController({
    captureSilentFrame: async () => {
      captureCalls += 1;
      if (shouldTimeout) return { jpeg: null, reason: 'silent_capture_timeout' };
      return { jpeg: Buffer.from([0xff, 0xd8, 0xff]), reason: 'ok' };
    },
    decodeJpeg: async () => makeRgbFrame(64, 48, [{ x: 0.72, y: 0.1, w: 0.2, h: 0.22 }]),
    scanCooldownMs: 0,
    captureFailureThreshold: 2,
    captureBackoffMs: 90_000,
    nowImpl: () => nowMs,
    logger: { warn() {} },
  });

  // 1st and 2nd consecutive silent_capture_timeout failures open the circuit breaker
  const r1 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r1.reason, 'silent_capture_timeout');
  assert.equal(captureCalls, 1);

  nowMs += 1_000;
  const r2 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r2.reason, 'silent_capture_timeout');
  assert.equal(captureCalls, 2);

  // 3rd call during 90s backoff returns immediately without invoking captureSilentFrame
  nowMs += 10_000;
  const r3 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'capture_backoff');
  assert.equal(captureCalls, 2, 'must fall back immediately to DOA-only during backoff');
  assert.equal(ctrl.getTurnSnapshot('dev-backoff').visual.attempted, false);
  assert.equal(ctrl.getTurnSnapshot('dev-backoff').visual.reason, 'capture_backoff');

  // After 90s cooldown expiry, probe resumes and resets circuit breaker on success
  nowMs += 85_000;
  shouldTimeout = false;
  const r4 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r4.ok, true);
  assert.equal(r4.found, true);
  assert.equal(captureCalls, 3);

  // A single subsequent timeout does NOT immediately re-open backoff (counter was reset)
  shouldTimeout = true;
  nowMs += 1_000;
  const r5 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r5.reason, 'silent_capture_timeout');
  nowMs += 1_000;
  const r6 = await ctrl.trackSpeakerVisually(dev);
  assert.equal(r6.reason, 'silent_capture_timeout');
  assert.equal(captureCalls, 5);
});
