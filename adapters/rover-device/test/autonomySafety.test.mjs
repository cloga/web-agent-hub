import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutonomyController } from '../src/autonomyControl.mjs';
import { createReplayClock, renderScene } from '../src/autonomyReplay.mjs';
import { createSafetySupervisor } from '../src/autonomySafety.mjs';

function fixture({ config, overrides, onDecision, dryRun = false } = {}) {
  const clock = createReplayClock(), events = [];
  const status = { batteryPct: 25, imu: { yaw: 0 } };
  const rover = {
    async fetchTelemetry() { events.push('read'); return status; },
    async drive() { events.push('drive'); },
    async stop() { events.push('stop'); },
    ...overrides,
  };
  const controller = createAutonomyController({ mode: 'straight', rover, dryRun, clock, config, onDecision });
  const frame = (rgb = renderScene({ index: events.length }), timestamp = clock.now()) =>
    controller.frame({ rgb, timestamp });
  return { ...controller, controller, frame, clock, events, status };
}

test('rejects unsafe startup, including implicit speed opt-ins and inverted battery thresholds', async () => {
  for (const config of [
    { maxVelocity: 0.151 }, { maxVelocity: 0.2, allowHigherSpeed: 1 },
    { maxVelocity: 0.251, allowHigherSpeed: true }, { maxVelocity: NaN }, { maxAngularVelocity: 0.81 },
    { pulseMs: 39 }, { pulseMs: 351 }, { pulseMs: '100' }, { maxFrameAgeMs: 501 }, { maxFrameAgeMs: 40 },
    { minStartBatteryPct: 19 }, { minStartBatteryPct: 101 }, { softStopBatteryPct: 26 },
    { softStopBatteryPct: 14 }, { hardStopBatteryPct: 14 }, { hardStopBatteryPct: 21 },
    { maxFrozenFrames: Infinity }, { maxFrozenFrames: 0 }, { maxVelocity: null },
  ]) assert.throws(() => fixture({ config }), /unsafe/i);
  await fixture({ config: { allowHigherSpeed: true, maxVelocity: 0.25 } }).stop();
  assert.throws(() => fixture({ dryRun: 'false' }));
});

test('each T:130 precedes one pulse; stop is independent from the next frame and watchdog', async () => {
  const s = fixture();
  await s.frame();
  await s.clock.advance(99);
  await s.frame();
  assert.deepEqual(s.events, ['read', 'drive']);
  await s.clock.advance(1);
  assert.deepEqual(s.events, ['read', 'drive', 'stop']);
  await s.frame();
  await s.clock.advance(409);
  assert.deepEqual(s.events, ['read', 'drive', 'stop', 'read', 'drive', 'stop']);
  await s.clock.advance(1);
  const result = await s.done;
  assert.equal(result.reason, 'frame_timeout_estop');
  assert.equal(result.metrics.pulses, 2);
  assert.equal(result.stopConfirmed, true);
  assert.deepEqual(s.events.slice(-2), ['stop', 'stop']);
});

test('startup, soft and hard battery gates and invalid telemetry never re-arm', async () => {
  for (const [pct, first, reason] of [
    [24, true, 'startup_low_battery'], [19, false, 'low_battery_stop'], [15, false, 'low_battery_stop'],
    [14, false, 'battery_estop'], [null, false, 'telemetry_estop'], [101, true, 'telemetry_estop'],
    [-1, true, 'telemetry_estop'], [NaN, true, 'telemetry_estop'],
  ]) {
    const s = fixture();
    if (!first) {
      await s.frame();
      await s.clock.advance(100);
      s.status.batteryPct = 20;
      await s.frame();
      await s.clock.advance(100);
    }
    s.status.batteryPct = pct;
    await s.frame();
    assert.equal((await s.done).reason, reason);
    assert.equal(s.controller.state, 'estop_latched');
    assert.equal(s.events.filter(e => e === 'drive').length, first ? 0 : 2);
    const count = s.events.length;
    s.status.batteryPct = 90;
    await s.frame();
    assert.equal(s.events.length, count);
  }
});

test('telemetry deadline and manual stop preempt slow telemetry', async () => {
  for (const manual of [false, true]) {
    const pending = Promise.withResolvers();
    const s = fixture({ overrides: { fetchTelemetry: () => pending.promise } });
    const step = s.frame();
    if (manual) await s.stop();
    else await s.clock.advance(200);
    assert.equal((await s.done).reason, manual ? 'manual_estop' : 'telemetry_estop');
    pending.resolve(s.status);
    await step;
    assert.deepEqual(s.events, ['stop', 'stop']);
  }
});

test('manual or pulse timeout stops immediately, then again after a late drive ACK', async () => {
  for (const manual of [true, false]) {
    const pending = Promise.withResolvers();
    const s = fixture({ overrides: { drive: () => pending.promise } });
    const step = s.frame();
    await Promise.resolve();
    if (manual) void s.stop();
    else await s.clock.advance(100);
    assert.deepEqual(s.events, ['read', 'stop']);
    void s.stop('another_fault');
    pending.resolve();
    await step;
    assert.equal((await s.done).reason, manual ? 'manual_estop' : 'drive_timeout_estop');
    assert.deepEqual(s.events, ['read', 'stop', 'stop']);
  }
});

test('transport faults latch; unacknowledged stops are never reported as confirmed', async () => {
  for (const [method, reason] of [
    ['drive', 'drive_estop'], ['fetchTelemetry', 'telemetry_estop'], ['stop', 'stop_failed_estop'],
  ]) {
    const s = fixture({ overrides: { async [method]() { throw new Error('transport'); } } });
    await s.frame();
    await s.clock.advance(100);
    const result = await s.done;
    assert.equal(result.reason, reason);
    assert.equal(result.stopConfirmed, method !== 'stop');
  }
});

test('missing IMU, stale, future, repeated timestamps, malformed and covered frames fail closed', async () => {
  for (const [fault, reason] of [
    ['imu', 'imu_estop'], ['stale', 'frame_timeout_estop'], ['future', 'frame_timeout_estop'],
    ['repeat', 'frame_timeout_estop'], ['black', 'black_frame_estop'], ['short', 'black_frame_estop'],
  ]) {
    const s = fixture();
    if (fault === 'imu') s.status.imu.yaw = null;
    if (fault === 'repeat') await s.frame();
    const rgb = fault === 'black' ? Buffer.alloc(172800) : fault === 'short' ? new Uint8Array(6) : undefined;
    await s.frame(rgb, { stale: -410, future: 1 }[fault]);
    assert.equal((await s.done).reason, reason);
    assert.deepEqual(s.events.slice(-2), ['stop', 'stop']);
  }
});

test('frozen stream latches on fourth identical frame even during an active pulse', async () => {
  const s = fixture(), rgb = renderScene();
  for (let i = 0; i < 4; i++) {
    assert.equal(s.controller.state, 'running');
    await s.frame(rgb);
    await s.clock.advance(10);
  }
  assert.equal((await s.done).reason, 'frozen_frame_estop');
  assert.deepEqual(s.events, ['read', 'drive', 'stop', 'stop']);
});

test('350 ms maximum pulse ends before the 460 ms frame deadline; incoming frames cannot renew the run cap', async () => {
  const s = fixture({ config: { pulseMs: 350, maxFrameAgeMs: 500, maxRunMs: 500 } });
  await s.frame();
  await s.clock.advance(349);
  assert.deepEqual(s.events, ['read', 'drive']);
  await s.clock.advance(1);
  assert.deepEqual(s.events, ['read', 'drive', 'stop']);
  await s.frame();
  await s.clock.advance(150);
  assert.equal((await s.done).reason, 'run_timeout_estop');
  assert.deepEqual(s.events.slice(-2), ['stop', 'stop']);
});

test('a new frame invalidates a pending decision; covered frames interrupt telemetry immediately', async () => {
  const pending = Promise.withResolvers();
  const s = fixture({ overrides: { fetchTelemetry: () => pending.promise } });
  const stale = s.frame();
  await s.clock.advance(30);
  await s.frame(renderScene({ index: 1 }));
  pending.resolve(s.status);
  await stale;
  assert.deepEqual(s.events, []);
  await s.frame(Buffer.alloc(172800), s.clock.now() - 1);
  assert.equal((await s.done).reason, 'frame_timeout_estop');

  const late = Promise.withResolvers();
  const fresh = fixture({ overrides: { fetchTelemetry: () => late.promise } });
  const step = fresh.frame();
  await fresh.clock.advance(30);
  await fresh.frame(Buffer.alloc(172800));
  assert.equal((await fresh.done).reason, 'black_frame_estop');
  late.resolve(fresh.status);
  await step;
  assert.deepEqual(fresh.events, ['stop', 'stop']);
});

test('dry-run plans without I/O; stop from decision hook prevents dispatch', async () => {
  for (const dryRun of [true, false]) {
    const s = fixture({ dryRun, onDecision: () => { void s.stop(); } });
    await s.frame();
    assert.equal((await s.done).stopConfirmed, dryRun ? null : true);
    assert.deepEqual(s.events, dryRun ? [] : ['read', 'stop', 'stop']);
  }
});

test('synthetic IMU stays in the signed half-turn range during multiple full revolutions', async () => {
  for (const sign of [-1, 1]) {
    const clock = createReplayClock(), readings = [];
    const loop = createSafetySupervisor({
      clock, config: { pulseMs: 350 }, observe: () => ({}),
      plan({ telemetry }) {
        readings.push(telemetry.imu.yaw);
        return { velocity: 0, angularVelocity: sign * 0.8 };
      },
    });
    for (let index = 0; index < 50; index++) {
      await loop.frame({ rgb: renderScene({ index }), timestamp: clock.now() });
      await clock.advance(350);
    }
    await loop.stop();
    assert.equal(readings.length, 50);
    for (const [i, yaw] of readings.entries()) {
      const angle = sign * 0.8 * 0.35 * i;
      const expected = Math.atan2(Math.sin(angle), Math.cos(angle)) * 180 / Math.PI;
      assert.ok(Math.abs(yaw - expected) < 1e-8, `pulse ${i}: ${yaw} vs ${expected}`);
    }
  }
});
