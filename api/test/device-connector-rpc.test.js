'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { recordDeviceHeartbeat } = require('../src/lib/deviceRegistry');
const { sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { sanitizeConnectorResultFields } = require('../src/lib/deviceConnectorSanitizer');
const { handleDownloadAttachment, handleUploadTvAttachment } = require('../src/functions/attachments');
const {
  handleGetDevices,
  handlePostDeviceCommand,
  handleGetDeviceCommandResult,
} = require('../src/functions/devices');

function makeRequest({ method = 'GET', url = 'https://hub.example.test/api/devices', headers = {}, params = {}, body = null } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    method,
    url,
    params,
    headers: { get: (name) => map.get(String(name || '').toLowerCase()) || null },
    async json() { return body; },
  };
}

function setupEnv(t) {
  const prev = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-session-secret-connectors';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'work-host': 'host-token-connectors', 'stackchan-dell-7400': 'sc-token' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner1', displayName: 'Owner', role: 'owner', allowedHosts: ['*'], passcode: '1111' },
    { memberId: 'family1', displayName: 'Family', role: 'family', allowedHosts: ['stackchan-dell-7400'], passcode: '2222' },
    { memberId: 'kid1', displayName: 'Kid', role: 'kid', allowedHosts: ['stackchan-dell-7400'], passcode: '3333' },
    { memberId: 'other1', displayName: 'Other', role: 'family', allowedHosts: ['other-host'], passcode: '4444' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    for (const k of ['HUB_SESSION_SECRET', 'HUB_HOST_TOKENS_JSON', 'HUB_MEMBERS_JSON']) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
  return store;
}

function cookieFor(memberId) {
  return `hub_session=${signSessionToken(memberId, process.env)}`;
}

test('weather_get validates readonly payloads and strips precise coordinates from weather and smart_home results', () => {
  assert.deepEqual(sanitizeCommandPayload('weather_get', {}), { ok: true, payload: { days: 3 } });
  assert.deepEqual(sanitizeCommandPayload('weather_get', { city: ' 北京\n\u0000 ', days: 5 }), { ok: true, payload: { city: '北京', days: 5 } });
  assert.equal(sanitizeCommandPayload('weather_get', { city: '北'.repeat(80) }).payload.city.length, 60);
  for (const input of [{ city: 2 }, { city: '\u0000' }, { days: 0 }, { days: 6 }, { days: 1.5 }, { days: '3' }, { latitude: 39.912345 }, { longitude: 116.412345 }, { token: 'secret' }]) {
    assert.equal(sanitizeCommandPayload('weather_get', input).ok, false, JSON.stringify(input));
  }
  const result = sanitizeConnectorResultFields('weather_get', {
    source: 'home_assistant+open_meteo', latitude: 39.912345, longitude: 116.412345,
    location: { city: '北京', label: '北京', source: 'home_assistant', isHome: true, latitude: 39.912345 },
    current: { condition: 'sunny', conditionZh: '晴', temperatureC: -6.7, humidityPct: 35, windSpeedKmh: 16.1, longitude: 116.412345 },
    forecast: [{ date: '2026-12-31', condition: 'snowy', conditionZh: '雪', tempMinC: -10, tempMaxC: -3.3, precipitationProbabilityPct: 20, token: 'secret' }],
    fetchedAt: '2026-12-31T00:00:00Z',
  });
  assert.equal(result.current.temperatureC, -6.7);
  assert.equal(result.forecast[0].precipitationProbabilityPct, 20);
  assert.equal(result.location.isHome, true);
  assert.doesNotMatch(JSON.stringify(result), /latitude|longitude|39\.912345|116\.412345|secret/);
  const weather = sanitizeConnectorResultFields('smart_home_list', { devices: [{
    entityId: 'weather.home', domain: 'weather', state: 'sunny', temperatureUnit: '°F',
    temperature: 20, temperatureC: -6.7, humidity: 35, targetTemperature: 20, latitude: 39.912345,
  }] }).devices[0];
  assert.equal(weather.temperatureC, -6.7);
  assert.equal(weather.temperatureUnit, '°F');
  assert.equal(weather.humidity, 35);
  assert.equal(Object.hasOwn(weather, 'targetTemperature'), false);
  assert.equal(Object.hasOwn(weather, 'latitude'), false);
});

test('member and session-bound host can dispatch weather_get and read back privacy-safe weather receipts', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, { hostId: 'stackchan-dell-7400', body: {
    deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', supportedCommands: ['weather_get'],
  } });
  await store.createSession({ sessionId: 'weather-session', memberId: 'family1', hostId: 'work-host', title: 'Weather' });
  for (const headers of [{ cookie: cookieFor('family1') }, { 'x-hub-host-id': 'work-host', 'x-hub-host-token': 'host-token-connectors' }]) {
    const command = await handlePostDeviceCommand(makeRequest({
      method: 'POST', headers, params: { deviceId: 'stackchan-dell-7400' },
      body: { sessionId: 'weather-session', action: 'weather_get', payload: { days: 3 } },
    }));
    assert.equal(command.status, 202);
    const commandId = command.jsonBody.command.commandId;
    await recordDeviceHeartbeat(store, { hostId: 'stackchan-dell-7400', body: {
      deviceId: 'stackchan-dell-7400', commandResults: [{
        commandId, action: 'weather_get', ok: true, source: 'home_assistant', latitude: 39.912345,
        location: { city: '北京', label: '北京', isHome: true, longitude: 116.412345 },
        current: { temperatureC: -6.7, conditionZh: '晴' }, forecast: [],
      }],
    } });
    const read = await handleGetDeviceCommandResult(makeRequest({
      headers, url: 'https://hub.example.test/api/devices?sessionId=weather-session',
      params: { deviceId: 'stackchan-dell-7400', commandId },
    }));
    assert.equal(read.status, 200);
    assert.equal(read.jsonBody.status, 'completed');
    assert.equal(read.jsonBody.result.current.temperatureC, -6.7);
    assert.doesNotMatch(JSON.stringify(read.jsonBody), /latitude|longitude|39\.912345|116\.412345/);
  }
  const inaccessible = await handlePostDeviceCommand(makeRequest({
    method: 'POST', headers: { cookie: cookieFor('other1') }, params: { deviceId: 'stackchan-dell-7400' },
    body: { action: 'weather_get', payload: {} },
  }));
  assert.equal(inaccessible.status, 403);
});

test('GET /api/devices allowlists bounded command identifiers and forgets capabilities on a legacy heartbeat', async (t) => {
  const store = setupEnv(t);
  const device = { deviceId: 'stackchan-dell-7400', role: 'relay', version: '0.4.0' };
  const valid = ['smart_home_list', 'tv_play_video', ...Array.from({ length: 70 }, (_, i) => `future_${i}`)];
  const list = () => handleGetDevices(makeRequest({ headers: { cookie: cookieFor('owner1') } }));
  const beat = (body) => recordDeviceHeartbeat(store, { hostId: device.deviceId, body: { ...device, ...body } });

  const heartbeat = await beat({
    supportedCommands: ['bad-command?', 'tv_play_video\n', ' with_space', '__proto__', 'a'.repeat(100), {}, 42, valid[0], ...valid],
  });
  assert.deepEqual(heartbeat.device.supportedCommands, valid.slice(0, 64));
  let { devices, relays } = (await list()).jsonBody;
  assert.deepEqual(devices[0].supportedCommands, valid.slice(0, 64));
  assert.deepEqual(relays[0].supportedCommands, valid.slice(0, 64));

  for (const body of [{ supportedCommands: 'tv_play_video' }, { supportedCommands: ['invalid!'] }, {}]) {
    await beat(body);
    ({ devices, relays } = (await list()).jsonBody);
    assert.equal(Object.hasOwn(devices[0], 'supportedCommands'), false);
    assert.equal(Object.hasOwn(relays[0], 'supportedCommands'), false);
  }
});

test('GET /api/devices reports the same connector target as dispatch, not the display relay or a legacy sibling', async (t) => {
  const store = setupEnv(t);
  const now = Date.now();
  const primary = {
    deviceId: 'stackchan', role: 'device', version: '0.3.0', supportedCommands: ['music_control'],
    connectedHardware: [{ id: 'primary-hw' }],
  };
  const relay = {
    deviceId: 'stackchan-dell-7400', role: 'relay', version: '0.4.0', supportedCommands: ['tv_play_video'],
    connectedHardware: [{ id: 'relay-hw' }],
  };
  await recordDeviceHeartbeat(store, { hostId: primary.deviceId, body: primary, now: now - 1000 });
  await recordDeviceHeartbeat(store, { hostId: relay.deviceId, body: relay, now });
  const headers = { cookie: cookieFor('owner1') };
  const list = () => handleGetDevices(makeRequest({ headers }));
  const command = await handlePostDeviceCommand(makeRequest({
    method: 'POST', headers, params: { deviceId: primary.deviceId },
    body: { action: 'tv_play_video', payload: { query: 'example' } },
  }));
  assert.equal(command.status, 202);
  assert.deepEqual(command.jsonBody.targetDeviceIds, [relay.deviceId]);
  let stackchan = (await list()).jsonBody.devices[0];
  assert.equal(stackchan.version, primary.version);
  assert.equal(stackchan.connectorGatewayVersion, relay.version);
  assert.deepEqual(stackchan.supportedCommands, relay.supportedCommands);

  await recordDeviceHeartbeat(store, { hostId: relay.deviceId, body: { ...relay, supportedCommands: undefined }, now });
  stackchan = (await list()).jsonBody.devices[0];
  assert.equal(Object.hasOwn(stackchan, 'supportedCommands'), false);
});

test('GET /api/devices preserves diagnostics.smartHome and diagnostics.netease without leaking secrets', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.10:18790',
      diagnostics: {
        smartHome: {
          configured: true,
          enabled: true,
          baseUrl: 'http://192.168.1.50:8123',
          denyKeywordsCount: 1,
          blockedDomains: ['update', 'hassio'],
          token: 'SECRET_TOKEN',
        },
        netease: {
          enabled: true,
          loggedIn: true,
          nickname: 'MusicFan',
          isVip: false,
          updatedAt: '2026-12-31T00:00:00.000Z',
          expiresHint: '已登录',
          cookie: 'SECRET_COOKIE',
        },
      },
    },
  });

  const res = await handleGetDevices(makeRequest({
    headers: { cookie: cookieFor('owner1', 'owner') },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.devices.length, 1);
  const diag = res.jsonBody.devices[0].diagnostics;
  assert.equal(diag.smartHome.enabled, true);
  assert.equal(diag.smartHome.baseUrl, 'http://192.168.1.50:8123');
  assert.equal(diag.smartHome.token, undefined);
  assert.equal(diag.netease.loggedIn, true);
  assert.equal(diag.netease.nickname, 'MusicFan');
  assert.equal(diag.netease.cookie, undefined);
});

test('POST /api/devices/{deviceId}/command supports member & host-token connector RPCs with ACL and result readback', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: { deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.10:18790' },
  });
  await store.createSession({
    sessionId: 's_connector_test',
    memberId: 'family1',
    hostId: 'work-host',
    title: 'Web Chat',
  });

  // 1. Member cookie can invoke netease_qr_start and read back sanitized QR result
  const qrCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('family1', 'family') },
    body: { action: 'netease_qr_start', payload: {} },
  }));
  assert.equal(qrCmd.status, 202);
  const qrCmdId = qrCmd.jsonBody.command.commandId;

  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      commandResults: [{
        commandId: qrCmdId,
        action: 'netease_qr_start',
        ok: true,
        key: 'qr-k-1',
        qrimg: 'data:image/png;base64,iVBORw0KGgo=',
        qrurl: 'https://music.163.com/login?codekey=qr-k-1',
        cookie: 'SHOULD_DROP',
      }],
    },
  });

  const qrRes = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: qrCmdId },
    headers: { cookie: cookieFor('family1', 'family') },
  }));
  assert.equal(qrRes.status, 200);
  assert.equal(qrRes.jsonBody.status, 'completed');
  assert.equal(qrRes.jsonBody.result.key, 'qr-k-1');
  assert.equal(qrRes.jsonBody.result.qrimg, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(qrRes.jsonBody.result.cookie, undefined);

  // 2. Host-token (Agent bridge) can invoke smart_home_control & music_control with sessionId
  const shCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: {
      sessionId: 's_connector_test',
      action: 'smart_home_control',
      payload: { entityId: 'light.living_room', action: 'turn_on', params: { brightnessPct: 80, token: 'DROP' } },
    },
  }));
  assert.equal(shCmd.status, 202);
  assert.deepEqual(shCmd.jsonBody.command.payload.params, { brightnessPct: 80 });

  const musicCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: { sessionId: 's_connector_test', action: 'music_control', payload: { action: 'play', query: '稻香' } },
  }));
  assert.equal(musicCmd.status, 202);
  assert.equal(musicCmd.jsonBody.command.payload.query, '稻香');

  // 3. Host-token is blocked from Netease QR auth mutations
  const hostQrBlocked = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: { sessionId: 's_connector_test', action: 'netease_qr_start', payload: {} },
  }));
  assert.equal(hostQrBlocked.status, 403);

  // 4. Member without host ACL is blocked (403)
  const aclBlocked = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('other1', 'family') },
    body: { action: 'smart_home_list', payload: {} },
  }));
  assert.equal(aclBlocked.status, 403);

  // 5. Kid role blocked from Netease auth mutations and restricted smart-home domains (lock)
  const kidLogout = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('kid1', 'kid') },
    body: { action: 'netease_logout', payload: {} },
  }));
  assert.equal(kidLogout.status, 403);

  const kidLock = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('kid1', 'kid') },
    body: { action: 'smart_home_control', payload: { entityId: 'lock.front_door', action: 'unlock' } },
  }));
  assert.equal(kidLock.status, 403);

  // Kid query-only payload without explicit safe domain/entityId MUST fail closed (403)
  const kidQueryBypass = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('kid1', 'kid') },
    body: { action: 'smart_home_control', payload: { query: 'lock.front_door', action: 'unlock' } },
  }));
  assert.equal(kidQueryBypass.status, 403);

  // 6. Kid role allowed for normal light control
  const kidLight = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('kid1', 'kid') },
    body: { action: 'smart_home_control', payload: { entityId: 'light.bedroom', action: 'turn_on' } },
  }));
  assert.equal(kidLight.status, 202);

  // 7. Invalid payloads return 400
  const badMusic = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'music_control', payload: { action: 'explode' } },
  }));
  assert.equal(badMusic.status, 400);

  const badQrCheck = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'netease_qr_check', payload: {} },
  }));
  assert.equal(badQrCheck.status, 400);
});

test('smart_home_control and smart_home_list round-trip real 121/123-character Xiaomi button IDs', async () => {
  const { sanitizeConnectorCommandPayload, sanitizeConnectorResultFields } = require('../src/lib/deviceConnectorSanitizer');
  const { projectConnectorCommandResult } = await import('../../adapters/stackchan-gateway/src/hubConnectorCommands.mjs');
  const { createHomeAssistantClient } = await import('../../adapters/stackchan-gateway/src/homeAssistant.mjs');
  const ids = [
    'button.xiaomi_cn_mitv_f13b3c2d836739cd5174a29222052cda_fd3e32ae060748f39c33a17e53e1ab98_mitv5proh1_press_volume_up_a_7_12',
    'button.xiaomi_cn_mitv_f13b3c2d836739cd5174a29222052cda_fd3e32ae060748f39c33a17e53e1ab98_mitv5proh1_press_volume_down_a_7_11',
  ];
  assert.deepEqual(ids.map((id) => id.length), [121, 123]);
  const states = ids.map((entity_id) => ({ entity_id, state: 'unknown', attributes: {} }));
  const pressed = [];
  const ha = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123', token: 'fixture-only',
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url);
      const data = pathname === '/api/states' ? states : states.find((s) => pathname === `/api/states/${s.entity_id}`);
      if (data) return { ok: true, text: async () => JSON.stringify(data) };
      assert.equal(pathname, '/api/services/button/press');
      pressed.push(JSON.parse(init.body).entity_id);
      return { ok: true, text: async () => '[]' };
    },
  });
  const listed = sanitizeConnectorResultFields('smart_home_list', {
    ...projectConnectorCommandResult('smart_home_list', await ha.listDevices({ domain: 'button' })),
  });
  for (const [index, device] of listed.devices.entries()) {
    assert.equal(device.entityId, ids[index]);
    const ctrl = sanitizeConnectorCommandPayload('smart_home_control', {}, { entityId: device.entityId, action: 'press' });
    assert.equal(ctrl.ok, true);
    const result = await ha.controlDevice(ctrl.payload);
    assert.equal(result.ok, true);
    assert.equal(sanitizeConnectorResultFields('smart_home_control', projectConnectorCommandResult('smart_home_control', result)).entityId, ids[index]);
  }
  assert.deepEqual(pressed, ids);
});

test('HA entity IDs preserve 255 characters across API/TV projections and fallback metadata stays bounded', async () => {
  const { sanitizeConnectorCommandPayload: payload, sanitizeConnectorResultFields: fields, isKidBlockedSmartHomeControl } = require('../src/lib/deviceConnectorSanitizer');
  const { projectConnectorCommandResult: project } = await import('../../adapters/stackchan-gateway/src/hubConnectorCommands.mjs');
  const { normalizeTvEntityOverrides } = await import('../../adapters/stackchan-gateway/src/tvPlaybackShared.mjs');
  const id = `media_player.${'a'.repeat(242)}`;
  assert.equal(payload('smart_home_control', {}, { entityId: id, action: 'volume_up' }).payload.entityId, id);
  assert.equal(fields('smart_home_list', { devices: [{ entityId: id }] }).devices[0].entityId, id);
  for (const key of ['playerEntityId', 'adbEntityId']) {
    assert.equal(payload('tv_play_video', {}, { app: 'xiaomi', [key]: id }).payload[key], id);
    assert.equal(payload('music_control', {}, { output: 'tv', [key]: id }).payload[key], id);
    assert.equal(payload('music_control', {}, { output: 'tv', [key]: `${id}a` }).ok, false);
    assert.equal(normalizeTvEntityOverrides({ [key]: id })[key], id);
    assert.ok(normalizeTvEntityOverrides({ [key]: `${id}a` }).error);
  }
  for (const action of ['smart_home_control', 'tv_play_video', 'music_control']) {
    assert.equal(fields(action, project(action, { entityId: id })).entityId, id);
  }
  assert.equal(isKidBlockedSmartHomeControl({ entityId: `lock.${'a'.repeat(250)}` }), true);
  assert.equal(isKidBlockedSmartHomeControl({ entityId: id }), false);
  const originalEntityId = `media_player.${'b'.repeat(242)}`;
  const result = fields('smart_home_control', project('smart_home_control', {
    entityId: id, originalEntityId, route: 'adb_volume_fallback', params: { keyevent: 24, steps: 5, token: 'DROP' }, token: 'DROP',
  }));
  assert.deepEqual(result, { entityId: id, originalEntityId, route: 'adb_volume_fallback', params: { keyevent: 24, steps: 5 } });
  assert.equal(fields('smart_home_control', { route: 'arbitrary', token: 'DROP' }).route, undefined);
});

test('GET /api/devices preserves diagnostics.musicAssistant & diagnostics.ytdlp and supports music_assistant_* RPCs + music_control.source', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.10:18790',
      diagnostics: {
        musicAssistant: {
          configured: true,
          enabled: true,
          baseUrl: 'http://127.0.0.1:8095',
          token: 'SECRET_MA_TOKEN',
        },
        ytdlp: {
          enabled: true,
          available: true,
          bin: 'yt-dlp',
        },
      },
    },
  });
  await store.createSession({
    sessionId: 's_ma_test',
    memberId: 'family1',
    hostId: 'work-host',
    title: 'Web Chat',
  });

  const devRes = await handleGetDevices(makeRequest({
    headers: { cookie: cookieFor('owner1', 'owner') },
  }));
  assert.equal(devRes.status, 200);
  const diag = devRes.jsonBody.devices[0].diagnostics;
  assert.equal(diag.musicAssistant.enabled, true);
  assert.equal(diag.musicAssistant.baseUrl, 'http://127.0.0.1:8095');
  assert.equal(diag.musicAssistant.token, undefined);
  assert.equal(diag.ytdlp.enabled, true);
  assert.equal(diag.ytdlp.available, true);

  // music_control accepts source='bilibili' and rejects invalid source
  const biliCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: { sessionId: 's_ma_test', action: 'music_control', payload: { action: 'play', query: '稻香', source: 'bilibili' } },
  }));
  assert.equal(biliCmd.status, 202);
  assert.equal(biliCmd.jsonBody.command.payload.source, 'bilibili');

  const badSource = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'music_control', payload: { action: 'play', query: '稻香', source: 'pirate' } },
  }));
  assert.equal(badSource.status, 400);

  const tvPayload = {
    action: 'play', source: 'xiaomi_tv', output: 'tv', query: '稻香', speakerMode: false,
    tvApp: 'xiaomi', adbEntityId: `media_player.living_adb_${'a'.repeat(145)}`,
  };
  const musicCommand = (payload) => handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'music_control', payload },
  }));
  const tvCmd = await musicCommand(tvPayload);
  assert.equal(tvCmd.status, 202);
  assert.deepEqual(tvCmd.jsonBody.command.payload, { ...tvPayload, source: 'tv' });
  const dlnaPayload = { action: 'play', output: 'tv', query: '稻香', playerEntityId: 'media_player.living_dlna' };
  const dlnaCmd = await musicCommand(dlnaPayload);
  assert.equal(dlnaCmd.status, 202);
  assert.deepEqual(dlnaCmd.jsonBody.command.payload, dlnaPayload);
  for (const invalid of [
    { output: 'all' }, { speakerMode: 'false' }, { tvApp: 'constructor' }, { adbEntityId: 'media_player.a,media_player.b' },
    { adbEntityId: ' ' }, { adbEntityId: `media_player.${'a'.repeat(243)}` },
  ]) {
    assert.equal((await musicCommand({ ...tvPayload, ...invalid })).status, 400);
  }
  assert.equal((await musicCommand({ action: 'play', output: 'stackchan', source: 'xiaomi' })).status, 400);
  for (const name of ['tvApp', 'playerEntityId', 'adbEntityId', 'speakerMode']) {
    const settings = { [name]: tvPayload[name] ?? dlnaPayload[name] };
    assert.equal((await musicCommand({ action: 'play', output: 'stackchan', ...settings })).status, 400);
    if (name !== 'speakerMode') assert.equal((await musicCommand({ action: 'play', ...settings })).status, 400);
  }
  assert.equal((await musicCommand({ action: 'status', speakerMode: false })).status, 202);
  assert.equal((await musicCommand({ action: 'play', source: 'xiaomi', tvApp: 'xiaomi' })).status, 202);

  // All 4 music_assistant_* RPCs + result sanitization
  const maStatusCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('family1', 'family') },
    body: { action: 'music_assistant_status', payload: {} },
  }));
  assert.equal(maStatusCmd.status, 202);

  const maPlayersCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('family1', 'family') },
    body: { action: 'music_assistant_players', payload: {} },
  }));
  assert.equal(maPlayersCmd.status, 202);

  const maPlayCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: { sessionId: 's_ma_test', action: 'music_assistant_play', payload: { query: '晴天', playerId: 'ma_living' } },
  }));
  assert.equal(maPlayCmd.status, 202);

  const maCtrlCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('family1', 'family') },
    body: { action: 'music_assistant_control', payload: { playerId: 'ma_living', action: 'pause' } },
  }));
  assert.equal(maCtrlCmd.status, 202);

  // Validation failures return 400
  const badMaPlay = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'music_assistant_play', payload: {} },
  }));
  assert.equal(badMaPlay.status, 400);

  const badMaCtrl = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'music_assistant_control', payload: { playerId: 'ma_living', action: 'explode' } },
  }));
  assert.equal(badMaCtrl.status, 400);

  // Result readback sanitization
  const playersCmdId = maPlayersCmd.jsonBody.command.commandId;
  const playCmdId = maPlayCmd.jsonBody.command.commandId;
  const tvCmdId = tvCmd.jsonBody.command.commandId;
  const tvState = {
    state: 'awaiting_selection', active: true, route: 'adb', entityId: tvPayload.adbEntityId,
    track: { kind: 'tv', name: '稻香', source: 'tv' }, speakerMode: false, lastError: null,
  };
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      commandResults: [
        {
          commandId: tvCmdId, action: 'music_control', ok: true, output: 'tv', activeOutput: 'tv',
          ...tvState, tv: { ...tvState, token: 'DROP' }, manualStepHint: '请用遥控器选歌', searchSupported: true,
        },
        {
          commandId: playersCmdId,
          action: 'music_assistant_players',
          ok: true,
          players: [{ playerId: 'ma_living', name: '客厅音箱', state: 'idle', available: true, volume: 45, token: 'DROP' }],
        },
        {
          commandId: playCmdId,
          action: 'music_assistant_play',
          ok: true,
          playerId: 'ma_living',
          playerName: '客厅音箱',
          trackName: '晴天 - 周杰伦',
          uri: 'spotify://track/123',
        },
      ],
    },
  });

  const musicRes = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: tvCmdId },
    headers: { cookie: cookieFor('owner1', 'owner') },
  }));
  assert.equal(musicRes.status, 200);
  assert.equal(musicRes.jsonBody.result.state, 'awaiting_selection');
  assert.equal(musicRes.jsonBody.result.activeOutput, 'tv');
  assert.equal(musicRes.jsonBody.result.speakerMode, false);
  assert.equal(musicRes.jsonBody.result.manualStepHint, '请用遥控器选歌');
  assert.deepEqual(musicRes.jsonBody.result.tv, tvState);

  const playersRes = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: playersCmdId },
    headers: { cookie: cookieFor('family1', 'family') },
  }));
  assert.equal(playersRes.status, 200);
  assert.equal(playersRes.jsonBody.result.players[0].playerId, 'ma_living');
  assert.equal(playersRes.jsonBody.result.players[0].token, undefined);

  const playRes = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: playCmdId },
    headers: { cookie: cookieFor('family1', 'family') },
  }));
  assert.equal(playRes.status, 200);
  assert.equal(playRes.jsonBody.result.uri, 'spotify://track/123');
});

describe('TV screen and remote connector RPCs', () => {
  test('TV capture grant, upload, receipt and downloads are restricted to the originating session', async (t) => {
    const store = setupEnv(t);
    const sessionId = 's_tv_private';
    const deviceId = 'stackchan-dell-7400';
    const host = { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' };
    const gateway = { 'x-hub-host-token': 'sc-token', 'x-hub-host-id': deviceId };
    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
    for (const sid of [sessionId, 's_same_owner']) {
      await store.createSession({ sessionId: sid, hostId: 'work-host', memberId: 'family1' });
    }
    await recordDeviceHeartbeat(store, { hostId: deviceId, body: { deviceId, kind: 'stackchan', role: 'relay' } });
    const upload = (sid) => handleUploadTvAttachment(makeRequest({
      method: 'POST', headers: gateway, params: { sessionId: sid },
      body: { filename: 'tv-screen.jpg', mime: 'image/jpeg', dataBase64: frame.toString('base64') },
    }));
    const dispatch = (payload, headers = host) => handlePostDeviceCommand(makeRequest({
      method: 'POST', headers, params: { deviceId }, body: { action: 'tv_capture_screen', sessionId, payload },
    }));
    assert.equal((await upload(sessionId)).status, 403);
    assert.equal((await dispatch({ sessionId: 's_same_owner' })).status, 403);
    assert.equal((await dispatch({}, { cookie: cookieFor('kid1') })).status, 403);
    assert.equal((await dispatch({ entity_picture: '/api/camera_proxy/camera.tv' })).status, 400);
    const dispatched = await dispatch({ adbEntityId: 'media_player.living_room' });
    assert.equal(dispatched.status, 202);
    assert.deepEqual(dispatched.jsonBody.command.payload, { sessionId, adbEntityId: 'media_player.living_room' });
    assert.equal((await upload('s_same_owner')).status, 403);
    const uploaded = await upload(sessionId);
    assert.equal(uploaded.status, 201);
    assert.match(uploaded.jsonBody.attachmentId, /^tv_/);
    const { commandId } = dispatched.jsonBody.command;
    const read = (sid, headers = host) => handleGetDeviceCommandResult(makeRequest({
      headers, params: { deviceId, commandId }, url: `https://hub.example.test/api/devices/${deviceId}/commands/${commandId}?sessionId=${sid}`,
    }));
    await recordDeviceHeartbeat(store, {
      hostId: deviceId,
      body: { deviceId, kind: 'stackchan', commandResults: [{
        commandId, action: 'tv_capture_screen', ok: true, sessionId, route: 'ha_androidtv',
        entityId: 'media_player.living_room', frameCount: 1, attachments: [uploaded.jsonBody], token: 'not-projectable',
      }] },
    });
    assert.equal((await read('s_same_owner')).status, 403);
    assert.equal((await read(sessionId, { cookie: cookieFor('kid1') })).status, 403);
    const receipt = await read(sessionId);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.jsonBody.result.route, 'ha_androidtv');
    assert.equal(receipt.jsonBody.result.attachments[0].attachmentId, uploaded.jsonBody.attachmentId);
    assert.equal(receipt.jsonBody.result.token, undefined);

    store.getAttachmentDownloadSas = () => { throw new Error('TV attachment must not issue a SAS'); };
    const download = (headers) => handleDownloadAttachment({
      ...makeRequest({ headers, params: { memberId: 'family1', attachmentId: uploaded.jsonBody.attachmentId } }),
      query: new URLSearchParams({ redirect: '1' }),
    });
    assert.equal((await download(gateway)).status, 403);
    assert.equal((await download({ cookie: cookieFor('kid1') })).status, 403);
    assert.deepEqual((await download({ cookie: cookieFor('family1') })).body, frame);
    const image = await download(host);
    assert.deepEqual(image.body, frame);
    assert.equal(image.headers['Cache-Control'], 'private, no-store');
  });

  test('TV remote RPC rejects raw commands and invalid repetitions and preserves its acknowledged route', async (t) => {
    const store = setupEnv(t);
    const deviceId = 'stackchan-dell-7400';
    await recordDeviceHeartbeat(store, { hostId: deviceId, body: { deviceId, kind: 'stackchan' } });
    const headers = { cookie: cookieFor('family1') };
    const dispatch = (payload) => handlePostDeviceCommand(makeRequest({
      method: 'POST', headers, params: { deviceId }, body: { action: 'tv_remote_control', payload },
    }));
    for (const payload of [{ action: 'up', command: 'anything' }, { action: 'up', repeat: 6 },
      { action: 'up', repeat: '2' }, { action: 'home', repeat: 2 }, { action: 'up; reboot' }]) {
      assert.equal((await dispatch(payload)).status, 400);
    }
    const response = await dispatch({ action: 'volume_down', repeat: 5 });
    assert.equal(response.status, 202);
    assert.deepEqual(response.jsonBody.command.payload, { action: 'volume_down', repeat: 5 });
    const { commandId } = response.jsonBody.command;
    await recordDeviceHeartbeat(store, { hostId: deviceId, body: { deviceId, commandResults: [{
      commandId, action: 'tv_remote_control', ok: true, remoteAction: 'volume_down', route: 'xiaomi_home',
      entityId: 'button.xiaomi_cn_mitv_living_press_volume_down_a_7_11', repeat: 5,
    }] } });
    const receipt = await handleGetDeviceCommandResult(makeRequest({ headers, params: { deviceId, commandId } }));
    assert.equal(receipt.status, 200);
    assert.equal(receipt.jsonBody.result.action, 'tv_remote_control');
    assert.equal(receipt.jsonBody.result.remoteAction, 'volume_down');
    assert.equal(receipt.jsonBody.result.route, 'xiaomi_home');
  });
});

test('POST /api/devices/{deviceId}/command validates tv_play_video payloads and sanitizes results', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: { deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.10:18790' },
  });
  await store.createSession({
    sessionId: 's_tv_test',
    memberId: 'family1',
    hostId: 'work-host',
    title: 'TV Test Chat',
  });

  // Valid host-token tv_play_video RPC
  const tvCmd = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { 'x-hub-host-token': 'host-token-connectors', 'x-hub-host-id': 'work-host' },
    body: {
      sessionId: 's_tv_test',
      action: 'tv_play_video',
      payload: {
        query: '航拍中国',
        mode: 'auto',
        source: 'bilibili',
        app: 'xiaomi',
        playerEntityId: 'media_player.xiaomi_tv_dlna',
        adbEntityId: 'media_player.android_tv_living',
      },
    },
  }));
  assert.equal(tvCmd.status, 202);
  assert.equal(tvCmd.jsonBody.command.payload.query, '航拍中国');
  assert.equal(tvCmd.jsonBody.command.payload.mode, 'auto');
  assert.equal(tvCmd.jsonBody.command.payload.source, 'bilibili');
  assert.equal(tvCmd.jsonBody.command.payload.app, 'xiaomi');

  // Validation failures return 400
  const emptyTv = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'tv_play_video', payload: {} },
  }));
  assert.equal(emptyTv.status, 400);

  const badApp = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'tv_play_video', payload: { app: 'evil_shell_app' } },
  }));
  assert.equal(badApp.status, 400);

  const badMode = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'tv_play_video', payload: { query: 'test', mode: 'ssh' } },
  }));
  assert.equal(badMode.status, 400);

  // Result readback sanitizes allowed fields and strips unknown/secret fields
  const tvCmdId = tvCmd.jsonBody.command.commandId;
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      commandResults: [{
        commandId: tvCmdId,
        action: 'tv_play_video',
        ok: false,
        error: 'No ADB receipt',
        route: 'adb',
        entityId: 'media_player.android_tv_living',
        title: '芒果TV',
        app: 'mango',
        searchSupported: false,
        manualStepHint: '请用遥控器搜索并点选《航拍中国》',
        doNotRetryOtherApps: true,
        fallbackFrom: '未找到 DLNA 播放器',
        hint: '已通过 ADB 启动',
        token: 'SHOULD_STRIP',
      }],
    },
  });

  const tvRes = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: tvCmdId },
    headers: { cookie: cookieFor('family1', 'family') },
  }));
  assert.equal(tvRes.status, 200);
  assert.equal(tvRes.jsonBody.result.ok, false);
  assert.equal(tvRes.jsonBody.result.error, 'No ADB receipt');
  assert.equal(tvRes.jsonBody.result.route, 'adb');
  assert.equal(tvRes.jsonBody.result.entityId, 'media_player.android_tv_living');
  assert.equal(tvRes.jsonBody.result.app, 'mango');
  assert.equal(tvRes.jsonBody.result.searchSupported, false);
  assert.equal(tvRes.jsonBody.result.manualStepHint, '请用遥控器搜索并点选《航拍中国》');
  assert.equal(tvRes.jsonBody.result.doNotRetryOtherApps, true);
  assert.equal(tvRes.jsonBody.result.fallbackFrom, '未找到 DLNA 播放器');
  assert.equal(tvRes.jsonBody.result.token, undefined);
});

test('bilibili QR login and cookie import enforce RBAC and sanitize diagnostics/results', async (t) => {
  const store = setupEnv(t);
  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      displayName: '客厅小机器人',
    },
  });

  // Kid cannot mutate Bilibili auth
  const kidQr = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('kid1', 'kid') },
    body: { action: 'bilibili_qr_start', payload: {} },
  }));
  assert.equal(kidQr.status, 403);

  // Family member cannot import raw cookies (owner only)
  const famCookie = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('family1', 'family') },
    body: { action: 'bilibili_cookie_set', payload: { cookieText: 'SESSDATA=abc' } },
  }));
  assert.equal(famCookie.status, 403);

  const ownerCookie = await handlePostDeviceCommand(makeRequest({
    method: 'POST',
    params: { deviceId: 'stackchan-dell-7400' },
    headers: { cookie: cookieFor('owner1', 'owner') },
    body: { action: 'bilibili_cookie_set', payload: { cookieText: 'SESSDATA=abc123; bili_jct=jct' } },
  }));
  assert.equal(ownerCookie.status, 202);
  const cmdId = ownerCookie.jsonBody.command.commandId;

  await recordDeviceHeartbeat(store, {
    hostId: 'stackchan-dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      diagnostics: {
        bilibili: { enabled: true, loggedIn: true, nickname: '小智B站', isVip: true, cookieFilePresent: true, cookie: 'LEAK' },
      },
      commandResults: [{
        commandId: cmdId,
        action: 'bilibili_cookie_set',
        ok: true,
        auth: { enabled: true, loggedIn: true, nickname: '小智B站', isVip: true, source: 'cookie', cookieFilePresent: true, cookie: 'LEAK' },
      }],
    },
  });

  const res = await handleGetDeviceCommandResult(makeRequest({
    params: { deviceId: 'stackchan-dell-7400', commandId: cmdId },
    headers: { cookie: cookieFor('owner1', 'owner') },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.result.auth.loggedIn, true);
  assert.equal(res.jsonBody.result.auth.nickname, '小智B站');
  assert.equal(res.jsonBody.result.auth.cookie, undefined);
});
