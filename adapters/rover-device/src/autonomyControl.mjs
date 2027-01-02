import { createSafetySupervisor } from './autonomySafety.mjs';
import { detectLane, detectFreeSpace, sampleFloor } from './autonomyPerception.mjs';

const rad = Math.PI / 180;
const clamp = (v, limit) => Math.max(-limit, Math.min(limit, v));

function yawPid() {
  let integral = 0, previous, lastTarget, lastTime;
  return (target, yaw, timestamp, limit) => {
    const error = target - yaw;
    const dt = Math.max(0.04, Math.min(0.5, (timestamp - lastTime) / 1000));
    const reset = lastTarget !== target;
    const derivative = reset ? 0 : (error - previous) / dt;
    if (reset) integral = 0;
    else if (Math.abs(error * 3) < limit) integral = clamp(integral + error * dt, 0.15);
    previous = error;
    lastTarget = target;
    lastTime = timestamp;
    return clamp(3 * error + 0.35 * integral + 0.08 * derivative, limit);
  };
}

export function createAutonomyController({
  mode, config = {}, rover, dryRun = true, onDecision, clock,
}) {
  const { distanceM = 1, turnDeg = 90, polarity = 'dark', edgeThreshold = 28 } = config;
  if (!['straight', 'turn', 'lane', 'avoid'].includes(mode)
    || !Number.isFinite(distanceM) || distanceM <= 0 || distanceM > 5
    || !Number.isFinite(turnDeg) || Math.abs(turnDeg) < 2 || Math.abs(turnDeg) > 180
    || !['light', 'dark'].includes(polarity)
    || !Number.isFinite(edgeThreshold) || edgeThreshold < 8 || edgeThreshold > 60) {
    throw new Error('Unsafe autonomy configuration');
  }
  const pid = yawPid();
  let floorModel = config.floorModel;
  let lastYaw, yaw = 0, stallCount = 0, lastTurnError;
  let side, bypassStart, phase = mode;

  function observe(rgb) {
    const lane = mode === 'lane' ? detectLane(rgb, { polarity }) : null;
    // Keep the startup reference: a new obstacle must not become the new floor.
    floorModel ??= sampleFloor(rgb, lane?.mask);
    const space = detectFreeSpace(rgb, { floorModel, ignoreLaneMask: lane?.mask, edgeThreshold });
    if (space.centerNearBlocked) return { reason: 'obstacle_estop' };
    if (space.floorConfidence < 0.5) return { reason: 'floor_estop' };
    if (lane && (lane.confidence < 0.65 || lane.nearX === null)) return { reason: 'lane_lost_estop' };
    if (space.centerMidBlocked && mode !== 'avoid') return { reason: 'obstacle_stop' };
    if (mode === 'avoid') {
      if (space.centerMidBlocked && (space.recommendedDetour === 'none' || phase === 'bypass'
        || phase === 'recover')) return { reason: 'blocked_estop' };
      if (phase === 'divert' && space.sectors[side].blocked) return { reason: 'blocked_estop' };
    }
    return { lane, space, brake: space.centerMidBlocked };
  }

  function plan({ telemetry, limits, distanceM: travelled, observation, timestamp }) {
    const { lane, space } = observation;
    const { maxAngularVelocity, maxVelocity, pulseMs } = limits;
    const current = telemetry.imu?.yaw;
    if (!Number.isFinite(current) || Math.abs(current) > 360) return { reason: 'imu_estop' };
    if (lastYaw !== undefined) {
      const delta = ((current - lastYaw + 900) % 360) - 180;
      if (Math.abs(delta) > 45) return { reason: 'imu_estop' };
      yaw += delta * rad;
    }
    lastYaw = current;
    const remaining = distanceM - travelled;
    if (mode !== 'turn' && remaining < 0.001) return { arrived: true, reason: 'distance_reached' };
    const speed = Math.min(maxVelocity, remaining * 1000 / pulseMs);
    if (lane) {
      const { errorX, slope, confidence } = lane;
      const steer = clamp(-1.8 * errorX + 0.009 * slope, maxAngularVelocity);
      const velocity = Math.min(speed, maxVelocity * (1 - 0.65 * Math.abs(errorX)) * confidence);
      return { phase, velocity, angularVelocity: steer, errorX, slope, confidence };
    }

    let target = 0, velocity = speed;
    if (mode === 'turn') {
      target = turnDeg * rad;
      if (Math.abs(target - yaw) < 1.5 * rad) return { arrived: true, reason: 'turn_reached' };
      velocity = 0;
    } else if (mode === 'avoid') {
      // Commit to one clear side. Pivot first, then traverse a bounded diagonal and restore heading.
      if (phase === 'avoid' && space.centerMidBlocked) {
        side = space.recommendedDetour;
        phase = 'divert';
      }
      const offset = (side === 'left' ? 1 : -1) * 40 * rad;
      if (phase === 'divert' && Math.abs(offset - yaw) < 2 * rad) {
        if (space.centerMidBlocked) return { reason: 'blocked_estop' };
        phase = 'bypass';
        bypassStart = travelled;
      }
      if (phase === 'bypass' && travelled - bypassStart >= 0.72) phase = 'recover';
      if (phase === 'recover' && Math.abs(yaw) < 2 * rad) phase = 'avoid';
      if (phase === 'divert' || phase === 'bypass') target = offset;
      velocity = phase === 'divert' || phase === 'recover' ? 0 : Math.min(speed, 0.08);
    }
    if (velocity === 0) {
      const error = Math.abs(target - yaw);
      stallCount = error >= lastTurnError - 0.05 * rad ? stallCount + 1 : 0;
      lastTurnError = error;
      if (stallCount >= 8) return { reason: 'turn_stalled_estop' };
    } else {
      lastTurnError = undefined;
      stallCount = 0;
      if (Math.abs(target - yaw) > 25 * rad) return { reason: 'heading_estop' };
    }
    const angularVelocity = pid(target, yaw, timestamp, maxAngularVelocity);
    return { phase, velocity, angularVelocity, yawDeg: yaw / rad, headingErrorDeg: (target - yaw) / rad };
  }

  return createSafetySupervisor({ config, rover, dryRun, onDecision, clock, observe, plan });
}
