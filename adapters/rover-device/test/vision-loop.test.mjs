import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createStreamServer } from '../../camera-device/src/streamServer.mjs';
import { createCalibration, saveCalibration } from '../src/visionCalibration.mjs';
import { runVision } from '../src/visionCli.mjs';

const codec = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
if (codec.error && codec.error.code !== 'ENOENT') throw codec.error;
const offline = codec.error?.code === 'ENOENT';
const goal = [2.35, 0.9];
const obstacle = [1.5, 0.9];
const ground = Buffer.alloc(320 * 180 * 3);
for (let i = 0; i < ground.length; i++) ground[i] = Math.floor(i / 960) % 40 < 20 ? 175 : 201;

function render({ x, y, yaw, black, blocked, lost }) {
  if (black) return Buffer.alloc(ground.length);
  const rgb = Buffer.from(ground);
  function square(cx, cy, r, color) {
    const u = Math.round(cx * 100), v = 179 - Math.round(cy * 100);
    for (let j = v - r; j <= v + r; j++) {
      for (let i = u - r; i <= u + r; i++) rgb.set(color, (j * 320 + i) * 3);
    }
  }
  if (blocked) square(...obstacle, 6, [40, 40, 40]);
  if (!lost) {
    const dx = 0.08 * Math.cos(yaw), dy = 0.08 * Math.sin(yaw);
    square(x + dx, y + dy, 3, [245, 12, 12]);
    square(x - dx, y - dy, 3, [12, 12, 245]);
  }
  return rgb;
}

async function scene(t, options = {}) {
  const token = randomUUID(), stopToken = randomUUID();
  const world = { x: 0.65, y: 0.9, yaw: 0, voltage: 11.1, ...options };
  const commands = [], decisions = [];
  let linear = 0, angular = 0, last = performance.now(), minDistance = Infinity;
  function integrate() {
    const now = performance.now(), dt = (now - last) / 1000;
    last = now;
    world.x += dt * linear * Math.cos(world.yaw + angular * dt / 2);
    world.y += dt * linear * Math.sin(world.yaw + angular * dt / 2);
    world.yaw += angular * dt;
    minDistance = Math.min(minDistance, Math.hypot(world.x - obstacle[0], world.y - obstacle[1]));
  }
  const rover = createServer((req, res) => {
    integrate();
    const url = new URL(req.url, 'http://localhost');
    assert.equal(url.pathname, '/js');
    const command = JSON.parse(url.searchParams.get('json'));
    commands.push({ ...command, at: performance.now() });
    if (command.T === 130) {
      if (world.noTelemetry) return res.writeHead(503).end();
      return res.end(JSON.stringify({ T: 1001, L: 0, R: 0, v: world.voltage }));
    }
    if (command.T === 13) {
      linear = command.X;
      angular = command.Z;
    } else {
      assert.deepEqual(command, { T: 1, L: 0, R: 0 });
      linear = angular = 0;
    }
    res.end('ok');
  });
  rover.listen(0, '127.0.0.1');
  await once(rover, 'listening');
  t.after(() => { rover.close(); rover.closeAllConnections(); });

  // Without system FFmpeg only the codec pair is injected, never the multipart or rover transports.
  const rasters = new Map();
  let encoder, sequence = 0;
  const camera = createStreamServer({
    port: 0, token, platform: 'linux', fps: 8, resolution: '320x180',
    spawnImpl() {
      if (!offline) {
        encoder = spawn('ffmpeg', ['-loglevel', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24',
          '-video_size', '320x180', '-i', 'pipe:0', '-threads', '1', '-q:v', '2', '-f', 'mjpeg',
          '-flush_packets', '1', 'pipe:1'], { stdio: ['pipe', 'pipe', 'inherit'] });
      } else {
        encoder = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(), kill() { queueMicrotask(() => encoder.emit('close')); },
        });
        queueMicrotask(() => encoder.emit('spawn'));
      }
      return encoder;
    },
  });
  await camera.start();
  const publish = () => {
    if (world.pause) return;
    integrate();
    const rgb = render(world);
    if (!offline) return encoder.stdin.write(rgb);
    const id = String(++sequence);
    rasters.set(id, rgb);
    rasters.delete(String(sequence - 4));
    encoder.stdout.write(Buffer.from(`\xff\xd8${id}\xff\xd9`, 'latin1'));
  };
  publish();
  const timer = setInterval(publish, 125);
  t.after(async () => { clearInterval(timer); await camera.stop(); });
  const calibration = createCalibration({
    points: [[0, 0], [319, 0], [319, 179], [0, 179]].map(([u, v]) => ({
      pixel: [u, v], ground: [u / 100, (179 - v) / 100],
    })),
    safePolygon: [[0, 0], [3.19, 0], [3.19, 1.79], [0, 1.79]],
    robotRadius: 0.14, backgroundRgb: [...ground],
  });
  const loop = await runVision({
    calibration, goal, dryRun: Boolean(options.dryRun), stopPort: 0, stopToken,
    baseUrl: `http://127.0.0.1:${rover.address().port}`,
    cameraPort: camera.port, cameraToken: options.badAuth ? randomUUID() : token,
    decodeJpeg: offline ? jpeg => rasters.get(jpeg.subarray(2, -2).toString()) : undefined,
    onDecision: event => decisions.push(event),
  });
  t.after(() => loop.stop());
  async function moving() {
    for (let i = 0; i < 200 && !commands.some(c => c.T === 13); i++) await sleep(10);
    assert.ok(commands.some(c => c.T === 13), JSON.stringify(decisions.at(-1)));
  }
  return { loop, camera, calibration, world, commands, decisions, moving, stopToken, token, distance: () => minDistance };
}

test(`authenticated MJPEG loop (${offline ? 'injected RGB codec' : 'real FFmpeg'})`, { timeout: 60000 }, async t => {
  for (const [fault, reason] of [['black', 'black_frame_estop'], ['badAuth', 'camera_auth_estop'],
    ['lost', 'pose_estop'], ['noTelemetry', 'telemetry_estop']]) {
    await t.test(fault, async t => {
      const { loop, commands } = await scene(t, { [fault]: true });
      const result = await loop.done;
      assert.equal(result.reason, reason);
      assert.equal(result.state, 'estop_latched');
      assert.equal(commands.some(c => c.T === 13), false);
      assert.equal(commands.at(-1).T, 1);
    });
  }
  await t.test('2D feedback detours around a visible unannotated obstacle, then settles', async t => {
    const s = await scene(t, { blocked: true });
    const result = await s.loop.done;
    assert.equal(result.state, 'arrived', JSON.stringify({ result, world: s.world, last: s.decisions.at(-1) }));
    assert.ok(s.distance() >= 0.14 + Math.SQRT2 * 0.065 + 0.25, `clearance: ${s.distance()}`);
    assert.ok(Math.hypot(s.world.x - goal[0], s.world.y - goal[1]) < 0.1);
    const motion = s.commands.filter(c => c.T !== 130);
    assert.equal(motion.at(-1).T, 1);
    assert.ok(motion.some(c => Math.abs(c.Z) > 0.1));
    for (const [i, c] of motion.entries()) {
      if (c.T !== 13) continue;
      assert.ok(c.X >= 0 && c.X <= 0.15 && Math.abs(c.Z) <= 0.8);
      assert.equal(motion[i + 1].T, 1);
      assert.ok(motion[i + 1].at - c.at < 350);
    }
    t.diagnostic(`min centre distance ${s.distance().toFixed(3)}m, ${motion.filter(c => c.T === 13).length} pulses`);
  });
  for (const [fault, reason] of [['disconnect', 'stream_estop'], ['pause', 'frame_timeout_estop'],
    ['voltage', 'battery_estop'], ['fence', 'fence_estop'], ['manual', 'manual_estop'], ['black', 'black_frame_estop']]) {
    await t.test(`moving: ${fault} latches and never re-arms`, async t => {
      const { loop, world, commands, moving, camera, stopToken } = await scene(t);
      await moving();
      const before = performance.now();
      if (fault === 'disconnect') camera.disconnect();
      else if (fault === 'voltage') world.voltage = 9.9;
      else if (fault === 'fence') world.x = 0.12;
      else if (fault === 'manual') {
        const url = `http://127.0.0.1:${loop.stopPort}/stop`;
        assert.equal((await fetch(url, { method: 'POST' })).status, 401);
        const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${stopToken}` } });
        assert.equal(response.status, 202);
      } else world[fault] = true;
      const result = await loop.done;
      assert.equal(result.state, 'estop_latched');
      assert.equal(result.reason, reason);
      assert.equal(commands.at(-1).T, 1);
      assert.ok(commands.at(-1).at >= before && commands.at(-1).at - before < 500);
      t.diagnostic(`T:1 after ${Math.round(commands.at(-1).at - before)}ms`);
      const count = commands.length;
      Object.assign(world, { voltage: 11.1, x: 0.65, black: false, pause: false });
      await sleep(150);
      assert.equal(commands.length, count);
    });
  }
  await t.test('dry-run reports a plan without contacting the rover', async t => {
    const { commands, decisions, loop, calibration, camera, token } = await scene(t, { dryRun: true });
    for (let i = 0; i < 200 && !decisions.length; i++) await sleep(10);
    assert.ok(decisions.some(d => d.velocity > 0 && d.pose.confidence > 0.7));
    await loop.stop();
    if (!offline) {
      const dir = await mkdtemp(join(tmpdir(), 'vision-cli-'));
      t.after(() => rm(dir, { recursive: true }));
      const file = join(dir, 'scene.json');
      await saveCalibration(calibration, file);
      const cli = fileURLToPath(new URL('../src/visionCli.mjs', import.meta.url));
      const child = spawn(process.execPath, [cli, '--dry-run', ...goal.map(String)], {
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ROVER_VISION_FILE: file,
          CAMERA_STREAM_TOKEN: token, CAMERA_STREAM_PORT: String(camera.port),
        },
        timeout: 5000,
      });
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('"velocity"')) camera.disconnect();
      });
      const [code] = await once(child, 'close');
      assert.equal(code, 1);
      assert.match(output, /"velocity":0\.15/);
      assert.match(output, /"reason":"stream_estop"/);
    }
    assert.deepEqual(commands, []);
  });
});
