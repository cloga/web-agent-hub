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

function fixture({ picture = PICTURE, frame = png(), online = true, buttons = [], entityStates = [],
  fetchFrame, adbError = false, miotError = false, denyKeywords = '' } = {}) {
  const requests = [];
  const uploads = [];
  const adbState = {
    entity_id: ADB, state: online ? 'idle' : 'unavailable',
    attributes: { adb_response: null, entity_picture: picture, friendly_name: 'Living room' },
  };
  const states = [adbState, ...buttons.map((entity_id) => ({ entity_id, state: 'unknown', attributes: {} })), ...entityStates];
  const homeAssistant = createHomeAssistantClient({
    baseUrl: 'http://ha.local:8123', token: 'ha-fixture', denyKeywords,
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
      if (target.pathname === '/api/services/button/press' || target.pathname === '/api/services/switch/turn_off') {
        return Response.json([], { status: miotError ? 503 : 200 });
      }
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

const TV = 'xiaomi_cn_mitv_living_room';
const SPEAKER = `switch.${TV}_is_on_p_8_1`;
const EXIT_SPEAKER = `button.${TV}_turn_mode_off_a_8_2`;
const MEDIA = `media_player.${TV}`;
const state = (entity_id, value) => ({ entity_id, state: value, attributes: {} });
const writes = (requests) => requests.filter(({ init }) => init.method === 'POST');

test('power_on uses acknowledged ADB WAKEUP 224, never POWER 26 or a fallback after a failed write', async () => {
  for (const adbError of [false, true]) {
    const { router, requests } = fixture({ adbError,
      entityStates: [state(SPEAKER, 'on'), state(EXIT_SPEAKER, 'unknown')] });
    const result = await router.remoteControl({ action: 'power_on' });
    assert.equal(result.ok, !adbError);
    assert.equal(result.route, 'ha_androidtv');
    assert.equal(result.entityId, ADB);
    assert.equal(result.repeat, 1);
    assert.equal(result.wakeupMethod, adbError ? undefined : 'adb_wakeup');
    assert.equal(result.code, adbError ? 'ADB_KEY_UNCONFIRMED' : undefined);
    assert.equal(writes(requests).length, 1);
    assert.match(JSON.parse(writes(requests)[0].init.body).command, /^input keyevent 224; printf /);
  }
});

test('power_on exits speaker mode with a stateless button, or the switch when no online button exists', async () => {
  for (const buttonState of ['unknown', '2026-12-31T00:00:00Z', 'unavailable', null]) {
    const entityStates = [state(SPEAKER, 'on'), state(MEDIA, 'off'),
      ...(buttonState ? [state(EXIT_SPEAKER, buttonState)] : [])];
    const { router, requests } = fixture({ online: false, entityStates });
    const result = await router.remoteControl({ action: 'power_on' });
    const button = buttonState && buttonState !== 'unavailable';
    assert.deepEqual(result, { ok: true, route: 'xiaomi_home', entityId: button ? EXIT_SPEAKER : SPEAKER,
      action: 'power_on', repeat: 1, wakeupMethod: 'exit_speaker_mode' });
    assert.equal(writes(requests).length, 1);
    assert.equal(writes(requests)[0].target.pathname, button ? '/api/services/button/press' : '/api/services/switch/turn_off');
    assert.deepEqual(JSON.parse(writes(requests)[0].init.body), { entity_id: result.entityId });
  }
  const failed = fixture({ online: false, miotError: true,
    entityStates: [state(SPEAKER, 'on'), state(EXIT_SPEAKER, 'unknown')] });
  const result = await failed.router.remoteControl({ action: 'power_on' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MIOT_KEY_UNCONFIRMED');
  assert.equal(result.wakeupMethod, undefined);
  assert.equal(writes(failed.requests).length, 1);
});

test('power_on is idempotent for online Xiaomi media players with speaker mode off', async () => {
  for (const value of ['on', 'idle', 'playing', 'paused']) {
    const { router, requests } = fixture({ online: false,
      entityStates: [state(MEDIA, value), state(SPEAKER, 'off'), state(EXIT_SPEAKER, 'unknown')] });
    assert.deepEqual(await router.remoteControl({ action: 'power_on' }), {
      ok: true, route: 'xiaomi_home', entityId: MEDIA, action: 'power_on', repeat: 1, wakeupMethod: 'already_on',
    });
    assert.equal(writes(requests).length, 0);
  }
});

test('power_on reports deep standby with a recovery hint and never presses an offline turn-on button', async () => {
  for (const entityStates of [[], [
    state(MEDIA, 'unavailable'), state(SPEAKER, 'unavailable'), state(EXIT_SPEAKER, 'unavailable'),
    state(`button.${TV}_turn_on_a_6_1`, 'unavailable'),
  ], [state(MEDIA, 'off'), state(SPEAKER, 'off'), state(EXIT_SPEAKER, 'unknown')]]) {
    const { router, requests } = fixture({ online: false, entityStates });
    const result = await router.remoteControl({ action: 'power_on' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TV_OFFLINE_DEEP_STANDBY');
    assert.match(result.error, /深待机断网/);
    assert.match(result.hint, /遥控器.*蓝牙.*音箱模式/);
    assert.equal(writes(requests).length, 0);
  }
});

test('power_on rejects repetitions, explicit invalid/offline ADB targets, ambiguous TVs and protected targets', async () => {
  const entityStates = [state(SPEAKER, 'on'), state(EXIT_SPEAKER, 'unknown'), state(MEDIA, 'off')];
  const invalid = fixture({ online: false, entityStates });
  for (const repeat of [2, 5, 0, 1.5, '1']) {
    assert.equal((await invalid.router.remoteControl({ action: 'power_on', repeat })).code, 'INVALID_TV_REPEAT');
  }
  assert.equal(invalid.requests.length, 0);
  for (const [adbEntityId, code] of [[ADB, 'NO_ADB_TARGET'], ['media_player.missing', 'NO_ADB_TARGET'],
    ['switch.invalid', 'INVALID_TV_ENTITY']]) {
    assert.equal((await invalid.router.remoteControl({ action: 'power_on', adbEntityId })).code, code);
  }
  assert.equal(writes(invalid.requests).length, 0);
  for (const [options, code] of [
    [{ online: false, entityStates: [...entityStates, state('media_player.xiaomi_cn_mitv_bedroom', 'unavailable')] }, 'AMBIGUOUS_TV_TARGET'],
    [{ online: true, entityStates: [{ ...state('media_player.adb_bedroom', 'idle'), attributes: { adb_response: '' } }] }, 'AMBIGUOUS_TV_TARGET'],
    [{ online: true, denyKeywords: ADB }, 'PROTECTED_ENTITY'],
    ...[SPEAKER, EXIT_SPEAKER, MEDIA].map((denyKeywords) =>
      [{ online: false, entityStates, denyKeywords }, 'PROTECTED_ENTITY']),
  ]) {
    const { router, requests } = fixture(options);
    assert.equal((await router.remoteControl({ action: 'power_on' })).code, code);
    assert.equal(writes(requests).length, 0);
  }
});
