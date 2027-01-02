import { inspectFrameQuality } from './autonomyPerception.mjs';

const realtime = { now: () => performance.now(), setTimeout, clearTimeout };
const between = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
export const wrapYawDeg = degrees => ((degrees % 360 + 540) % 360) - 180;

export function safetyLimits({
  maxVelocity = 0.15, allowHigherSpeed = false, maxAngularVelocity = 0.8,
  pulseMs = 100, maxFrameAgeMs = 450, maxFrozenFrames = 4, maxRunMs = 120000,
  minStartBatteryPct = 25, softStopBatteryPct = 20, hardStopBatteryPct = 15,
} = {}) {
  if (typeof allowHigherSpeed !== 'boolean'
    || !between(maxVelocity, 0.001, allowHigherSpeed ? 0.25 : 0.15)
    || !between(maxAngularVelocity, 0.001, 0.8)
    || !Number.isInteger(pulseMs) || !between(pulseMs, 40, 350)
    || !Number.isInteger(maxFrameAgeMs) || !between(maxFrameAgeMs, 100, 500)
    || !Number.isInteger(maxRunMs) || !between(maxRunMs, 100, 120000)
    || !Number.isSafeInteger(maxFrozenFrames) || maxFrozenFrames < 2
    || !between(minStartBatteryPct, 20, 100)
    || !between(softStopBatteryPct, 15, minStartBatteryPct)
    || !between(hardStopBatteryPct, 15, softStopBatteryPct)) throw new Error('Unsafe motion or safety limits');
  return Object.freeze({ maxVelocity, maxAngularVelocity, pulseMs, maxRunMs, deadline: maxFrameAgeMs - 40,
    maxFrozenFrames, minStartBatteryPct, softStopBatteryPct, hardStopBatteryPct });
}

export function createSafetySupervisor({
  config, rover, dryRun = true, onDecision = () => {}, observe, plan, clock = realtime,
}) {
  const limits = safetyLimits(config);
  if (typeof dryRun !== 'boolean' || (!dryRun && (!rover ||
    ['drive', 'stop', 'fetchTelemetry'].some(key => typeof rover[key] !== 'function')))) {
    throw new Error('Unsafe rover configuration');
  }
  const completion = Promise.withResolvers();
  const metrics = { frames: 0, pulses: 0, distanceM: 0, batteryPct: null };
  const started = clock.now();
  let state = 'running', busy = false, lastFrame, hash, identical = 0, previewYaw = 0;
  let watchdog, telemetryTimer, pulse, pendingDrive, active;

  function accountMotion() {
    if (!active) return;
    const dt = (clock.now() - active.start) / 1000;
    metrics.distanceM += active.velocity * dt;
    if (dryRun) previewYaw = wrapYawDeg(previewYaw + active.angularVelocity * dt * 180 / Math.PI);
    active = undefined;
  }

  async function sendStop() {
    try {
      await rover.stop();
      return true;
    } catch {
      return false;
    }
  }

  async function finalStop(reason) {
    let stopConfirmed = null;
    if (!dryRun) {
      const pending = pendingDrive;
      const first = await sendStop();
      // An in-flight write could arrive after the first stop. Always send the final zero last.
      if (pending) await pending.catch(() => { state = 'estop_latched'; });
      stopConfirmed = await sendStop();
      if (!first || !stopConfirmed) {
        if (state !== 'estop_latched') reason = 'stop_failed_estop';
        state = 'estop_latched';
      }
    }
    completion.resolve({ state, reason, stopConfirmed, metrics: { ...metrics, elapsedMs: clock.now() - started } });
  }

  function finish(next, reason) {
    if (state === 'running') {
      state = next;
      clock.clearTimeout(runTimer);
      clock.clearTimeout(watchdog);
      clock.clearTimeout(pulse);
      clock.clearTimeout(telemetryTimer);
      accountMotion();
      void finalStop(reason);
    }
    return completion.promise;
  }
  function stop(reason = 'manual_estop') {
    return finish('estop_latched', reason);
  }

  function arm(timestamp) {
    clock.clearTimeout(watchdog);
    watchdog = clock.setTimeout(() => stop('frame_timeout_estop'), limits.deadline - (clock.now() - timestamp));
  }

  async function endPulse() {
    if (state !== 'running' || !active) return;
    if (pendingDrive) return stop('drive_timeout_estop');
    clock.clearTimeout(pulse);
    accountMotion();
    if (!dryRun && !await sendStop()) return stop('stop_failed_estop');
    busy = false;
  }

  async function step(input, observation) {
    busy = true;
    const readAt = clock.now(), timestamp = input.timestamp;
    let telemetry;
    if (dryRun) {
      telemetry = input.telemetry ?? { batteryPct: 100, imu: { yaw: previewYaw } };
    } else {
      telemetryTimer = clock.setTimeout(() => stop('telemetry_estop'), 180);
      try {
        telemetry = await rover.fetchTelemetry();
      } catch {
        return stop('telemetry_estop');
      } finally {
        clock.clearTimeout(telemetryTimer);
      }
    }
    if (state !== 'running') return;
    const pct = telemetry?.batteryPct;
    if (clock.now() - readAt >= 180 || !between(pct, 0, 100)) return stop('telemetry_estop');
    metrics.batteryPct = pct;
    if (!metrics.pulses && pct < limits.minStartBatteryPct) return stop('startup_low_battery');
    if (pct < limits.hardStopBatteryPct) return stop('battery_estop');
    if (pct < limits.softStopBatteryPct) return stop('low_battery_stop');
    if (timestamp !== lastFrame) {
      busy = false;
      return;
    }
    if (clock.now() - timestamp >= limits.deadline) return stop('frame_timeout_estop');
    const decision = plan({ observation, telemetry, limits, distanceM: metrics.distanceM, timestamp });
    if (decision.arrived) return finish('arrived', decision.reason);
    if (decision.reason) return stop(decision.reason);
    const { velocity, angularVelocity } = decision;
    if (!between(velocity, 0, limits.maxVelocity)
      || !between(angularVelocity, -limits.maxAngularVelocity, limits.maxAngularVelocity)) return stop('motion_estop');
    onDecision({ ...decision, timestamp, batteryPct: pct, distanceM: metrics.distanceM });
    if (state !== 'running') return;
    if (timestamp !== lastFrame || clock.now() - timestamp >= limits.deadline) return stop('frame_timeout_estop');
    if (clock.now() - readAt >= 180) return stop('telemetry_estop');
    if (clock.now() - started >= limits.maxRunMs) return stop('run_timeout_estop');
    metrics.pulses++;
    active = { velocity, angularVelocity, start: clock.now() };
    pulse = clock.setTimeout(endPulse, limits.pulseMs);
    if (dryRun) return;
    try {
      pendingDrive = Promise.resolve(rover.drive({ velocity, angularVelocity }));
      await pendingDrive;
      if (active && clock.now() - active.start >= limits.pulseMs) return stop('drive_timeout_estop');
    } catch {
      return stop('drive_estop');
    } finally {
      pendingDrive = undefined;
    }
  }

  async function frame(input) {
    if (state !== 'running') return;
    const now = clock.now(), timestamp = input?.timestamp;
    if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp >= limits.deadline
      || timestamp <= lastFrame || now - (lastFrame ?? started) >= limits.deadline) return stop('frame_timeout_estop');
    let quality;
    try {
      quality = inspectFrameQuality(input.rgb);
    } catch {
      return stop('black_frame_estop');
    }
    metrics.frames++;
    if (quality.frameQuality !== 'ok') return stop('black_frame_estop');
    identical = hash === quality.frameHash ? identical + 1 : 1;
    hash = quality.frameHash;
    if (identical >= limits.maxFrozenFrames) return stop('frozen_frame_estop');
    try {
      // Hazards are never skipped, even while waiting for telemetry, a drive ACK or a pulse timer.
      const observation = observe(input.rgb);
      if (observation.reason) return stop(observation.reason);
      if (clock.now() - timestamp >= limits.deadline) return stop('frame_timeout_estop');
      lastFrame = timestamp;
      arm(timestamp);
      if (observation.brake && active?.velocity > 0) return endPulse();
      if (!busy) await step(input, observation);
    } catch {
      return stop('control_estop');
    }
  }
  const runTimer = clock.setTimeout(() => stop('run_timeout_estop'), limits.maxRunMs);
  arm(started);
  return { frame, stop, done: completion.promise, get state() { return state; } };
}
