import { fenceClearance } from './visionCalibration.mjs';
import { sectorRange, trackFrame } from './visionTracker.mjs';

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const hardStop = 0.25;

function plan(observation, calibration, goal, preferredSide, limits) {
  const { pose } = observation;
  const dx = goal[0] - pose.x, dy = goal[1] - pose.y;
  const distance = Math.hypot(dx, dy);
  if (distance <= 0.075) return { arrived: true };
  const bearing = Math.atan2(dy, dx);
  // A tangent can be safe for several pulses yet meet the fence further along the ray.
  const lookahead = Math.min(distance, 0.3);
  let best;
  // Search either side of the goal ray. Retain the chosen side around a symmetric obstacle.
  for (let i = -20; i <= 20; i++) {
    const offset = i * Math.PI / 36;
    const heading = bearing + offset;
    const free = sectorRange(observation, calibration, heading, hardStop + 0.055);
    if (free < lookahead) continue;
    const error = wrap(heading - pose.yawRad);
    const side = Math.sign(i);
    const switchCost = side && preferredSide && side !== preferredSide ? 0.6 : 0;
    const cost = Math.abs(offset) + Math.abs(error) * 0.08 + switchCost - Math.min(free, 1.4) * 0.08;
    if (!best || cost < best.cost) best = { cost, error, side };
  }
  if (!best) return null;
  const { error, side } = best;
  const angularVelocity = Math.max(-limits.maxAngularVelocity, Math.min(limits.maxAngularVelocity, 3 * error));
  const straight = sectorRange(observation, calibration, pose.yawRad, hardStop + 0.025);
  const moving = Math.abs(error) < 0.23 && straight > limits.maxVelocity * limits.pulseMs / 1000 + 0.04;
  const velocity = moving ? Math.min(limits.maxVelocity, distance * 1.2) : 0;
  return { velocity, angularVelocity, side };
}

export function createVisionController({
  calibration, goal, rover, dryRun = true, onDecision = () => {},
  maxVelocity = 0.15, maxAngularVelocity = 0.8, pulseMs = 90, maxFrameAgeMs = 500, minBatteryPct = 15,
}) {
  if (typeof dryRun !== 'boolean' || (!dryRun && !rover)
    || ![maxVelocity, maxAngularVelocity, pulseMs, maxFrameAgeMs, minBatteryPct].every(Number.isFinite)
    || maxVelocity <= 0 || maxVelocity > 0.25 || maxAngularVelocity <= 0 || maxAngularVelocity > 0.8
    || pulseMs < 1 || pulseMs > 350 || maxFrameAgeMs < 100 || maxFrameAgeMs > 500
    || minBatteryPct < 15 || minBatteryPct > 100) throw new Error('Unsafe motion limits');
  if (!Array.isArray(goal) || goal.length !== 2 || !goal.every(Number.isFinite)
    || fenceClearance(calibration.safePolygon, { x: goal[0], y: goal[1] }) <= calibration.robotRadius + 0.05) {
    throw new Error('Goal outside safe area');
  }
  const limits = { maxVelocity, maxAngularVelocity, pulseMs };
  const completion = Promise.withResolvers();
  let state = 'running', preferredSide = 0, busy = false;
  let lastFrame = -Infinity, lastStep = -Infinity, watchdog, pulse, pendingDrive;
  // Reserve dispatch time before the 500 ms upper bound. Never renew from a timer or telemetry.
  const deadline = maxFrameAgeMs - 40;
  function arm(timestamp) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => stop('frame_timeout_estop'), deadline - (performance.now() - timestamp));
  }

  async function finalStop(reason) {
    let confirmed = dryRun;
    if (!dryRun) {
      const pending = pendingDrive;
      try {
        await rover.stop();
        confirmed = true;
      } catch {
        reason = 'stop_retry_estop';
        state = 'estop_latched';
      }
      // A slow T:13 may reach the chassis after the first T:1.
      if (pending || !confirmed) {
        if (pending) await pending.catch(() => {
          reason = 'drive_estop';
          state = 'estop_latched';
        });
        try {
          await rover.stop();
          confirmed = true;
        } catch {
          confirmed = false;
          state = 'estop_latched';
          reason = 'stop_unconfirmed';
        }
      }
    }
    completion.resolve({ state, reason, stopConfirmed: dryRun ? null : confirmed });
  }

  function finish(next, reason) {
    if (state === 'running') {
      state = next;
      clearTimeout(watchdog);
      clearTimeout(pulse);
      void finalStop(reason);
    }
    return completion.promise;
  }
  function stop(reason = 'manual_estop') {
    return finish('estop_latched', reason);
  }

  async function endPulse() {
    if (pendingDrive) return stop('drive_timeout_estop');
    try {
      await rover.stop();
      busy = false;
    } catch {
      return stop('stop_failed_estop');
    }
  }

  async function step(command, timestamp) {
    busy = true;
    const timeout = setTimeout(() => stop('telemetry_estop'), 180);
    try {
      const { batteryPct } = await rover.fetchTelemetry();
      if (state !== 'running') return;
      if (!Number.isFinite(batteryPct) || batteryPct > 100) return stop('telemetry_estop');
      if (batteryPct < minBatteryPct) return stop('battery_estop');
    } catch {
      return stop('telemetry_estop');
    } finally {
      clearTimeout(timeout);
    }
    if (performance.now() - timestamp >= deadline) return stop('frame_timeout_estop');
    if (timestamp !== lastFrame) {
      busy = false;
      return;
    }
    // Start the pulse clock before sending, not after a potentially delayed response.
    pulse = setTimeout(endPulse, pulseMs);
    try {
      pendingDrive = rover.drive(command);
      await pendingDrive;
    } catch {
      return stop('drive_estop');
    } finally {
      pendingDrive = undefined;
    }
  }

  function frame(input) {
    if (state !== 'running') return;
    try {
      const { timestamp } = input, age = performance.now() - timestamp;
      if (!Number.isFinite(age) || age < 0 || age >= deadline || timestamp <= lastFrame
        || (Number.isFinite(lastFrame) && performance.now() - lastFrame >= deadline)) return stop('frame_timeout_estop');
      const observation = trackFrame(calibration, input);
      const { pose, fence, clearance, sectors } = observation;
      if (observation.frameQuality !== 'ok') return stop('black_frame_estop');
      if (!pose || pose.confidence < 0.7 || !Number.isFinite(pose.yawRad)) {
        if (dryRun) onDecision({ pose, velocity: 0, angularVelocity: 0 });
        return stop('pose_estop');
      }
      if (!(fence > 0.05)) return stop('fence_estop');
      if (!(clearance > hardStop)) return stop('clearance_estop');
      const command = plan(observation, calibration, goal, preferredSide, limits);
      if (!command) return stop('blocked_estop');
      if (command.arrived) return finish('arrived', 'goal');
      if (performance.now() - timestamp >= deadline) return stop('frame_timeout_estop');
      lastFrame = timestamp;
      arm(timestamp);
      preferredSide = command.side;
      const now = performance.now();
      if (busy || now - lastStep < 100) return;
      lastStep = now;
      const { velocity, angularVelocity } = command;
      onDecision({ pose, fence, clearance, sectors, velocity, angularVelocity });
      if (!dryRun && state === 'running') void step({ velocity, angularVelocity }, timestamp);
    } catch {
      return stop('vision_estop');
    }
  }
  arm(performance.now());
  return { frame, stop, done: completion.promise, get state() { return state; } };
}
