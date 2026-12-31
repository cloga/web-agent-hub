import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { createHomeAssistantClient } from '../src/homeAssistant.mjs';
import { createTvScreenRemote } from '../src/tvScreenRemote.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';

const ADB = 'media_player.living_room';
const MIOT = 'button.xiaomi_cn_mitv_living_room';
const PICTURE = `/api/media_player_proxy/${ADB}?token=proxy-fixture&cache=hash`;
const LIMIT = 2 * 1024 * 1024;

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  chunk.writeUInt32BE((~crc) >>> 0, chunk.length - 4);
  return chunk;
}

function png({ black = false, width = 40, height = 24 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(stride * height);
  if (!black) for (let row = 0; row < height; row++) pixels[row * stride + 1] = 255;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels, { level: black ? 6 : 0 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function fixture({ picture = PICTURE, frame = png(), online = true, buttons = [], fetchFrame, adbError = false } = {}) {
  const requests = [];
  const uploads = [];
  const adbState = {
    entity_id: ADB, state: online ? 'idle' : 'unavailable',
    attributes: { adb_response: null, entity_picture: picture, friendly_name: 'Living room' },
  };
  const states = [adbState, ...buttons.map((entity_id) => ({ entity_id, state: 'unknown', attributes: {} }))];
  const homeAssistant = createHomeAssistantClient({
    baseUrl: 'http://ha.local:8123', token: 'ha-fixture',
    async fetchImpl(url, init) {
      const target = new URL(url);
      requests.push({ target, init });
      if (target.pathname === '/api/states') return Response.json(states);
      if (target.pathname === `/api/states/${ADB}`) return Response.json(adbState);
      if (target.pathname === '/api/services/androidtv/adb_command') {
        const { command } = JSON.parse(init.body);
        const receipt = command.match(/wah-tv:[\da-f-]+:/)?.[0];
        return Response.json({ service_response: { [ADB]: { adb_response: `${receipt}${adbError ? 1 : 0}` } } });
      }
      if (target.pathname === '/api/services/button/press') return Response.json([]);
      return fetchFrame ? fetchFrame(target, init) : new Response(frame);
    },
  });
  const router = createTvScreenRemote({
    homeAssistant,
    hubClient: { async uploadAttachment(sessionId, upload) {
      uploads.push({ sessionId, ...upload });
      return { attachmentId: 'tv_frame.png', url: '/api/attachments/owner/tv_frame.png' };
    } },
  });
  return { router, uploads, requests, frame };
}

test('TV capture reads only the configured HA picture and uploads exactly one session-scoped frame', async () => {
  const { router, uploads, requests, frame } = fixture();
  const result = await executeConnectorCommand('tv_capture_screen', { sessionId: 'session', adbEntityId: ADB }, {
    tvCaptureScreen: router.captureScreen,
  });
  assert.equal(result.ok, true);
  assert.equal(result.frameCount, 1);
  assert.equal(result.route, 'ha_androidtv');
  assert.equal(result.entityId, ADB);
  assert.equal(result.attachments[0].attachmentId, 'tv_frame.png');
  assert.deepEqual(uploads, [{
    sessionId: 'session', sessionScoped: true, filename: 'tv-screen.png', mime: 'image/png', buffer: frame,
  }]);
  const fetch = requests.at(-1);
  assert.equal(fetch.target.origin, 'http://ha.local:8123');
  assert.equal(fetch.init.headers.Authorization, 'Bearer ha-fixture');
  assert.equal(fetch.init.redirect, 'error');
  assert.ok(fetch.init.signal instanceof AbortSignal);
  assert.ok(!JSON.stringify(result).includes('proxy-fixture'));
  assert.deepEqual(projectConnectorCommandResult('tv_capture_screen', result), {
    route: 'ha_androidtv', entityId: ADB,
  });
});

test('TV capture gives real camera suggestions for offline, missing, tiny and black frames without uploading', async () => {
  const blackFrame = png({ black: true, width: 1280, height: 720 });
  assert.ok(blackFrame.length > 1500);
  for (const [options, code] of [
    [{ online: false }, 'NO_ADB_TARGET'],
    [{ picture: '' }, 'NO_SCREEN_PICTURE'],
    [{ frame: png({ black: true }) }, 'SUSPECTED_DRM_BLANK'],
    [{ frame: blackFrame }, 'SUSPECTED_DRM_BLANK'],
  ]) {
    const { router, uploads } = fixture(options);
    const result = await router.captureScreen({ sessionId: 'session' });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(result.frameCount, 0);
    assert.match(result.fallbackCameraHint, /device_take_photo/);
    assert.equal(result.suspectedDrmBlank, code === 'SUSPECTED_DRM_BLANK' ? true : undefined);
    assert.equal(uploads.length, 0);
    const projected = projectConnectorCommandResult('tv_capture_screen', { ...result, token: 'not-projectable' });
    assert.equal(projected.fallbackCameraHint, result.fallbackCameraHint);
    assert.equal(projected.suspectedDrmBlank, result.suspectedDrmBlank);
    assert.equal(projected.token, undefined);
  }
});

test('TV capture blocks external and rewritten paths, invalid magic, redirects and oversized streamed bodies', async () => {
  for (const picture of [
    'https://evil.example/api/camera_proxy/camera.tv',
    '//ha.local:8123/api/camera_proxy/camera.tv',
    '/api/camera_proxy/camera.tv/../../config',
    '/api/camera_proxy/camera.tv%2f..%2f..%2fconfig',
    '/api/media_player_proxy/media_player.not_the_requested_tv',
    '/api/services/androidtv/adb_command',
  ]) {
    const { router, requests } = fixture({ picture });
    assert.equal((await router.captureScreen({ sessionId: 'session' })).code, 'UNSAFE_SCREEN_PICTURE');
    assert.equal(requests.length, 2);
  }
  for (const [response, code] of [
    [() => new Response('not an image'), 'INVALID_SCREEN_IMAGE'],
    [() => new Response(null, { status: 302, headers: { location: 'http://elsewhere.local/' } }), 'SCREEN_FETCH_FAILED'],
    [() => new Response(null, { headers: { 'content-length': String(LIMIT + 1) } }), 'SCREEN_TOO_LARGE'],
    [() => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(LIMIT));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    } })), 'SCREEN_TOO_LARGE'],
  ]) {
    const { router, uploads } = fixture({ fetchFrame: response });
    assert.equal((await router.captureScreen({ sessionId: 'session' })).code, code);
    assert.equal(uploads.length, 0);
  }
});

test('TV remote sends only fixed ADB keycodes, reports unconfirmed execution and never falls back after a write', async () => {
  const opts = { buttons: [`${MIOT}_press_up_a_7_8`] };
  const { router, requests } = fixture(opts);
  const res = await executeConnectorCommand('tv_remote_control', { action: 'up', repeat: 3 }, { tvRemoteControl: router.remoteControl });
  assert.deepEqual(res, { ok: true, route: 'ha_androidtv', entityId: ADB, action: 'up', repeat: 3 });
  assert.match(JSON.parse(requests.at(-1).init.body).command, /^input keyevent 19 19 19; printf /);
  assert.equal(projectConnectorCommandResult('tv_remote_control', res).remoteAction, 'up');
  assert.equal((await router.remoteControl({ action: 'power_off' })).ok, true);
  assert.match(JSON.parse(requests.at(-1).init.body).command, /^input keyevent 223; printf /);
  const failed = fixture({ ...opts, adbError: true });
  assert.equal((await failed.router.remoteControl({ action: 'up' })).ok, false);
  assert.equal(failed.requests.some(({ target }) => target.pathname.includes('/button/')), false);
});

test('TV remote uses discovered Xiaomi buttons for fallback or speaker mode, and rejects unsupported or unsafe requests', async () => {
  const buttons = [`${MIOT}_press_up_a_7_8`, `${MIOT}_turn_mode_on_a_8_1`];
  const { router, requests } = fixture({ online: false, buttons });
  assert.equal((await router.remoteControl({ action: 'up', repeat: 2 })).route, 'xiaomi_home');
  const speaker = fixture({ buttons });
  assert.equal((await speaker.router.remoteControl({ action: 'speaker_mode_on' })).entityId, buttons[1]);
  assert.deepEqual(requests.filter(({ target }) => target.pathname === '/api/services/button/press')
    .map(({ init }) => JSON.parse(init.body)), [{ entity_id: buttons[0] }, { entity_id: buttons[0] }]);
  assert.match((await router.remoteControl({ action: 'next' })).hint, /ADB/);
  assert.equal((await router.remoteControl({ action: 'up', adbEntityId: ADB })).code, 'NO_ADB_TARGET');
  const before = requests.length;
  for (const args of [
    { action: 'up', repeat: 6 }, { action: 'up', repeat: '2' }, { action: 'home', repeat: 2 },
    { action: 'up; reboot' }, { action: 'constructor' }, { action: 'up', command: 'reboot' },
    { action: 'up', adbEntityId: 'switch.another_device' },
  ]) assert.equal((await router.remoteControl(args)).ok, false);
  assert.equal(requests.length, before);
});
