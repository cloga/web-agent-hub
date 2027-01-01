import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createCameraDeviceClient, loadCameraConfig } from '../src/index.mjs';
import { createFrameWriter, createStreamServer } from '../src/streamServer.mjs';

const jpeg = (id) => Buffer.from([0xff, 0xd8, id, 0xff, 0xd9]);
const token = randomUUID();
const bearer = { Authorization: `Bearer ${token}` };

function camera(t, overrides = {}) {
  const children = [];
  const beats = [];
  const photos = [];
  const commands = [];
  let singles = 0;
  const client = createCameraDeviceClient({
    hubUrl: 'https://hub.example.test', hostToken: token, platform: 'linux',
    deviceId: 'test-camera', defaultSessionId: 'bound', defaultMemberId: 'member',
    stream: { port: 0 },
    logger: { warn() {} },
    captureFrame: async () => {
      singles++;
      return { buffer: jpeg(90), size: 5, capturedAt: new Date().toISOString() };
    },
    spawnImpl(bin, args, options) {
      const child = Object.assign(new EventEmitter(), {
        bin, args, options, stdout: new PassThrough(), killed: false,
        kill(signal) {
          this.killed = true;
          queueMicrotask(() => this.emit('close', null, signal));
          return true;
        },
      });
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    fetchImpl: async (url, { body }) => {
      if (url.endsWith('/heartbeat')) {
        beats.push(JSON.parse(body));
        return { ok: true, json: async () => ({ ok: true, commands: commands.splice(0) }) };
      }
      assert.ok(url.endsWith('/attachments'));
      photos.push(Buffer.from(JSON.parse(body).dataBase64, 'base64'));
      return { ok: true, json: async () => ({ attachmentId: `photo-${photos.length}` }) };
    },
    ...overrides,
  });
  t.after(() => client.stop());
  async function command(action, payload) {
    commands.push({ commandId: `cmd-${beats.length}`, action, payload });
    const reply = await client.beat();
    assert.equal(reply.ok, true, reply.error);
    return reply.results[0].result;
  }
  const control = (action, params) => command('stream_control', { action, ...params });
  const port = () => client.getState().streamPort;
  const request = (path, headers = bearer) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: port(), path, headers, agent: false }, resolve).on('error', reject);
  });
  return { client, beats, commands, children, photos, command, control, request, singles: () => singles };
}

async function read(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('stream is opt-in and validates literal private IPv4, port, fps and dimensions', () => {
  const config = (env) => loadCameraConfig(env).stream;
  const defaults = config({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 18792);
  assert.equal(defaults.resolution, '640x360');
  assert.equal(defaults.fps, 5);
  assert.equal(config({ CAMERA_STREAM_FPS: '-2' }).fps, 1);
  assert.equal(config({ CAMERA_STREAM_FPS: '30' }).fps, 15);
  assert.equal(config({ CAMERA_STREAM_ENABLED: 'true' }).enabled, true);
  assert.equal(config({ HUB_HOST_TOKEN: token }).token, token);
  const privateNetworks = [[10, 0, 0, 0], [172, 16, 0, 0], [172, 31, 255, 255], [192, 168, 0, 0]];
  for (const host of ['localhost', '127.0.0.1', ...privateNetworks.map(octets => octets.join('.'))]) {
    assert.doesNotThrow(() => config({ CAMERA_STREAM_HOST: host }));
  }
  for (const host of ['0.0.0.0', '::', '::ffff:127.0.0.1', '127.1', '127.0.0.2', '172.15.255.255',
    '172.32.0.0', '192.0.2.1', '10.0.0.256', 'localhost.example', '010.0.0.1']) {
    assert.throws(() => config({ CAMERA_STREAM_HOST: host }), /host/i);
  }
  assert.throws(() => config({ CAMERA_STREAM_PORT: '18792oops' }), /port/i);
  assert.throws(() => config({ CAMERA_STREAM_RESOLUTION: '320x240,extra' }), /resolution/i);
  assert.throws(() => config({ CAMERA_STREAM_RESOLUTION: '99999x99999' }), /resolution/i);
});

test('every endpoint requires header-only auth, a dedicated token wins and session binding is optional', async (t) => {
  const other = randomUUID();
  const cam = camera(t, { hostToken: other, stream: { token, port: 0, host: 'localhost' } });
  assert.equal((await cam.control('start')).ok, true);
  for (const path of ['/health', '/frame.jpg', '/stream.mjpeg']) {
    for (const [url, headers, expected] of [
      [path, {}, 401], [path, { Authorization: `Bearer ${other}` }, 401],
      [path, { Authorization: 'Bearer wrong' }, 401], [path, { Authorization: `Basic ${token}` }, 401],
      [`${path}?token=${token}`, bearer, 400], [`${path}?access_token=${token}`, {}, 400],
      [path, { ...bearer, 'X-Hub-Session-Id': 'different' }, 403],
    ]) {
      const response = await cam.request(url, headers);
      assert.equal(response.statusCode, expected);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      response.resume();
    }
  }
  const health = await cam.request('/health', { ...bearer, 'X-Hub-Session-Id': 'bound' });
  assert.deepEqual(JSON.parse(await read(health)), {
    streaming: true, privacyMode: false, fps: 5, resolution: '640x360', clients: 0,
    frameSeq: 0, lastFrameAgeMs: null, hasActiveSession: true,
  });
  assert.equal((await cam.request('/frame.jpg')).statusCode, 503);
  assert.equal((await cam.command('capture_photo', {})).ok, false);
  assert.equal(cam.singles(), 0);
});

test('one safe ffmpeg pipe serves capped multipart viewers, split markers and the latest fresh frame', { timeout: 8000 }, async (t) => {
  let clock = 10000;
  const cam = camera(t, { now: () => clock });
  assert.equal((await cam.control('start', { fps: 7, resolution: '320x240' })).ok, true);
  assert.equal((await cam.control('start')).ok, true);
  assert.equal(cam.children.length, 1);
  const [{ bin, args, options, stdout }] = cam.children;
  assert.equal(bin, 'ffmpeg');
  assert.ok(!options.shell && !args.includes('-frames:v'));
  assert.match(args.join(' '), /-i \/dev\/video0 .*fps=7.*-f image2pipe -vcodec mjpeg/);
  const viewers = await Promise.all(Array.from({ length: 4 }, () => cam.request('/stream.mjpeg')));
  for (const viewer of viewers) {
    assert.equal(viewer.headers['content-type'], 'multipart/x-mixed-replace; boundary=frame');
  }
  assert.equal((await cam.request('/stream.mjpeg')).statusCode, 503);
  const received = viewers.map(async (viewer) => {
    let data = '';
    for await (const chunk of viewer) {
      data += chunk.toString('latin1');
      if (data.includes(jpeg(2).toString('latin1'))) break;
    }
    assert.match(data, /--frame\r\nContent-Type: image\/jpeg\r\nContent-Length: 5\r\n\r\n/);
    assert.ok(data.includes(jpeg(1).toString('latin1')));
  });
  stdout.write(Buffer.from([1, 0xff, 0xd8, 0, 0xff]));
  stdout.write(jpeg(1).subarray(1, -1));
  stdout.write(Buffer.concat([jpeg(1).subarray(-1), jpeg(2), Buffer.from([0xff, 0xd8])]));
  stdout.write(Buffer.alloc(8 * 1024 * 1024));
  stdout.write(Buffer.from([0xff, 0xd9]));
  await Promise.all(received);
  assert.deepEqual(await read(await cam.request('/frame.jpg')), jpeg(2));
  stdout.write(jpeg(3));
  assert.equal((await cam.control('status')).stream.frameSeq, 3);
  clock += 60000;
  assert.equal((await cam.request('/frame.jpg')).statusCode, 503);
  assert.equal((await cam.command('capture_photo', {})).ok, false);
  assert.equal(cam.singles(), 0);
});

test('a blocked viewer skips intermediate frames and sends just the newest on drain', () => {
  const response = new EventEmitter();
  const writes = [];
  response.write = (chunk) => { writes.push(chunk); return false; };
  let frameSeq = 1;
  const send = createFrameWriter(response, () => ({ frameSeq, buffer: jpeg(frameSeq) }));
  send();
  while (frameSeq < 50) { frameSeq++; send(); }
  assert.equal(writes.length, 1);
  assert.equal(response.listenerCount('drain'), 1);
  response.emit('drain');
  assert.equal(writes.length, 2);
  assert.ok(writes[1].includes(jpeg(50)));
  response.emit('drain');
  assert.equal(writes.length, 2);
});

test('photo bursts reuse the stream, privacy closes clients and clears state, stop restores single shots', { timeout: 8000 }, async (t) => {
  const cam = camera(t, { stream: { enabled: true, port: 0 } });
  await cam.client.beat();
  const [child] = cam.children;
  child.stdout.write(jpeg(1));
  const viewer = await cam.request('/stream.mjpeg');
  viewer.resume();
  const disconnected = new Promise((resolve) => viewer.once('close', resolve));
  const capture = cam.command('capture_photo', { maxFrames: 3 });
  setTimeout(() => child.stdout.write(jpeg(2)), 200);
  setTimeout(() => child.stdout.write(jpeg(3)), 750);
  assert.equal((await capture).frameCount, 3);
  assert.deepEqual(cam.photos, [jpeg(1), jpeg(2), jpeg(3)]);
  assert.equal(cam.singles(), 0);
  const { health } = cam.beats.at(-1);
  assert.equal(health.streaming, true);
  assert.equal(health.streamFps, 5);
  assert.equal(health.streamPath, '/stream.mjpeg');
  assert.ok(health.streamPort > 0);
  assert.doesNotMatch(JSON.stringify(health), /127\.0\.0\.1|token|bound/i);
  assert.equal((await cam.command('privacy_mode', { enabled: true })).ok, true);
  await disconnected;
  assert.equal(child.killed, true);
  child.stdout.write(jpeg(4));
  const { stream } = await cam.control('status');
  assert.equal((await cam.command('get_diagnostics', {})).stream.privacyMode, true);
  assert.equal(stream.streaming, false);
  assert.equal(stream.privacyMode, true);
  assert.equal(stream.clients, 0);
  assert.equal(stream.frameSeq, 0);
  assert.equal(stream.lastFrameAgeMs, null);
  assert.equal(cam.beats.at(-1).health.privacyMode, true);
  assert.equal(cam.beats.at(-1).commandResults[0].stream.privacyMode, true);
  assert.equal((await cam.command('privacy_mode', { enabled: 'false' })).ok, false);
  assert.equal((await cam.control('start')).ok, false);
  assert.equal((await cam.command('capture_photo', {})).ok, false);
  assert.equal(cam.singles(), 0);
  assert.equal((await cam.command('privacy_mode', { enabled: false })).ok, true);
  assert.equal(cam.children.length, 1);
  assert.equal((await cam.control('start')).ok, true);
  assert.equal((await cam.request('/frame.jpg')).statusCode, 503);
  assert.equal((await cam.control('stop')).ok, true);
  assert.equal(cam.children[1].killed, true);
  assert.equal((await cam.command('capture_photo', {})).ok, true);
  assert.equal(cam.singles(), 1);
});

test('failed input, child exit and device shutdown do not leave a stream or cached photo', async (t) => {
  await assert.rejects(createStreamServer({ port: 0 }).start(), /token required/i);
  assert.throws(() => createStreamServer({ host: '0.0.0.0', port: 0, token }), /host/i);
  const unsafe = camera(t, { source: '-invalid' });
  assert.equal((await unsafe.control('start')).ok, false);
  assert.equal(unsafe.children.length, 0);
  const cam = camera(t);
  assert.equal((await cam.control('start')).ok, true);
  cam.children[0].stdout.write(jpeg(8));
  cam.children[0].emit('close', 1);
  assert.equal((await cam.control('status')).stream.frameSeq, 0);
  assert.equal((await cam.control('start')).ok, true);
  cam.children[0].stdout.write(jpeg(9));
  assert.equal((await cam.control('status')).stream.frameSeq, 0);
  await cam.client.stop();
  assert.equal(cam.children[1].killed, true);
});

test('privacy wins over earlier capture requests in the same heartbeat', async (t) => {
  const cam = camera(t);
  cam.commands.push(
    { action: 'privacy_mode', payload: { enabled: false } },
    { action: 'capture_photo', payload: {} },
    { action: 'stream_control', payload: { action: 'start' } },
    { action: 'privacy_mode', payload: { enabled: true } },
  );
  const { results } = await cam.client.beat();
  assert.deepEqual(results.map(item => item.result.ok), [false, false, false, true]);
  assert.equal(cam.singles(), 0);
  assert.equal(cam.children.length, 0);
});

test('shutdown waits for a real synthetic child to close and releases the HTTP port', { timeout: 8000 }, async (t) => {
  let child;
  const cam = camera(t, {
    spawnImpl(_bin, _args, options) {
      child = spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.from([255,216,1,255,217])); setInterval(() => {}, 1000)'], options);
      return child;
    },
  });
  assert.equal((await cam.control('start')).ok, true);
  if (!cam.client.getState().stream.frameSeq) await once(child.stdout, 'data');
  assert.deepEqual(await read(await cam.request('/frame.jpg')), jpeg(1));
  const { streamPort } = cam.client.getState();
  await cam.client.stop();
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  const probe = http.createServer();
  probe.listen(streamPort, '127.0.0.1');
  await once(probe, 'listening');
  probe.close();
});
