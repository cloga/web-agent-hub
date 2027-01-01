import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCalibration, loadCalibration } from '../src/visionCalibration.mjs';
import { main } from '../src/visionCli.mjs';
import { createVisionController } from '../src/visionController.mjs';
import { trackFrame } from '../src/visionTracker.mjs';

const points = [[0, 0], [319, 0], [319, 179], [0, 179]].map(([u, v]) => ({
  pixel: [u, v], ground: [u / 100, v / 100],
}));
const config = { points, safePolygon: [[0, 0], [3, 0], [3, 1.7], [0, 1.7]], obstacles: [] };
function field() {
  const rgb = Buffer.alloc(320 * 180 * 3, 180);
  rgb.fill(140, 0, 320 * 30 * 3);
  return rgb;
}
function frame() {
  const rgb = field();
  for (let j = 77; j <= 83; j++) for (let i = 0; i < 7; i++) {
    rgb.set([255, 0, 0], (320 * j + 111 + i) * 3);
    rgb.set([0, 0, 255], (320 * j + 95 + i) * 3);
  }
  return { rgb, timestamp: performance.now() };
}

test('projective calibration round trip, singular and invalid fence rejection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vision-'));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, 'calibration.json');
  const map = (u, v) => [u / (100 + v / 5), v / (100 + v / 5)];
  const skew = points.map(({ pixel }) => ({ pixel, ground: map(...pixel) }));
  const source = join(dir, 'input.json');
  await writeFile(source, JSON.stringify({ ...config, points: skew, safePolygon: skew.map(p => p.ground) }));
  await main(['--calibrate', source], { ROVER_VISION_FILE: file });
  const model = await loadCalibration(file);
  const [x, y] = model.project(128, 90), [a, b] = map(128, 90);
  assert.ok(Math.hypot(x - a, y - b) < 1e-7);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.throws(() => createCalibration({ ...config, points: points.map(p => ({ ...p, ground: [1, 0] })) }));
  assert.throws(() => createCalibration({ ...config, safePolygon: [[0, 0], [2, 1], [2, 0], [0, 1]] }));
  assert.throws(() => createCalibration({ ...config, backgroundRgb: [1] }));
});

test('limits cannot be weakened, and a failed emergency stop is not reported as confirmed', async () => {
  const opts = { calibration: createCalibration(config), goal: [2, 0.8] };
  for (const override of [{ maxVelocity: 0.251 }, { maxAngularVelocity: 0.81 }, { pulseMs: 351 },
    { minBatteryPct: 14 }, { maxFrameAgeMs: 501 }, { pulseMs: NaN }, { goal: [2.99, 0.8] }]) {
    assert.throws(() => createVisionController({ ...opts, ...override }));
  }
  let attempts = 0;
  const rover = { async stop() { attempts++; throw new Error('Unreachable'); } };
  const ctrl = createVisionController({ ...opts, rover, dryRun: false });
  assert.deepEqual(await ctrl.stop(), { state: 'estop_latched', reason: 'stop_unconfirmed', stopConfirmed: false });
  assert.equal(attempts, 2);
});

test('uniform occlusion is unhealthy; markerless foreground gives only a low-confidence centroid', () => {
  const model = createCalibration({ ...config, backgroundRgb: [...field()] });
  const f = frame();
  f.rgb.fill(190);
  assert.equal(trackFrame(model, f).frameQuality, 'black_or_occluded');
  f.rgb = field();
  for (let j = 70; j <= 90; j++) f.rgb.fill(30, (j * 320 + 90) * 3, (j * 320 + 111) * 3);
  const { pose } = trackFrame(model, f);
  assert.ok(Math.abs(pose.x - 1) < 0.01 && Math.abs(pose.y - 0.8) < 0.01);
  assert.ok(pose.confidence < 0.7);
  assert.equal(pose.yawRad, null);
});

test('manual stop wins against pending telemetry; a late drive acknowledgement gets a final stop', async () => {
  for (const stage of ['telemetry', 'drive']) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const calls = [];
    async function waitFor(name) {
      calls.push(name);
      if (name === stage) { entered.resolve(); await gate.promise; }
    }
    const rover = {
      async fetchTelemetry() { await waitFor('telemetry'); return { batteryPct: 90 }; },
      async drive() { await waitFor('drive'); calls.push('ack'); },
      async stop() { calls.push('stop'); },
    };
    const ctrl = createVisionController({ rover, calibration: createCalibration(config), goal: [2, 0.8], dryRun: false });
    ctrl.frame(frame());
    await entered.promise;
    ctrl.stop();
    assert.equal(calls.at(-1), 'stop');
    gate.resolve();
    await ctrl.done;
    ctrl.frame(frame());
    await sleep(5);
    assert.equal(calls.at(-1), 'stop');
    assert.equal(calls.filter(c => c === 'drive').length, stage === 'drive' ? 1 : 0);
  }
});

test('stale input, invalid battery, hard clearance and blocked sectors all fail closed', async () => {
  for (const reason of ['frame_timeout_estop', 'telemetry_estop', 'clearance_estop', 'blocked_estop']) {
    const obstacles = reason === 'clearance_estop' ? [{ x: 1.31, y: 0.8, radius: 0.05 }]
      : reason === 'blocked_estop' ? Array.from({ length: 12 }, (_, i) => ({
        x: 1.06 + 0.55 * Math.cos(i * Math.PI / 6), y: 0.8 + 0.55 * Math.sin(i * Math.PI / 6), radius: 0.05,
      })) : [];
    const calls = [];
    const rover = {
      async fetchTelemetry() { return { batteryPct: reason === 'telemetry_estop' ? null : 80 }; },
      async drive() { calls.push('drive'); }, async stop() { calls.push('stop'); },
    };
    const ctrl = createVisionController({
      rover, calibration: createCalibration({ ...config, obstacles }), goal: [2, 0.8], dryRun: false,
    });
    const f = frame();
    if (reason === 'frame_timeout_estop') f.timestamp -= 501;
    ctrl.frame(f);
    assert.equal((await ctrl.done).reason, reason);
    assert.deepEqual(calls, ['stop']);
  }
});
