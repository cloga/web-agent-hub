import { setImmediate } from 'node:timers/promises';
import { WIDTH, HEIGHT } from './visionCalibration.mjs';
import { createAutonomyController } from './autonomyControl.mjs';
import { wrapYawDeg } from './autonomySafety.mjs';

export function createReplayClock() {
  let now = 0;
  const timers = new Set();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const timer = { fn, at: now + delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
    async advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error('Invalid replay interval');
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        timers.delete(next);
        now = next.at;
        next.fn();
        // Drain ACK microtasks, without blocking the clock on a deliberately delayed transport.
        await setImmediate();
      }
      now = end;
    },
  };
}

const origin = { x: 0, y: 0, yaw: 0 };
const focal = 180;
const range = y => y >= 128 ? 0.45 - (y - 128) * 0.25 / 34 : 0.45 + (128 - y) * 0.4 / 36;

export function renderScene({ pose = origin, laneY, polarity = 'dark', obstacles = [], index = 0 } = {}) {
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3);
  const cos = Math.cos(pose.yaw), sin = Math.sin(pose.yaw);
  function stripe(y, x, radius, value) {
    const left = Math.max(0, Math.round(x - radius)), right = Math.min(WIDTH, Math.round(x + radius));
    if (left < right) rgb.fill(value, 3 * (y * WIDTH + left), 3 * (y * WIDTH + right));
  }
  const light = polarity === 'light';
  rgb.fill(100 + index % 12, 0, 92 * WIDTH * 3);
  for (let y = 92; y < HEIGHT; y++) {
    const d = range(y);
    stripe(y, WIDTH / 2, WIDTH / 2, (light ? 68 : 172) + y % 8);
    if (Number.isFinite(laneY) && cos > 0.1) {
      const right = (pose.y - laneY + d * sin) / cos;
      stripe(y, WIDTH / 2 + focal * right / d, Math.min(13, 2.3 / d), light ? 220 : 30);
    }
  }
  for (const { x, y, radius } of obstacles) {
    const dx = x - pose.x, dy = y - pose.y;
    const forward = dx * cos + dy * sin, right = dx * sin - dy * cos;
    if (forward <= 0 || forward - radius > 0.85) continue;
    const scale = focal / forward;
    for (let row = 92; row < HEIGHT; row++) {
      if (range(row) >= forward - radius && range(row) <= forward + 2 * radius) {
        stripe(row, WIDTH / 2 + right * scale, radius * scale, 48);
      }
    }
  }
  return rgb;
}

// This chassis is private to the harness: neither replay nor simulation can dispatch to a network.
async function run({
  mode, config = {}, frames, initialPose, obstacles = [], driftRadPerSec = 0, turnScale = 1,
  frameMs = 100, maxFrames = 1000,
}) {
  const clock = createReplayClock(), decisions = [], pose = { ...origin, ...initialPose };
  let linear = 0, angular = 0, last = 0, minClearance = Infinity, telemetry;
  function integrate() {
    const dt = (clock.now() - last) / 1000;
    last = clock.now();
    const delta = dt * (angular * turnScale + (linear ? driftRadPerSec : 0));
    pose.x += linear * dt * Math.cos(pose.yaw + delta / 2);
    pose.y += linear * dt * Math.sin(pose.yaw + delta / 2);
    pose.yaw += delta;
    for (const { x, y, radius } of obstacles) {
      minClearance = Math.min(minClearance, Math.hypot(x - pose.x, y - pose.y) - radius);
    }
  }
  const rover = {
    async fetchTelemetry() {
      const yaw = Math.round(pose.yaw * 1800 / Math.PI) / 10;
      return telemetry ?? { batteryPct: 80, imu: { yaw: wrapYawDeg(yaw) } };
    },
    async drive({ velocity, angularVelocity }) {
      integrate();
      linear = velocity;
      angular = angularVelocity;
    },
    async stop() {
      integrate();
      linear = angular = 0;
    },
  };
  const controller = createAutonomyController({
    mode, config, clock, rover, dryRun: false, onDecision: decision => decisions.push(decision),
  });
  const count = frames ? frames.length : maxFrames;
  for (let index = 0; index < count && controller.state === 'running'; index++) {
    const timestamp = frames ? frames[index].timestamp : index * frameMs;
    await clock.advance(Math.max(0, timestamp - clock.now()));
    if (controller.state !== 'running') break;
    integrate();
    telemetry = frames?.[index].telemetry;
    const rgb = frames ? frames[index].rgb : renderScene({
      pose, obstacles, index, laneY: mode === 'lane' ? 0 : undefined, polarity: config.polarity,
    });
    await controller.frame({ rgb, timestamp });
  }
  if (controller.state === 'running') await controller.stop(frames ? 'replay_end' : 'simulation_limit');
  return { ...await controller.done, pose, decisions, minClearance: obstacles.length ? minClearance : null };
}

export function replayFrames(options) {
  if (!Array.isArray(options.frames)) throw new Error('Expected offline frame sequence');
  return run(options);
}

export function runSimulation(options) {
  return run({ ...options, frames: undefined });
}
