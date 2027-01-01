import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStreamServer } from '../../camera-device/src/streamServer.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { loadCameraSources } from '../src/cameraSourceRegistry.mjs';
import { projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';
import { createScreenTargets } from '../src/screenTargets.mjs';
import { createSilentCamera } from '../src/silentCamera.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { createVisionRingBuffer } from '../src/visionBuffer.mjs';

const jpeg = Buffer.from([255, 216, 255, 224, 1, 255, 217]);
const lan = (n) => [10, 0, 0, n].join('.');
const lanUrl = `http://${lan(1)}:8080`;
const camera = { kind: 'camera', cameraDeviceId: 'rover' };
const tv = { ...camera, target: 'tv' };
const small = { ...camera, target: 'stackchan' };
const secondary = { ...camera, target: 'stage' };

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await delay(10);
  assert.ok(condition());
}

function child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(),
    kill(signal) { this.killed = true; queueMicrotask(() => this.emit('close', null, signal)); return true; },
  });
}

async function fixture(t) {
  const input = child();
  const token = randomUUID();
  const server = createStreamServer({ port: 0, platform: 'linux', token, spawnImpl() {
    queueMicrotask(() => input.emit('spawn'));
    return input;
  } });
  await server.start();
  t.after(() => server.stop());
  input.stdout.write(jpeg);
  const cameraSources = [
    { deviceId: 'lens', kind: 'camera', host: '127.0.0.1', streamPort: server.port, token, displayName: 'Front lens' },
    { deviceId: 'rover', kind: 'mobile_robot', mountedCameraId: 'lens', name: 'Cart' },
  ];
  const calls = [], children = [], shots = [];
  const homeAssistant = {
    state: 'playing', isEnabled: () => true,
    async listDevices() { return { ok: true, devices: [{ entityId: 'media_player.dlna', state: 'idle', name: 'DLNA' }] }; },
    async callService(domain, service, data) {
      assert.equal(domain, 'media_player');
      calls.push({ service, data });
      if (service === 'play_media') this.url = data.media_content_id;
      return { ok: true };
    },
    async getEntityState(player) {
      assert.equal(player, 'media_player.dlna');
      return { ok: true, entity: { state: this.state, attributes: { media_content_id: this.url } } };
    },
  };
  const stage = createStageHub();
  const viewer = Object.assign(new EventEmitter(), { readyState: 'open', sendJson() {} });
  stage.attachClient(viewer);
  const screenImage = { async showImage(args, render) {
    shots.push(render ? await render() : null);
    return { ok: true, displayed: !args.clear, cleared: !!args.clear, durationSec: args.durationSec };
  } };
  const options = { cameraSources, stage, screenImage, showImage: screenImage.showImage, homeAssistant, lanUrl,
    verifyDelayMs: 0, spawnImpl(bin, args, opts) {
      const proc = Object.assign(child(), { args, dir: opts.cwd, bin });
      children.push(proc);
      proc.stdin.once('data', data => {
        proc.frame = data;
        if (args.includes('hls')) {
          writeFileSync(join(proc.dir, 'index.m3u8'), '#EXTM3U\n#EXTINF:1,\nsegment0.ts\n');
          writeFileSync(join(proc.dir, 'segment0.ts'), 'segment');
        } else proc.stdout.write('transport');
      });
      queueMicrotask(() => proc.emit('spawn'));
      return proc;
    } };
  const screens = createScreenTargets(options);
  t.after(() => screens.close());
  return { ...options, ...screens, token, viewer, calls, children, shots, server, input };
}

test('explicit screens, unique online selection, robot aliases, ambiguity, privacy and address restrictions', async (t) => {
  const { cameraSources, push, server, calls, shots, token } = await fixture(t);
  for (const args of [camera, { ...small, url: 'https://example.org/' }, { ...small, refreshSec: 2 },
    { ...tv, durationSec: 14 }, { ...tv, refreshSec: 3 }, { ...secondary, streamFormat: 'hls' }]) {
    assert.equal((await push(args)).code, 'SCREEN_INVALID_PARAMS');
  }
  const [lens, robot] = cameraSources;
  lens.privacyMode = true;
  for (const args of [small, tv, secondary]) assert.equal((await push(args)).code, 'CAMERA_PRIVACY_BLOCKED');
  assert.equal(server.status().clients, 0);
  assert.deepEqual([calls, shots], [[], []]);
  lens.privacyMode = false;
  robot.privacyMode = true;
  assert.equal((await push(small)).code, 'CAMERA_PRIVACY_BLOCKED');
  robot.privacyMode = false;
  for (const cameraDeviceId of [undefined, 'Cart', 'Front lens', 'lens']) {
    assert.equal((await push({ ...small, cameraDeviceId })).cameraDeviceId, 'lens');
  }
  cameraSources.push({ ...lens, deviceId: 'side', kind: 'mobile_robot' });
  const ambiguous = await push({ target: 'stackchan', kind: 'camera' });
  assert.equal(ambiguous.code, 'CAMERA_AMBIGUOUS');
  assert.deepEqual(ambiguous.candidates.sort(), ['lens', 'side']);
  assert.ok(!JSON.stringify(ambiguous).includes(token));
  lens.online = false;
  assert.equal((await push(small)).code, 'CAMERA_OFFLINE');
  assert.equal((await push({ ...small, cameraDeviceId: 'missing' })).code, 'CAMERA_NOT_FOUND');
  assert.equal((await push({ target: 'stackchan', kind: 'camera' })).cameraDeviceId, 'side');
  lens.online = true;
  lens.host = 'example.org';
  assert.equal((await push(small)).code, 'CAMERA_STREAM_UNAVAILABLE');
});

test('StackChan renders the authenticated single frame; bounded refresh stops on clear, preemption and expiry', async (t) => {
  const { push, shots, interrupt } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  assert.equal((await push(small)).mode, 'snapshot');
  assert.deepEqual(shots[0], jpeg);
  for (const stop of [() => push({ target: 'stackchan', clear: true }), () => interrupt(), () => t.mock.timers.tick(6000)]) {
    assert.equal((await push({ ...small, refreshSec: 3, durationSec: 9 })).mode, 'snapshot_refresh');
    const count = shots.length;
    t.mock.timers.tick(3000);
    await until(() => shots.length > count);
    assert.deepEqual(shots.at(-1), jpeg);
    await stop();
    await until(() => shots.at(-1) === null);
    const end = shots.length;
    t.mock.timers.tick(120000);
    await delay(10);
    assert.equal(shots.length, end);
  }
});

test('gateway serves only authenticated Stage MJPEG, revokes the URL and releases the source on viewer loss', async (t) => {
  const { stage, cameraSources, viewer, server, token, input } = await fixture(t);
  const controlToken = randomUUID();
  const gateway = createStackChanGateway({ port: 0, logger: {}, lanPresenceProbe: false, cameraSources, stageHub: stage, controlToken });
  t.after(() => gateway.stop());
  const { port } = await gateway.start();
  const result = await gateway.screenPush(secondary);
  assert.equal(result.mode, 'live_mjpeg');
  assert.equal(result.durationSec, 300);
  const { url } = stage.getState();
  assert.match(url, /^\/stage\/camera-feed\/[a-f0-9]{48}\.mjpeg$/);
  assert.ok(!JSON.stringify(gateway.getStatus()).includes(url));
  const read = async (headers = {}) => {
    const req = http.get({ host: '127.0.0.1', port, path: url, headers, agent: false });
    return (await once(req, 'response'))[0];
  };
  assert.equal((await read()).statusCode, 401);
  const headers = { Authorization: `Bearer ${controlToken}` };
  const response = await read(headers);
  assert.match(response.headers['content-type'], /multipart\/x-mixed-replace/);
  assert.ok((await once(response, 'data'))[0].includes(jpeg));
  input.stdout.write(jpeg);
  assert.ok((await once(response, 'data'))[0].includes(jpeg));
  assert.ok(!JSON.stringify([result, stage.getState(), response.headers]).includes(token));
  viewer.emit('close');
  await until(() => server.status().clients === 0 && response.complete);
  assert.equal((await read(headers)).statusCode, 404);
  assert.equal(stage.getState().kind, 'idle');
});

function read(serve, url, remoteAddress = lan(2), headers = {}, method = 'GET') {
  const res = Object.assign(new EventEmitter(), {
    writeHead(status, fields) { Object.assign(this, { status, fields }); return this; },
    end(data) { this.data = data; }, write(data) { this.data = data; return true; },
  });
  serve({ method, url, socket: { remoteAddress }, headers: { host: new URL(lanUrl).host, ...headers } }, res);
  return res;
}

test('TV single HLS pipeline, restricted routes, playback proof, replacement, transport and manual takeover', async (t) => {
  const { push, calls, children, homeAssistant, token, serve, input, cameraSources } = await fixture(t);
  const cast = await push(tv);
  assert.equal(cast.mode, 'live_hls');
  assert.equal(cast.playbackVerified, true);
  assert.equal(cast.playerState, 'playing');
  assert.equal(projectConnectorCommandResult('screen_push', cast).mode, 'live_hls');
  const [encoder] = children;
  assert.equal(encoder.bin, 'ffmpeg');
  assert.deepEqual(encoder.frame, jpeg);
  if (process.platform !== 'win32') assert.equal(statSync(encoder.dir).mode & 0o777, 0o700);
  const url = new URL(homeAssistant.url).pathname;
  assert.match(url, /^\/tv-camera-stream\/[a-f0-9]{48}\/index\.m3u8$/);
  assert.ok(!JSON.stringify([calls, cast, encoder.args]).includes(token));
  assert.match(read(serve, url).data.toString(), /#EXTM3U/);
  assert.equal(read(serve, url.replace('index.m3u8', 'segment0.ts')).data.toString(), 'segment');
  assert.equal(read(serve, url, '203.0.113.6').status, 404);
  assert.equal(read(serve, url, lan(2), { forwarded: 'for=unknown' }).status, 404);
  assert.equal(read(serve, url + '?other').status, 404);
  assert.equal(read(serve, url.replace('index.m3u8', '../index.m3u8')).status, 404);
  homeAssistant.state = 'idle';
  cameraSources.push({ ...cameraSources[0], deviceId: 'rear' });
  const next = await push({ ...tv, streamFormat: 'mpegts', cameraDeviceId: 'rear' });
  assert.equal(next.mode, 'live_mpegts');
  assert.equal(next.playbackVerified, false);
  assert.equal(calls.at(-1).data.media_content_type, 'video/mp2t');
  assert.equal(encoder.killed, true);
  assert.equal(existsSync(encoder.dir), false);
  assert.equal(read(serve, url).status, 404);
  const response = read(serve, new URL(homeAssistant.url).pathname);
  children[1].stdout.write('live');
  assert.equal(response.data.toString(), 'live');
  input.stdout.write(jpeg);
  homeAssistant.url = 'other';
  const before = calls.length;
  assert.equal((await push({ target: 'tv', clear: true })).cleared, true);
  assert.equal(children[1].killed, true);
  assert.equal(calls.length, before);
});

test('TV release on clear, TTL, process loss and gateway close stops only our media and deletes segments', async (t) => {
  const { push, children, close, calls, server } = await fixture(t);
  for (const reason of ['clear', 'ttl', 'exit', 'shutdown']) {
    if (reason === 'ttl') t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal((await push({ ...tv, durationSec: 15 })).ok, true);
    const proc = children.at(-1);
    if (reason === 'ttl') { t.mock.timers.tick(15000); t.mock.timers.reset(); }
    if (reason === 'exit') proc.emit('close', 1);
    if (reason === 'clear') await push({ target: 'tv', clear: true });
    if (reason === 'shutdown') await close();
    await until(() => !existsSync(proc.dir) && calls.at(-1).service === 'media_stop' && !server.status().clients);
    if (reason !== 'exit') assert.equal(proc.killed, true);
  }
});

test('heartbeat metadata gates local registration and a single-frame source never claims a live feed', async (t) => {
  const { cameraSources, token, server, stage } = await fixture(t);
  const config = loadCameraSources({ STACKCHAN_CAMERA_SOURCES_JSON: JSON.stringify([
    { kind: 'camera', deviceId: 'lens', host: cameraSources[0].host, streamPort: server.port },
  ]), CAMERA_STREAM_TOKEN: token });
  const screens = createScreenTargets({ stage, cameraSources: config });
  t.after(() => screens.close());
  const results = [], commands = [];
  const sync = createHubDeviceSync({ gateway: { getStatus: () => ({ stage: stage.getState() }), screenPush: screens.push },
    hubUrl: 'https://hub.example', hostToken: randomUUID(), fetchImpl: async (_, { body }) => {
      const beat = JSON.parse(body);
      assert.ok(!body.includes(token));
      assert.ok(!beat.stage?.url);
      results.push(...(beat.commandResults || []));
      return { ok: true, json: async () => ({ commands: commands.splice(0) }) };
    } });
  t.after(() => sync.stop());
  const run = async sources => {
    const commandId = randomUUID();
    commands.push({ commandId, action: 'screen_push', payload: secondary, cameraSources: sources });
    await sync.beat();
    await until(() => results.some(r => r.commandId === commandId));
    return results.find(r => r.commandId === commandId);
  };
  const robot = { kind: 'mobile_robot', deviceId: 'rover', cameraDeviceId: 'lens' };
  const lens = { kind: 'camera', deviceId: 'lens', streaming: false };
  assert.equal((await run([robot])).code, 'CAMERA_NOT_FOUND');
  assert.equal((await run([robot, { ...lens, privacyMode: true }])).code, 'CAMERA_PRIVACY_BLOCKED');
  const result = await run([robot, lens]);
  assert.equal(result.mode, 'snapshot');
  assert.equal(result.cameraDeviceId, 'lens');
  assert.equal(server.status().clients, 0);
  assert.match(stage.getState().url, /^\/stage\/media\//);
});

test('built-in camera leases remain scoped to the selected device and release on Stage clear', async (t) => {
  const device = { id: 'built-in', conn: { readyState: 'open' }, mcpSupported: true };
  const devices = new Map([[device.id, device]]);
  const visionBuffer = createVisionRingBuffer();
  const controls = [];
  const silentCamera = createSilentCamera({ devices, visionBuffer, hardwareCtrl: {
    setCameraStream(args) { controls.push(args); return { deviceCount: 1 }; },
  } });
  const stage = createStageHub();
  stage.attachClient({ readyState: 'open', sendJson() {} });
  const screens = createScreenTargets({ devices, visionBuffer, silentCamera, stage, cameraSources: [] });
  t.after(() => screens.close());
  const ready = screens.push({ kind: 'camera', target: 'stage' });
  await until(() => controls.length);
  assert.equal(silentCamera.routeUpload(jpeg, { deviceId: device.id, isStreamFrame: true }), false);
  assert.equal((await ready).mode, 'live_mjpeg');
  await screens.push({ target: 'stage', kind: 'clear' });
  await until(() => controls.at(-1).enabled === false);
  assert.deepEqual(controls.map(c => c.deviceId), [device.id, device.id]);
});

test('switch during TV verification cannot revive old media; state mismatch and encoder failure stay unconfirmed', async (t) => {
  const { push, calls, children, homeAssistant, server, cameraSources } = await fixture(t);
  let resume;
  const state = homeAssistant.getEntityState.bind(homeAssistant);
  homeAssistant.getEntityState = async player => {
    if (!resume) await new Promise(resolve => { resume = resolve; });
    return state(player);
  };
  const first = push(tv);
  await until(() => resume);
  const replacement = await push(tv);
  resume();
  assert.equal((await first).ok, false);
  assert.equal(replacement.playbackVerified, true);
  assert.equal(children[0].killed, true);
  assert.equal(calls.at(-1).service, 'play_media');
  homeAssistant.getEntityState = async () => ({ ok: true, entity: { state: 'playing', attributes: { media_content_id: 'other' } } });
  const other = await push(tv);
  assert.equal(other.playbackVerified, false);
  assert.equal(other.displayed, false);
  await push({ target: 'tv', clear: true });
  const broken = createScreenTargets({ cameraSources: [{ kind: 'camera', deviceId: 'lens', host: '127.0.0.1',
    streamPort: server.port, token: randomUUID() }], lanUrl, homeAssistant });
  t.after(() => broken.close());
  assert.equal((await broken.push({ target: 'tv', kind: 'camera' })).code, 'CAMERA_STREAM_UNAVAILABLE');
  let dir;
  const missing = createScreenTargets({ cameraSources, lanUrl, homeAssistant, spawnImpl(_bin, _args, options) {
    dir = options.cwd;
    throw new Error('encoder unavailable');
  } });
  t.after(() => missing.close());
  const before = calls.length;
  assert.equal((await missing.push(tv)).code, 'TV_STREAM_FAILED');
  assert.equal(existsSync(dir), false);
  assert.equal(calls.length, before);
});
