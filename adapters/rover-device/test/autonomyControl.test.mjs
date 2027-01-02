import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import test from 'node:test';
import { runAutonomy, main } from '../src/autonomyCli.mjs';
import { createAutonomyController } from '../src/autonomyControl.mjs';
import { createReplayClock, renderScene, replayFrames, runSimulation } from '../src/autonomyReplay.mjs';
import { WIDTH } from '../src/visionCalibration.mjs';

test('straight yaw PID counters asymmetric drive drift over one metre', async () => {
  const run = await runSimulation({ mode: 'straight', config: { distanceM: 1 }, driftRadPerSec: 0.1 });
  assert.equal(run.state, 'arrived');
  assert.ok(Math.abs(run.pose.x - 1) < 0.025 && Math.abs(run.pose.y) < 0.05);
  assert.ok(run.decisions.some(d => d.angularVelocity < -0.05));
  assert.ok(run.decisions.every(d => d.velocity <= 0.15 && Math.abs(d.angularVelocity) <= 0.8));
});

test('relative turns unwrap yaw across both +/-180 boundaries without translating', async () => {
  for (const turnDeg of [-90, 90, 180]) {
    const yaw = Math.sign(turnDeg) * 3;
    const run = await runSimulation({ mode: 'turn', config: { turnDeg }, initialPose: { yaw } });
    assert.equal(run.state, 'arrived');
    assert.ok(Math.abs((run.pose.yaw - yaw) * 180 / Math.PI - turnDeg) < 2);
    assert.equal(run.pose.x, 0);
    assert.equal(run.pose.y, 0);
  }
});

test('first-person lane corrects lateral and heading errors, slowing into corrections', async () => {
  for (const polarity of ['light', 'dark']) {
    const run = await runSimulation({
      mode: 'lane', config: { distanceM: 1, polarity }, initialPose: { y: 0.07, yaw: 0.08 },
    });
    assert.equal(run.reason, 'distance_reached');
    assert.ok(Math.abs(run.pose.y) < 0.02);
    assert.ok(run.decisions[0].velocity < run.decisions.at(-3).velocity);
    assert.ok(run.decisions[0].angularVelocity < 0);
  }
  const lost = await replayFrames({ mode: 'lane', frames: [{ timestamp: 0, rgb: renderScene() }] });
  assert.equal(lost.reason, 'lane_lost_estop');
  assert.equal(lost.metrics.pulses, 0);
});

function tapeFrame(index, center, missing) {
  const rgb = renderScene({ index });
  for (let y = 92; y <= 176; y++) {
    if ((missing === 'far' && y < 118) || (missing === 'mid' && y >= 118 && y <= 138)) continue;
    const start = (y * WIDTH + center - 10) * 3;
    rgb.fill(30, start, start + 20 * 3);
  }
  return rgb;
}

test('lane accepts either two-band startup and transitions, then brakes on a real crossing obstacle', async () => {
  for (const first of ['far', 'mid']) {
    const frames = [first, undefined, 'mid', 'far'].map((missing, i) =>
      ({ rgb: tapeFrame(i, 160, missing), timestamp: i * 100 }));
    const rgb = tapeFrame(4, 160, 'far');
    for (let y = 128; y < 141; y++) rgb.fill(50, (y * WIDTH + 120) * 3, (y * WIDTH + 200) * 3);
    frames.push({ rgb, timestamp: 350 });
    const run = await replayFrames({ mode: 'lane', frames });
    assert.equal(run.metrics.pulses, 4, run.reason);
    assert.ok(run.decisions[0].velocity < run.decisions[1].velocity);
    assert.equal(run.reason, 'obstacle_estop');
  }
});

test('dry-run lane completes a metre past a full turn in both directions', async () => {
  for (const center of [80, 240]) {
    const clock = createReplayClock();
    let rotation = 0;
    const loop = createAutonomyController({ mode: 'lane', clock, dryRun: true,
      config: { distanceM: 1 }, onDecision: d => { rotation += d.angularVelocity * 0.1; } });
    for (let i = 0; i < 150 && loop.state === 'running'; i++) {
      await loop.frame({ rgb: tapeFrame(i, center), timestamp: clock.now() });
      await clock.advance(100);
    }
    const result = await loop.stop();
    assert.equal(result.reason, 'distance_reached');
    assert.ok(rotation * Math.sign(160 - center) > 2 * Math.PI);
    assert.equal(result.stopConfirmed, null);
  }
});

test('external yaw is validated before shortest-arc correction; invalid or discontinuous IMU still latches', async () => {
  for (const [initial, next] of [[0, -361], [0, 361], [179, -120], [-179, 120], [0, Infinity]]) {
    const frames = [initial, next].map((yaw, i) => ({
      rgb: renderScene({ index: i }), timestamp: i * 100, telemetry: { batteryPct: 90, imu: { yaw } },
    }));
    const run = await replayFrames({ mode: 'straight', frames });
    assert.equal(run.reason, 'imu_estop');
    assert.equal(run.metrics.pulses, 1);
  }
});

test('near, mid and boxed-in obstacles brake; no command after a hazard mid-pulse', async () => {
  for (const [mode, x, reason] of [
    ['straight', 0.65, 'obstacle_stop'], ['avoid', 0.31, 'obstacle_estop'], ['avoid', 0.65, 'blocked_estop'],
  ]) {
    const obstacles = (reason === 'blocked_estop' ? [0, 0.32, -0.32] : [0]).map(y => ({ x, y, radius: 0.08 }));
    const run = await runSimulation({ mode, obstacles });
    assert.equal(run.reason, reason);
    assert.equal(run.metrics.pulses, 0);
  }
  const run = await replayFrames({ mode: 'straight', frames: [
    { timestamp: 0, rgb: renderScene() },
    { timestamp: 35, rgb: renderScene({ obstacles: [{ x: 0.32, y: 0, radius: 0.09 }] }) },
    { timestamp: 120, rgb: renderScene() },
  ] });
  assert.equal(run.reason, 'obstacle_estop');
  assert.equal(run.metrics.pulses, 1);
  assert.ok(run.pose.x < 0.006);
});

test('low-speed bypass picks the free side, clears an obstacle and recovers original heading', async () => {
  for (const side of [1, -1]) {
    const run = await runSimulation({
      mode: 'avoid', config: { distanceM: 1.3 },
      obstacles: [{ x: 0.72, y: 0, radius: 0.08 }, { x: 0.65, y: -side * 0.32, radius: 0.08 }],
    });
    assert.equal(run.state, 'arrived');
    assert.ok(run.decisions.every(d => d.velocity <= 0.08));
    assert.ok(run.minClearance > 0.15);
    assert.ok(run.pose.x > 0.9 && run.pose.y * side > 0.25 && Math.abs(run.pose.yaw) < 0.05);
  }
});

test('offline replay is deterministic and respects frame gaps, battery and bounded turns', async () => {
  const frames = [0, 100, 200].map((timestamp, index) => ({
    timestamp, rgb: renderScene({ index }), telemetry: { batteryPct: index === 2 ? 14 : 80, imu: { yaw: 0 } },
  }));
  const play = () => replayFrames({ mode: 'straight', frames });
  const run = await play();
  assert.deepEqual(await play(), run);
  assert.equal(run.reason, 'battery_estop');
  frames[1].timestamp = 420;
  assert.equal((await play()).reason, 'frame_timeout_estop');
  const stalled = await runSimulation({ mode: 'turn', config: { turnDeg: 45 }, turnScale: 0 });
  assert.equal(stalled.reason, 'turn_stalled_estop');
  assert.ok(stalled.metrics.pulses < 20);
});

test('camera 401 latches without retry; CLI simulation and invalid args perform no I/O', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  const run = await runAutonomy({ cameraToken: randomUUID(), mode: 'straight' });
  assert.equal((await run.done).reason, 'camera_auth_estop');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal((await main(['--simulate', 'turn', '45'], {})).state, 'arrived');
  await assert.rejects(main(['--run', 'straight', 'NaN'], {}));
  await assert.rejects(main(['--run', 'straight', '1'], {}));
  assert.equal(fetch.mock.callCount(), 1);
});

test('loopback manual brake authenticates, then ends the mocked T:130 / T:13 stream with redundant T:1', async t => {
  const cameraToken = randomUUID(), stopToken = randomUUID(), commands = [];
  const request = globalThis.fetch;
  const moving = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/stream.mjpeg')) {
      const part = Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 5\r\n\r\n\xff\xd8a\xff\xd9\r\n', 'latin1');
      const body = new ReadableStream({ start(c) { c.enqueue(Buffer.concat([part, part])); } });
      return new Response(body, { headers: { 'content-type': 'multipart/x-mixed-replace; boundary=frame' } });
    }
    const cmd = JSON.parse(new URL(url).searchParams.get('json'));
    commands.push(cmd);
    if (cmd.T === 13) moving.resolve();
    return Response.json(cmd.T === 130 ? { v: 11.8, y: 0 } : {});
  });
  const loop = await runAutonomy({
    mode: 'straight', dryRun: false, baseUrl: 'http://localhost', cameraToken, stopToken, stopPort: 0,
    decodeJpeg: () => renderScene(),
  });
  t.after(() => loop.stop());
  await Promise.race([moving.promise, loop.done]);
  assert.deepEqual(commands.slice(0, 3), [{ T: 1, L: 0, R: 0 }, { T: 130 }, { T: 13, X: 0.15, Z: 0 }]);
  const host = Object.values(networkInterfaces()).flat().find(n => n.internal && n.family === 'IPv4');
  const url = `http://${host.address}:${loop.stopPort}/stop`;
  const send = token => request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await send(cameraToken)).status, 401);
  assert.equal((await send(stopToken)).status, 202);
  assert.equal((await loop.done).reason, 'manual_estop');
  assert.deepEqual(commands.slice(-2), [{ T: 1, L: 0, R: 0 }, { T: 1, L: 0, R: 0 }]);
});
