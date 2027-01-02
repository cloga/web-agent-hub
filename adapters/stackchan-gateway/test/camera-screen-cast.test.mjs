import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createStreamServer } from '../../camera-device/src/streamServer.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { createCameraSourceRegistry, loadCameraSources } from '../src/cameraSourceRegistry.mjs';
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

async function fixture(t, token = randomUUID()) {
  const input = child();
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
  const screenImage = { interrupt() { shots.push(null); }, async showImage(args, render) {
    shots.push(render ? await render() : null);
    return { ok: true, displayed: !args.clear, cleared: !!args.clear, durationSec: args.durationSec };
  } };
  const options = { cameraSources, stage, screenImage, showImage: screenImage.showImage, homeAssistant, lanUrl,
    dlnaWakeEnabled: true, dlnaWakePackages: ['demo.renderer'],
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

function installers(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'camera-install-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, '.web-agent-hub');
  mkdirSync(config);
  const bash = process.platform === 'win32'
    ? join(process.env.ProgramW6432 || process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const file = name => join(config, `${name}.env`);
  const write = (name, env) => writeFileSync(file(name), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''));
  function install(name, ...args) {
    const script = fileURLToPath(new URL(`../../${name}/scripts/install-ubuntu-systemd.sh`, import.meta.url));
    const result = spawnSync(bash, ['-c', 'HOME="$PWD"; systemctl() { :; }; script=$1; shift; source "$script" "$@"', 'bash', script, ...args], {
      cwd, env: { ...process.env, USER: 'test', NODE_BIN: 'node' }, encoding: 'utf8', timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${name} installer failed`);
    if (process.platform !== 'win32') assert.equal(statSync(file(name)).mode & 0o777, 0o600);
    const env = parseEnv(readFileSync(file(name), 'utf8'));
    for (const [key, value] of Object.entries(env)) {
      if (key.endsWith('_TOKEN') && value) assert.ok(!(result.stdout + result.stderr).includes(value), `${key} logged`);
    }
    return env;
  }
  return { write, install };
}

test('rover and gateway installers share only a dedicated loopback token and respect opt-out', t => {
  const { install, write } = installers(t);
  const rover = install('rover-device');
  const token = rover.ROVER_LOCAL_CONTROL_TOKEN;
  assert.ok(token?.length >= 48 && token !== rover.HUB_HOST_TOKEN);
  assert.equal(rover.ROVER_LOCAL_CONTROL_HOST, '127.0.0.1');
  assert.equal(rover.ROVER_LOCAL_CONTROL_PORT, '18794');
  const host = randomUUID();
  write('rover-device', { ...rover, HUB_HOST_TOKEN: host, ROVER_LINEAR_CALIBRATION_SCALE: '1.4' });
  const again = install('rover-device');
  assert.ok(again.ROVER_LOCAL_CONTROL_TOKEN === token);
  assert.equal(again.ROVER_LINEAR_CALIBRATION_SCALE, '1.4');
  const gateway = install('stackchan-gateway', '--host-token', randomUUID(), '--lan-ip', '192.168.1.20');
  assert.equal(gateway.STACKCHAN_ROVER_CONTROL_URL, 'http://127.0.0.1:18794');
  assert.ok(gateway.ROVER_LOCAL_CONTROL_TOKEN === token && gateway.HUB_HOST_TOKEN !== host);
  assert.equal(install('rover-device').ROVER_LAN_URL, 'http://192.168.1.20:18790');
  assert.ok(install('stackchan-gateway').ROVER_LOCAL_CONTROL_TOKEN === token);
  write('rover-device', { ...again, ROVER_LOCAL_CONTROL_TOKEN: host });
  assert.ok(!install('stackchan-gateway').ROVER_LOCAL_CONTROL_TOKEN);
  assert.ok(install('rover-device').ROVER_LOCAL_CONTROL_TOKEN !== host);
  write('stackchan-gateway', { ...gateway, STACKCHAN_ROVER_CONTROL_URL: 'off' });
  assert.equal(install('stackchan-gateway').STACKCHAN_ROVER_CONTROL_URL, 'off');
});

test('camera installer keeps capture opt-in and preserves a dedicated token and stream settings', t => {
  const { install, write } = installers(t);
  const host = randomUUID();
  const initial = install('camera-device', '--host-token', host, '--device-id', 'lens');
  const token = initial.CAMERA_STREAM_TOKEN;
  assert.ok(token?.length >= 48 && token !== host);
  assert.deepEqual(['ENABLED', 'HOST', 'PORT', 'FPS', 'RESOLUTION'].map(k => initial[`CAMERA_STREAM_${k}`]),
    ['false', '127.0.0.1', '18792', '5', '640x360']);
  const custom = { ...initial, CAMERA_STREAM_ENABLED: 'true', CAMERA_STREAM_HOST: lan(4),
    CAMERA_STREAM_PORT: '19001', CAMERA_STREAM_FPS: '9', CAMERA_STREAM_RESOLUTION: '800x600' };
  write('camera-device', custom);
  const rerun = install('camera-device');
  for (const [key, value] of Object.entries(custom)) assert.ok(rerun[key] === value, `${key} changed`);
  write('camera-device', { ...custom, CAMERA_STREAM_TOKEN: host });
  const repaired = install('camera-device');
  assert.ok(repaired.CAMERA_STREAM_TOKEN?.length >= 48 && repaired.CAMERA_STREAM_TOKEN !== host);
  assert.ok(repaired.HUB_HOST_TOKEN === host);
});

test('gateway installer preserves mappings and opt-out, never imports a Hub token or invalid endpoint', t => {
  const { install, write } = installers(t);
  const cameraHost = randomUUID(), gatewayHost = randomUUID(), token = randomUUID();
  const local = { CAMERA_DEVICE_ID: 'lens', HUB_HOST_TOKEN: cameraHost, CAMERA_STREAM_TOKEN: token };
  const run = () => install('stackchan-gateway', '--lan-ip', lan(1));
  write('camera-device', local);
  const defaults = run();
  assert.deepEqual(JSON.parse(defaults.STACKCHAN_CAMERA_SOURCES_JSON), [
    { kind: 'camera', deviceId: 'lens', host: '127.0.0.1', streamPort: 18792, tokenEnv: 'CAMERA_STREAM_TOKEN' },
  ]);
  assert.ok(defaults.CAMERA_STREAM_TOKEN === token && defaults.HUB_HOST_TOKEN !== cameraHost);
  write('camera-device', { ...local, CAMERA_STREAM_TOKEN: randomUUID(), CAMERA_STREAM_PORT: '19100' });
  const rerun = run();
  assert.equal(rerun.STACKCHAN_CAMERA_SOURCES_JSON, defaults.STACKCHAN_CAMERA_SOURCES_JSON);
  assert.ok(rerun.CAMERA_STREAM_TOKEN === token);
  const manual = JSON.stringify([{ kind: 'camera', deviceId: 'other', host: lan(3), streamPort: 1234 }]);
  for (const mapping of [manual, '[]', '']) {
    const saved = randomUUID();
    write('stackchan-gateway', { STACKCHAN_CAMERA_SOURCES_JSON: mapping, CAMERA_STREAM_TOKEN: saved });
    const env = run();
    assert.equal(env.STACKCHAN_CAMERA_SOURCES_JSON || '', mapping);
    assert.ok(env.CAMERA_STREAM_TOKEN === saved);
  }
  write('stackchan-gateway', { HUB_HOST_TOKEN: gatewayHost });
  for (const invalid of [{ CAMERA_STREAM_TOKEN: '' }, { CAMERA_STREAM_TOKEN: cameraHost },
    { CAMERA_STREAM_TOKEN: gatewayHost }, { CAMERA_STREAM_HOST: 'example.org' }, { CAMERA_STREAM_HOST: '203.0.113.2' },
    { CAMERA_STREAM_PORT: '65536' }, { CAMERA_STREAM_PORT: '80junk' }]) {
    write('camera-device', { ...local, ...invalid });
    const env = run();
    assert.ok(!env.STACKCHAN_CAMERA_SOURCES_JSON && !env.CAMERA_STREAM_TOKEN);
    assert.ok(env.HUB_HOST_TOKEN === gatewayHost);
  }
  write('camera-device', { ...local, CAMERA_STREAM_HOST: lan(6), CAMERA_STREAM_PORT: '19100' });
  const [source] = loadCameraSources(run());
  assert.equal(source.host, lan(6));
  assert.equal(source.streamPort, 19100);
});

test('gateway installer appends isolated camera instances without replacing mappings or importing Hub credentials', t => {
  const { install, write } = installers(t);
  const run = () => install('stackchan-gateway', '--lan-ip', lan(1));
  const local = { CAMERA_DEVICE_ID: 'lens', CAMERA_STREAM_TOKEN: randomUUID() };
  const eye = { CAMERA_DEVICE_ID: 'eye', CAMERA_STREAM_PORT: '19006', CAMERA_STREAM_TOKEN: randomUUID(), HUB_HOST_TOKEN: randomUUID() };
  write('camera-device', local);
  const initial = run();
  write('camera-device-rover-eye', eye);
  write('camera-device-unsafe', { ...eye, CAMERA_DEVICE_ID: 'unsafe', CAMERA_STREAM_TOKEN: eye.HUB_HOST_TOKEN });
  write('camera-device-wan', { ...eye, CAMERA_DEVICE_ID: 'wan', CAMERA_STREAM_HOST: 'example.org' });
  const env = run();
  const rows = loadCameraSources(env);
  assert.deepEqual(rows.map(r => [r.deviceId, r.streamPort]), [['lens', 18792], ['eye', 19006]]);
  assert.ok(rows[0].token === local.CAMERA_STREAM_TOKEN && rows[1].token === eye.CAMERA_STREAM_TOKEN);
  assert.ok(!env.STACKCHAN_CAMERA_SOURCES_JSON.includes(eye.CAMERA_STREAM_TOKEN));
  assert.ok(env.HUB_HOST_TOKEN !== eye.HUB_HOST_TOKEN);
  const again = run();
  assert.equal(again.STACKCHAN_CAMERA_SOURCES_JSON, env.STACKCHAN_CAMERA_SOURCES_JSON);
  assert.ok(loadCameraSources(again)[1].token === eye.CAMERA_STREAM_TOKEN);
  write('stackchan-gateway', { ...initial, STACKCHAN_CAMERA_SOURCES_JSON: '[]' });
  assert.equal(run().STACKCHAN_CAMERA_SOURCES_JSON, '[]');
});

test('installed loopback mapping feeds distinct live camera frames through screen_push to TV', async t => {
  const { install, write } = installers(t);
  const env = install('camera-device', '--host-token', randomUUID(), '--device-id', 'lens');
  const { server, input, children, homeAssistant, spawnImpl } = await fixture(t, env.CAMERA_STREAM_TOKEN);
  write('camera-device', { ...env, CAMERA_STREAM_PORT: server.port });
  const gateway = install('stackchan-gateway', '--lan-ip', lan(1), '--host-token', randomUUID());
  const cameraSources = loadCameraSources(gateway);
  assert.equal(cameraSources.length, 1);
  const screens = createScreenTargets({ cameraSources, lanUrl, homeAssistant, spawnImpl, verifyDelayMs: 0 });
  t.after(() => screens.close());
  input.stdout.write(jpeg);
  const result = await screens.push({ ...tv, cameraDeviceId: 'lens' }, false, {
    sources: [{ deviceId: 'lens', kind: 'camera', online: true, streaming: true }],
  });
  assert.equal(result.mode, 'live_hls');
  assert.equal(result.playbackVerified, true);
  assert.equal(server.status().clients, 1);
  assert.deepEqual(children[0].frame, jpeg);
  const next = once(children[0].stdin, 'data', { signal: AbortSignal.timeout(3000) });
  const second = Buffer.from([255, 216, 255, 224, 2, 255, 217]);
  input.stdout.write(second);
  assert.deepEqual((await next)[0], second);
  await screens.close();
  await until(() => server.status().clients === 0);
});

test('camera registry logs only fixed failure causes and keeps the public error opaque', async t => {
  let status;
  const upstream = http.createServer((req, res) => {
    if (!status) return req.socket.destroy();
    res.writeHead(status, { Location: 'https://example.org/private' }).end('sensitive response');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const row = { kind: 'camera', deviceId: 'session-sensitive', streaming: true };
  const source = { ...row, host: '127.0.0.1', streamPort: upstream.address().port, token: randomUUID() };
  async function check(cameraSources, cause, live = true) {
    const warnings = [];
    const registry = createCameraSourceRegistry({ cameraSources, logger: { warn: (...args) => warnings.push(args) } });
    const resolved = registry.resolve(row.deviceId, { sources: [row] });
    await assert.rejects(resolved.open(live, new AbortController().signal), { message: 'CAMERA_STREAM_UNAVAILABLE' });
    assert.deepEqual(warnings, [[`[screen_push] CAMERA_STREAM_UNAVAILABLE cause=${cause}`]]);
  }
  await check([], 'unregistered_source');
  await check([{ ...source, token: undefined }], 'missing_or_invalid_token_or_endpoint');
  await check([{ ...source, host: 'example.org' }], 'missing_or_invalid_token_or_endpoint');
  for (status of [401, 403]) await check([source], 'upstream_auth_failed');
  status = 503;
  await check([source], 'upstream_stream_not_ready');
  await check([source], 'upstream_stream_not_ready', false);
  status = 0;
  await check([source], 'upstream_connect_or_timeout');
});

test('explicit screens, unique online selection, robot aliases, ambiguity, privacy and address restrictions', async (t) => {
  const { cameraSources, push, server, calls, shots, token } = await fixture(t);
  for (const args of [camera, { ...small, url: 'https://example.org/' }, { ...small, refreshSec: 2 },
    { ...small, renew: true }, { ...tv, renew: 'true' }, { ...tv, leaseOwner: 'task' }, { ...secondary, leaseId: 'internal' },
    { target: 'tv', clear: true, renew: false }, { ...secondary, renew: true, refreshSec: 3 },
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

test('slow first camera frame consumes the original deadline and never extends it on refresh', async t => {
  const { push, screenImage, shots, isActive } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const show = screenImage.showImage;
  screenImage.showImage = (...args) => {
    t.mock.timers.tick(4000);
    return show(...args);
  };
  assert.equal((await push({ ...small, refreshSec: 3, durationSec: 9 })).durationSec, 9);
  t.mock.timers.tick(4999);
  await delay(10);
  assert.deepEqual(shots, [jpeg]);
  t.mock.timers.tick(1);
  await delay(10);
  assert.deepEqual(shots, [jpeg, null]);
  assert.equal(isActive(), false);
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

test('DLNA wake defers camera access until rediscovery and respects clear and changed privacy', async t => {
  const { push, homeAssistant, cameraSources, calls, children } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { listDevices, callService } = homeAssistant;
  let asleep = true, launches = 0;
  homeAssistant.listDevices = async () => asleep
    ? { ok: true, devices: [{ entityId: 'media_player.adb', state: 'idle', isAdb: true }] }
    : listDevices();
  homeAssistant.callService = async (domain, service, data) => {
    if (service !== 'adb_command') return callService.call(homeAssistant, domain, service, data);
    launches++;
    const receipt = data.command.match(/wah-tv:[a-f0-9-]+:/)?.[0];
    return { ok: true, data: { service_response: { [data.entity_id]: { adb_response: `${receipt}0` } } } };
  };
  for (const action of ['clear', 'privacy', 'display']) {
    asleep = true;
    cameraSources[0].privacyMode = false;
    const pending = push(tv);
    await new Promise(setImmediate);
    assert.equal(children.length, 0);
    assert.equal(calls.length, 0);
    if (action === 'clear') assert.equal((await push({ target: 'tv', clear: true })).cleared, true);
    if (action === 'privacy') cameraSources[0].privacyMode = true;
    asleep = false;
    t.mock.timers.tick(900);
    const result = await pending;
    if (action === 'clear') assert.equal(result.ok, false);
    if (action === 'privacy') assert.equal(result.code, 'CAMERA_PRIVACY_BLOCKED');
    if (action === 'display') assert.equal(result.playbackVerified, true);
  }
  assert.equal(launches, 3);
  assert.equal(children.length, 1);
  assert.equal((await push({ target: 'tv', clear: true })).cleared, true);
  assert.deepEqual(calls.map(c => c.service), ['play_media', 'media_stop']);
});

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

test('renew TV live media past the original deadline with the same encoder, URL and bounded expiry', async t => {
  const { push, calls, children, homeAssistant, input, serve, server } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const renew = { ...tv, renew: true, durationSec: 15 };
  assert.equal((await push(renew)).code, 'CAMERA_CAST_NOT_ACTIVE');
  assert.equal((await push({ ...tv, durationSec: 15 })).mode, 'live_hls');
  const url = new URL(homeAssistant.url).pathname;
  const frame = async () => {
    const next = once(children[0].stdin, 'data', { signal: AbortSignal.timeout(2000) });
    input.stdout.write(jpeg);
    await next;
  };
  t.mock.timers.tick(6000);
  await frame();
  for (const patch of [{ cameraDeviceId: 'other' }, { playerEntityId: 'media_player.other' }]) {
    assert.equal((await push({ ...renew, ...patch })).code, 'CAMERA_CAST_NOT_ACTIVE');
  }
  assert.equal((await push({ ...renew, streamFormat: 'mpegts' })).code, 'SCREEN_INVALID_PARAMS');
  const result = await push({ ...renew, cameraDeviceId: 'lens' });
  assert.equal(result.renewed, true);
  assert.equal(projectConnectorCommandResult('screen_push', result).renewed, true);
  assert.equal(result.leaseId, undefined);
  assert.equal(result.playbackVerified, true);
  t.mock.timers.tick(6000);
  await frame();
  t.mock.timers.tick(6000);
  await frame();
  assert.equal(read(serve, url).status, 200);
  assert.equal(server.status().clients, 1);
  assert.equal(children.length, 1);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(3000);
  assert.equal(read(serve, url).status, 404);
  assert.equal(children[0].killed, true);
  await until(() => server.status().clients === 0 && calls.at(-1).service === 'media_stop');
  assert.equal((await push(renew)).code, 'CAMERA_CAST_NOT_ACTIVE');
});

test('Stage renewal keeps the attached MJPEG client and does not rebroadcast or postpone expiry indefinitely', async t => {
  const { stage, viewer, push, serveStage, server, input } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const renew = { ...secondary, durationSec: 5, renew: true };
  assert.equal((await push(renew)).code, 'CAMERA_CAST_NOT_ACTIVE');
  assert.equal((await push({ ...secondary, durationSec: 5 })).mode, 'live_mjpeg');
  const { url } = stage.getState();
  const client = read((req, res) => serveStage(req, res, url), url);
  let broadcasts = 0;
  viewer.sendJson = () => broadcasts++;
  t.mock.timers.tick(4000);
  assert.equal(stage.extendPreview('other', 5), false);
  assert.equal(stage.extendPreview(url, 1.5), false);
  const result = await push(renew);
  assert.equal(result.renewed, true);
  assert.equal(result.leaseId, undefined);
  t.mock.timers.tick(4999);
  assert.equal(broadcasts, 0);
  assert.equal(stage.getState().url, url);
  assert.equal(server.status().clients, 1);
  const next = Buffer.from([255, 216, 255, 224, 2, 255, 217]);
  input.stdout.write(next);
  await until(() => client.data?.includes(next));
  t.mock.timers.tick(1);
  assert.equal(stage.getState().kind, 'idle');
  assert.equal(client.data, undefined);
  await until(() => !server.status().clients);
});

test('TV renew retries a dropped transport once, verifies playback and never stops or reclaims foreign media', async t => {
  const { startLease, renewLease, push, homeAssistant, calls, children, serve } = await fixture(t);
  const lease = await startLease({ ...tv, streamFormat: 'mpegts', leaseOwner: 'mission' });
  const args = { target: 'tv', leaseOwner: 'mission', leaseId: lease.leaseId, durationSec: 60 };
  const url = homeAssistant.url;
  const client = read(serve, new URL(url).pathname);
  homeAssistant.state = 'idle';
  homeAssistant.url = undefined;
  const replay = await renewLease(args);
  assert.equal(replay.reconnected, true);
  assert.equal(replay.playbackVerified, false);
  assert.equal(replay.mode, 'live_mpegts');
  assert.equal((await renewLease(args)).reconnected, undefined);
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(homeAssistant.url, url);
  homeAssistant.state = 'playing';
  assert.equal((await push({ ...tv, renew: true })).playbackVerified, true);
  children[0].stdout.write('still-live');
  assert.equal(client.data.toString(), 'still-live');
  homeAssistant.state = 'paused';
  const play = homeAssistant.callService.bind(homeAssistant);
  homeAssistant.callService = async (...params) => {
    const sent = await play(...params);
    homeAssistant.state = 'playing';
    return sent;
  };
  assert.equal((await renewLease(args)).displayed, true);
  assert.equal(calls.length, 3);
  homeAssistant.state = 'idle';
  homeAssistant.url = 'foreign';
  assert.equal((await push({ ...tv, renew: true })).code, 'TV_CAST_PREEMPTED');
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, true);
  assert.equal(calls.length, 3);
  assert.equal((await renewLease(args)).code, 'CAMERA_CAST_NOT_ACTIVE');
});

test('TV expiry is rearmed before replay verification and a takeover during replay is not stopped', async t => {
  const { push, homeAssistant, cameraSources, calls, serve } = await fixture(t);
  cameraSources[0].snapshotOnly = true;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  assert.equal((await push({ ...tv, durationSec: 15 })).mode, 'snapshot');
  const path = new URL(homeAssistant.url).pathname;
  t.mock.timers.tick(14000);
  homeAssistant.state = 'idle';
  const play = homeAssistant.callService.bind(homeAssistant);
  homeAssistant.callService = async (...params) => {
    const sent = await play(...params);
    t.mock.timers.tick(2000);
    homeAssistant.url = 'foreign';
    return sent;
  };
  assert.equal((await push({ ...tv, renew: true })).code, 'TV_CAST_PREEMPTED');
  assert.deepEqual(calls.map(c => c.service), ['play_media', 'play_media']);
  assert.equal(read(serve, path).status, 404);
});

test('Stage and TV snapshot leases reject stale owners and cannot release a replacement', async t => {
  const { cameraSources, startLease, renewLease, releaseLease, isActive } = await fixture(t);
  cameraSources[0].snapshotOnly = true;
  for (const target of ['stage', 'tv']) {
    const args = { target, cameraDeviceId: 'rover', leaseOwner: 'task', durationSec: 30 };
    const first = await startLease(args);
    assert.match(first.leaseId, /^[a-f0-9]{24}$/);
    assert.equal(first.mode, 'snapshot');
    const next = await startLease(args);
    assert.notEqual(first.leaseId, next.leaseId);
    const match = { ...args, leaseId: next.leaseId };
    for (const stale of [{ ...match, leaseId: first.leaseId }, { ...match, leaseOwner: 'other' }]) {
      assert.equal((await renewLease(stale)).code, 'CAMERA_CAST_NOT_ACTIVE');
      assert.deepEqual(await releaseLease(stale), { ok: true, cleared: false });
    }
    assert.equal((await renewLease({ ...match, durationSec: 1801 })).code, 'SCREEN_INVALID_PARAMS');
    assert.equal((await renewLease(match)).leaseId, next.leaseId);
    assert.deepEqual(await releaseLease(match), { ok: true, cleared: true });
    assert.equal(isActive(), false);
    assert.deepEqual(await releaseLease(match), { ok: true, cleared: false });
  }
});

test('renewal uses current Hub scope and stops the original camera on privacy or offline changes', async t => {
  const { push, cameraSources, stage, server, calls, children } = await fixture(t);
  const sources = cameraSources.map(({ kind, deviceId, mountedCameraId }) => ({ kind, deviceId, mountedCameraId }));
  for (const request of [secondary, tv]) {
    for (const [index, patch, code] of [[0, { privacyMode: true }, 'CAMERA_PRIVACY_BLOCKED'], [1, { online: false }, 'CAMERA_OFFLINE']]) {
      assert.equal((await push(request, false, { sources })).ok, true);
      const latest = sources.map((row, i) => i === index ? { ...row, ...patch } : row);
      assert.equal((await push({ ...request, renew: true }, false, { sources: latest })).code, code);
      assert.equal((await push({ ...request, renew: true })).code, 'CAMERA_CAST_NOT_ACTIVE');
      assert.equal(stage.getState().kind, 'idle');
      if (request === tv) {
        assert.equal(children.at(-1).killed, true);
        assert.equal(calls.at(-1).service, 'media_stop');
      }
      await until(() => !server.status().clients);
    }
  }
});

for (const target of ['tv', 'stage']) {
  test(`${target} renewal through a camera or robot alias revokes a denied matching stream`, async t => {
    const { push, stage, server, calls, children, cameraSources, isActive } = await fixture(t);
    cameraSources[0].aliases = ['客厅摄像头'];
    cameraSources[1].aliases = ['小车'];
    const sources = cameraSources.map(({ kind, deviceId, mountedCameraId }) => ({ kind, deviceId, mountedCameraId }));
    for (const [start, selector, index, patch, code] of [
      [undefined, '客厅摄像头', 0, { privacyMode: true }, 'CAMERA_PRIVACY_BLOCKED'],
      ['lens', 'Front lens', 0, { online: false }, 'CAMERA_OFFLINE'],
      ['lens', 'rover', 1, { privacyMode: true }, 'CAMERA_PRIVACY_BLOCKED'],
      ['lens', '小车', 1, { online: false }, 'CAMERA_OFFLINE'],
      ['rover', '小车', 0, { online: false }, 'CAMERA_OFFLINE'],
      ['小车', 'lens', 1, { privacyMode: true }, 'CAMERA_PRIVACY_BLOCKED'],
    ]) {
      const request = { target, kind: 'camera', cameraDeviceId: start };
      const renew = { ...request, cameraDeviceId: selector, renew: true };
      assert.equal((await push(request, false, { sources })).ok, true);
      assert.equal((await push(renew, false, { sources })).renewed, true);
      const latest = sources.map((row, i) => i === index ? { ...row, ...patch } : row);
      const denied = await push(renew, false, { sources: latest });
      assert.equal(denied.code, code, `${start} -> ${selector}`);
      assert.equal(denied.cameraDeviceId, undefined);
      assert.equal(isActive(), false);
      if (target === 'tv') {
        assert.equal(children.at(-1).killed, true);
        assert.equal(calls.at(-1).service, 'media_stop');
      } else assert.equal(stage.getState().url, '');
      await until(() => !server.status().clients);
    }
  });

  test(`${target} denied selectors cannot stop unrelated casts or bypass lease ownership`, async t => {
    const { startLease, renewLease, cameraSources, isActive, calls } = await fixture(t);
    cameraSources.push({ kind: 'camera', deviceId: 'other', name: 'Back', privacyMode: true },
      { kind: 'mobile_robot', deviceId: 'other-robot', mountedCameraId: 'other', name: 'Cart', online: false });
    const lease = await startLease({ target, cameraDeviceId: 'lens', leaseOwner: 'task' });
    const match = { target, leaseId: lease.leaseId, leaseOwner: 'task', durationSec: 30 };
    cameraSources[1].privacyMode = true;
    for (const fields of [{ cameraDeviceId: 'Back' }, { cameraDeviceId: 'other-robot' }, { cameraDeviceId: 'Cart' },
      { cameraDeviceId: 'rover', leaseOwner: 'stale' }, { cameraDeviceId: 'rover', leaseId: 'stale' }]) {
      assert.deepEqual(await renewLease({ ...match, ...fields }), { ok: false, code: 'CAMERA_CAST_NOT_ACTIVE' });
    }
    assert.equal(isActive(), true);
    assert.equal(calls.length, target === 'tv' ? 1 : 0);
    assert.equal((await renewLease({ ...match, cameraDeviceId: 'lens' })).renewed, true);
    assert.deepEqual(await renewLease({ ...match, cameraDeviceId: 'rover' }), { ok: false, code: 'CAMERA_PRIVACY_BLOCKED' });
    assert.equal(isActive(), false);
  });
}

test('privacy changing during the TV state check prevents replay of the selected robot', async t => {
  const { push, cameraSources, homeAssistant, calls, isActive } = await fixture(t);
  assert.equal((await push({ ...tv, cameraDeviceId: 'lens' })).displayed, true);
  homeAssistant.state = 'idle';
  const state = homeAssistant.getEntityState.bind(homeAssistant);
  homeAssistant.getEntityState = player => {
    cameraSources[1].privacyMode = true;
    return state(player);
  };
  assert.equal((await push({ ...tv, cameraDeviceId: 'Cart', renew: true })).code, 'CAMERA_PRIVACY_BLOCKED');
  assert.deepEqual(calls.map(c => c.service), ['play_media', 'media_stop']);
  assert.equal(isActive(), false);
});

test('a failed DLNA reconnect revokes the renewed deadline instead of keeping a failed cast alive', async t => {
  const { push, homeAssistant, children, isActive } = await fixture(t);
  assert.equal((await push(tv)).displayed, true);
  homeAssistant.state = 'idle';
  const service = homeAssistant.callService.bind(homeAssistant);
  homeAssistant.callService = (...args) => args[1] === 'play_media' ? { ok: false } : service(...args);
  assert.equal((await push({ ...tv, renew: true, durationSec: 1800 })).code, 'TV_STREAM_FAILED');
  assert.equal(children[0].killed, true);
  assert.equal(isActive(), false);
});

test('a renewal waiting for TV state cannot replay over a replacement', async t => {
  const { push, calls, homeAssistant } = await fixture(t);
  await push(tv);
  const stale = Promise.withResolvers();
  const oldUrl = homeAssistant.url;
  const state = homeAssistant.getEntityState;
  homeAssistant.getEntityState = () => stale.promise;
  const pending = push({ ...tv, renew: true });
  homeAssistant.getEntityState = state;
  assert.equal((await push(tv)).displayed, true);
  stale.resolve({ ok: true, entity: { state: 'idle', attributes: { media_content_id: oldUrl } } });
  assert.equal((await pending).code, 'CAMERA_CAST_NOT_ACTIVE');
  assert.notEqual(homeAssistant.url, oldUrl);
  assert.deepEqual(calls.map(c => c.service), ['play_media', 'media_stop', 'play_media']);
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
