import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createHomeAssistantClient,
  evaluateSmartHomeSafety,
  parseSmartHomeVoiceCommand,
  validateHomeAssistantUrl,
} from '../src/homeAssistant.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand, getVoiceCommandCatalog } from '../src/voiceCommands.mjs';
import { buildGatewayCapabilityHint, buildVoiceTurnPrompt } from '../src/spokenFilter.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-ha-test-'));
}

const SAMPLE_STATES = [
  { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: '客厅吸顶灯', brightness: 128 } },
  { entity_id: 'climate.bedroom_ac', state: 'cool', attributes: { friendly_name: '卧室空调', current_temperature: 26, temperature: 24 } },
  { entity_id: 'cover.living_curtain', state: 'closed', attributes: { friendly_name: '客厅窗帘', current_position: 0 } },
  { entity_id: 'switch.router_plug', state: 'on', attributes: { friendly_name: '路由器插座' } },
  { entity_id: 'switch.dell_7400_plug', state: 'on', attributes: { friendly_name: 'Dell 7400 主机插座' } },
  { entity_id: 'switch.fridge_plug', state: 'on', attributes: { friendly_name: '厨房冰箱插座' } },
  { entity_id: 'switch.desk_lamp_plug', state: 'off', attributes: { friendly_name: '书房台灯插座' } },
  { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: '入户门锁' } },
  { entity_id: 'alarm_control_panel.home', state: 'disarmed', attributes: { friendly_name: '家庭安防' } },
  { entity_id: 'sensor.bedroom_temp', state: '25.4', attributes: { friendly_name: '卧室温度', unit_of_measurement: '°C' } },
];

test('state reads share one request before filtering, expire, and invalidate on writes or errors', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  let reads = 0;
  const client = createHomeAssistantClient({
    baseUrl: 'http://localhost:8123', token: 'test', statesCacheTtlMs: 50,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/states')) {
        reads++;
        return { ok: reads !== 4, text: async () => JSON.stringify(SAMPLE_STATES) };
      }
      return { ok: true, text: async () => '[]' };
    },
  });
  const [lights, covers] = await Promise.all(['light', 'cover'].map((domain) => client.listDevices({ domain })));
  assert.equal(lights.devices[0].domain, 'light');
  assert.equal(covers.devices[0].domain, 'cover');
  await client.listDevices();
  assert.equal(reads, 1);
  t.mock.timers.tick(51);
  await client.listDevices();
  assert.equal(reads, 2);
  assert.equal((await client.controlDevice({ query: 'light.living_room', action: 'turn_on' })).ok, true);
  assert.equal(reads, 3, 'control performs a fresh safety check');
  assert.equal((await client.listDevices()).ok, false);
  assert.equal((await client.listDevices()).ok, true);
  assert.equal(reads, 5);
  await client.callService('light', 'turn_off', { entity_id: 'light.living_room' });
  await client.listDevices();
  assert.equal(reads, 6);
  const uncached = createHomeAssistantClient({
    baseUrl: 'http://localhost:8123', token: 'test', statesCacheTtlMs: 0,
    fetchImpl: async () => { reads++; return Response.json(SAMPLE_STATES); },
  });
  await Promise.all([uncached.listDevices(), uncached.listDevices()]);
  assert.equal(reads, 8);
});

test('validateHomeAssistantUrl accepts loopback/LAN only and rejects public or malformed URLs', () => {
  assert.equal(validateHomeAssistantUrl('http://127.0.0.1:8123/'), 'http://127.0.0.1:8123');
  assert.equal(validateHomeAssistantUrl('http://localhost:8123'), 'http://localhost:8123');
  assert.equal(validateHomeAssistantUrl('http://192.168.31.150:8123'), 'http://192.168.31.150:8123');
  assert.equal(validateHomeAssistantUrl('http://homeassistant.local:8123'), 'http://homeassistant.local:8123');
  assert.equal(validateHomeAssistantUrl('https://ha.example.com'), '');
  assert.equal(validateHomeAssistantUrl('http://169.254.169.254:8123'), '');
  assert.equal(validateHomeAssistantUrl('http://user:pass@127.0.0.1:8123'), '');
  assert.equal(validateHomeAssistantUrl(''), '');
});

test('getConfig allowlists local metadata and getWeatherForecast accepts response envelopes only for daily weather', async () => {
  const calls = [];
  const client = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123', token: 'test-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const data = url.endsWith('/api/config')
        ? { location_name: '我的家', latitude: 39.912345, longitude: 116.412345, time_zone: 'Asia/Shanghai', country: 'CN', unit_system: { temperature: '°F' }, internal_url: 'private', token: 'secret' }
        : { service_response: { 'weather.home': { forecast: [{ temperature: 20 }] } } };
      return { ok: true, text: async () => JSON.stringify(data) };
    },
  });
  const config = await client.getConfig();
  assert.equal(config.config.latitude, 39.912345);
  assert.equal(config.config.token, undefined);
  assert.equal(config.config.internal_url, undefined);
  const forecast = await client.getWeatherForecast('weather.home', { type: 'daily' });
  assert.deepEqual(forecast.forecast, [{ temperature: 20 }]);
  assert.equal(calls[1].url, 'http://127.0.0.1:8123/api/services/weather/get_forecasts?return_response');
  assert.deepEqual(JSON.parse(calls[1].init.body), { entity_id: 'weather.home', type: 'daily' });
  for (const [id, type] of [['light.home', 'daily'], ['weather.home', 'hourly'], ['weather.bad/name', 'daily']]) {
    assert.equal((await client.getWeatherForecast(id, { type })).ok, false);
  }
  assert.equal(calls.length, 2);
});

test('callService caches only explicit response-mode rejections for the affected service', async () => {
  const calls = [];
  const client = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123', token: 'test-token',
    fetchImpl: async (url) => {
      const { pathname, search } = new URL(url);
      calls.push(pathname + search);
      if (search && pathname.endsWith('/adb_command')) {
        return { ok: false, status: 400, text: async () => JSON.stringify({
          message: 'Service does not support responses. Remove return_response from request.',
        }) };
      }
      if (pathname.endsWith('/play_media')) {
        return { ok: false, status: 400, text: async () => JSON.stringify({ message: 'Invalid media' }) };
      }
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });
  const opts = { returnResponse: true };
  for (let i = 0; i < 2; i++) {
    assert.equal((await client.callService('androidtv', 'adb_command', {}, opts)).ok, true);
    assert.equal((await client.callService('media_player', 'play_media', {}, opts)).status, 400);
  }
  const adbPath = '/api/services/androidtv/adb_command';
  const mediaPath = '/api/services/media_player/play_media?return_response';
  assert.deepEqual(calls, [`${adbPath}?return_response`, adbPath, mediaPath, adbPath, mediaPath]);
});

test('evaluateSmartHomeSafety allows all controllable HA devices by default while blocking host-system domains and custom denyKeywords', () => {
  // All normal & Xiaomi domains allowed out of the box (including switches, locks, alarm_control_panel, fridge/gateway/router)
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[0], 'turn_on').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[1], 'set_temperature').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[2], 'open_cover').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[3], 'turn_off').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[5], 'turn_off').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[6], 'turn_on').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[7], 'unlock').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[8], 'alarm_disarm').allowed, true);

  // HA host-system domains remain blocked
  assert.equal(evaluateSmartHomeSafety({ entity_id: 'shell_command.reboot' }, 'turn_on').code, 'BLOCKED_DOMAIN');
  assert.equal(evaluateSmartHomeSafety({ entity_id: 'hassio.host_reboot' }, 'turn_on').code, 'BLOCKED_DOMAIN');

  // Explicit user-configured denyKeywords still block matching entities
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[5], 'turn_off', { denyKeywords: ['冰箱'] }).code, 'PROTECTED_ENTITY');
});

test('createHomeAssistantClient lists devices, respects optional denyKeywords, controls entities, and never leaks token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    const u = new URL(url);
    if (u.pathname === '/api/states') {
      return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_STATES) };
    }
    if (u.pathname.startsWith('/api/states/')) {
      const id = decodeURIComponent(u.pathname.slice('/api/states/'.length));
      const found = SAMPLE_STATES.find((s) => s.entity_id === id);
      if (!found) return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'Not found' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify(found) };
    }
    if (u.pathname.startsWith('/api/services/')) {
      return { ok: true, status: 200, text: async () => JSON.stringify([]) };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const client = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123',
    token: 'ha_secret_long_lived_token_xyz',
    denyKeywords: '路由器',
    fetchImpl,
    logger: { warn() {} },
  });

  assert.equal(client.isEnabled(), true);
  const status = client.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.denyKeywordsCount, 1);
  assert.equal(JSON.stringify(status).includes('ha_secret_long_lived_token_xyz'), false);

  const list = await client.listDevices({ includeSensors: true });
  assert.equal(list.ok, true);
  assert.equal(list.devices.find((d) => d.entityId === 'light.living_room').protected, false);
  assert.equal(list.devices.find((d) => d.entityId === 'switch.router_plug').protected, true);
  assert.equal(list.devices.find((d) => d.entityId === 'switch.desk_lamp_plug').protected, false);
  assert.equal(list.devices.find((d) => d.entityId === 'lock.front_door').protected, false);

  // Fuzzy control light with brightness clamping
  const lightRes = await client.controlDevice({ query: '客厅吸顶灯', action: 'turn_on', params: { brightnessPct: 80 } });
  assert.equal(lightRes.ok, true);
  assert.equal(lightRes.entityId, 'light.living_room');
  const lastCall = calls[calls.length - 1];
  assert.equal(lastCall.url, 'http://127.0.0.1:8123/api/services/light/turn_on');
  assert.deepEqual(lastCall.body, { entity_id: 'light.living_room', brightness_pct: 80 });
  assert.equal(lastCall.auth, 'Bearer ha_secret_long_lived_token_xyz');

  // Custom-denied router switch rejected without calling HA service
  const prevCount = calls.length;
  const routerBlocked = await client.controlDevice({ entityId: 'switch.router_plug', action: 'turn_off' });
  assert.equal(routerBlocked.ok, false);
  assert.equal(routerBlocked.code, 'PROTECTED_ENTITY');
  assert.equal(calls.length, prevCount + 1); // only GET /api/states/switch.router_plug, no POST /api/services

  // select and number domains forward option and value params
  SAMPLE_STATES.push(
    { entity_id: 'select.fan_mode', state: 'normal', attributes: { friendly_name: '风扇模式' } },
    { entity_id: 'number.fan_level', state: '2', attributes: { friendly_name: '风扇档位' } },
  );
  try {
    const selRes = await client.controlDevice({ entityId: 'select.fan_mode', action: 'select_option', params: { option: 'sleep' } });
    assert.equal(selRes.ok, true);
    assert.deepEqual(calls[calls.length - 1].body, { entity_id: 'select.fan_mode', option: 'sleep' });
    const numRes = await client.controlDevice({ entityId: 'number.fan_level', action: 'set_value', params: { value: 4 } });
    assert.equal(numRes.ok, true);
    assert.deepEqual(calls[calls.length - 1].body, { entity_id: 'number.fan_level', value: 4 });
  } finally {
    SAMPLE_STATES.splice(-2, 2);
  }
});

test('parseSmartHomeVoiceCommand & Layer-1 execution control lights/AC/curtains/TV/fans and fall through when HA disabled', async () => {
  assert.deepEqual(parseSmartHomeVoiceCommand('打开客厅灯'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'light', action: 'turn_on', query: '客厅灯',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('关闭卧室空调'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'climate', action: 'turn_off', query: '卧室空调',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('拉开客厅窗帘'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'cover', action: 'open_cover', query: '客厅窗帘',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('关电视'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'media_player', action: 'turn_off', query: '电视',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('打开客厅的电视'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'media_player', action: 'turn_on', query: '客厅电视',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('打开风扇'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'fan', action: 'turn_on', query: '风扇',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('关闭空气净化器'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'fan', action: 'turn_off', query: '空气净化器',
  });
  assert.equal(parseSmartHomeVoiceCommand('今天天气怎么样').matched, false);
  assert.equal(parseSmartHomeVoiceCommand('关于电视').matched, false);
  assert.equal(parseSmartHomeVoiceCommand('开始看电视').matched, false);
  assert.equal(parseSmartHomeVoiceCommand('关键是空调').matched, false);
  assert.equal(parseSmartHomeVoiceCommand('开着灯').matched, false);

  const cmd = parseLayer1VoiceCommand('打开客厅灯');
  assert.equal(cmd.matched, true);
  assert.equal(cmd.command, 'smart_home');

  // Falls through to Layer-2 when HA is disabled
  const skipped = await executeLayer1VoiceCommand(cmd, {
    device: { id: 'dev-1', conn: { sendJson() {} } },
    homeAssistant: { isEnabled: () => false },
    speakToDevice: async () => { throw new Error('should not speak'); },
  });
  assert.equal(skipped, false);

  // Executes directly when HA is enabled
  const spoken = [];
  const handled = await executeLayer1VoiceCommand(cmd, {
    device: { id: 'dev-1', conn: { sendJson() {} } },
    homeAssistant: {
      isEnabled: () => true,
      controlDevice: async () => ({ ok: true, name: '客厅吸顶灯' }),
    },
    speakToDevice: async (_d, text) => { spoken.push(text); },
  });
  assert.equal(handled, true);
  assert.match(spoken[0], /客厅吸顶灯/);
});

test('gateway exposes authenticated /control/smart-home/* endpoints and returns 403 for protected entities', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'ha-auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ token: 'file_secret_token' }), { mode: 0o600 });

  const haFetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/states') return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_STATES) };
    if (u.pathname === '/api/states/shell_command.reboot') return { ok: true, status: 200, text: async () => JSON.stringify({ entity_id: 'shell_command.reboot', state: 'unknown', attributes: {} }) };
    if (u.pathname === '/api/services/light/turn_on') return { ok: true, status: 200, text: async () => '[]' };
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    controlToken: 'ctrl-ha-secret',
    haUrl: 'http://127.0.0.1:8123',
    haAuthFile: authFile,
    haFetchImpl,
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });
  const { port } = await gateway.start();
  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/control/smart-home/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`http://127.0.0.1:${port}/control/smart-home/status`, {
      headers: { Authorization: 'Bearer ctrl-ha-secret' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.enabled, true);
    assert.equal(JSON.stringify(statusJson).includes('file_secret_token'), false);

    const sysRes = await fetch(`http://127.0.0.1:${port}/control/smart-home/control`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ctrl-ha-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ entityId: 'shell_command.reboot', action: 'turn_on' }),
    });
    assert.equal(sysRes.status, 403);
    const sysJson = await sysRes.json();
    assert.equal(sysJson.code, 'BLOCKED_DOMAIN');
  } finally {
    await gateway.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('voice command catalog and buildVoiceTurnPrompt expose smart-home and Netease music capability knowledge', () => {
  const catalog = getVoiceCommandCatalog();
  const smartEntry = catalog.layer1.find((c) => c.id === 'smart_home');
  assert.ok(smartEntry);
  assert.ok(smartEntry.examples.includes('关电视'));
  const mediaEntry = catalog.layer1.find((c) => c.id === 'media');
  assert.ok(mediaEntry.examples.some((ex) => ex.includes('晴天')));

  assert.equal(buildGatewayCapabilityHint(), '');
  const hint = buildGatewayCapabilityHint({ smartHomeEnabled: true, neteaseEnabled: true, neteaseLoggedIn: false });
  assert.match(hint, /米家\/Home Assistant/);
  assert.match(hint, /网易云音乐/);
  assert.match(hint, /\/stage\/netease/);

  const loggedInHint = buildGatewayCapabilityHint({ smartHomeEnabled: false, neteaseEnabled: true, neteaseLoggedIn: true });
  assert.match(loggedInHint, /账号已登录/);
  assert.doesNotMatch(loggedInHint, /Home Assistant/);

  const prompt = buildVoiceTurnPrompt('帮我看看客厅电视开着吗', { capabilityHint: hint });
  assert.match(prompt, /本机已启用能力/);
  assert.match(prompt, /smart_home_list/);
  assert.match(prompt, /帮我看看客厅电视开着吗/);
});

test('Home Assistant media_player supports volume_up, volume_down, volume_mute, and volume_set params (#1433)', async () => {
  const serviceCalls = [];
  const tvState = { entity_id: 'media_player.android_tv_192_168_31_137', state: 'playing', attributes: { friendly_name: '客厅小米电视' } };
  const ha = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123',
    token: 'ha_test_token',
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === `/api/states/${tvState.entity_id}`) {
        return { ok: true, status: 200, text: async () => JSON.stringify(tvState) };
      }
      if (u.pathname.startsWith('/api/services/media_player/')) {
        serviceCalls.push({ path: u.pathname, body: JSON.parse(init.body) });
        return { ok: true, status: 200, text: async () => '[]' };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
    logger: { warn() {} },
  });

  const up = await ha.controlDevice({ entityId: tvState.entity_id, action: 'volume_up' });
  assert.equal(up.ok, true);
  const down = await ha.controlDevice({ entityId: tvState.entity_id, action: 'volume_down' });
  assert.equal(down.ok, true);
  const setLevel = await ha.controlDevice({ entityId: tvState.entity_id, action: 'volume_set', params: { volume_level: 0.45 } });
  assert.equal(setLevel.ok, true);
  const setPct = await ha.controlDevice({ entityId: tvState.entity_id, action: 'volume_set', params: { volumePct: 60 } });
  assert.equal(setPct.ok, true);
  const mute = await ha.controlDevice({ entityId: tvState.entity_id, action: 'volume_mute', params: { isVolumeMuted: true } });
  assert.equal(mute.ok, true);

  assert.deepEqual(serviceCalls, [
    { path: '/api/services/media_player/volume_up', body: { entity_id: tvState.entity_id } },
    { path: '/api/services/media_player/volume_down', body: { entity_id: tvState.entity_id } },
    { path: '/api/services/media_player/volume_set', body: { entity_id: tvState.entity_id, volume_level: 0.45 } },
    { path: '/api/services/media_player/volume_set', body: { entity_id: tvState.entity_id, volume_level: 0.6 } },
    { path: '/api/services/media_player/volume_mute', body: { entity_id: tvState.entity_id, is_volume_muted: true } },
  ]);
});

function volumeFixture({ entityId = 'media_player.xiaomi_cn_mitv_living', states, directStatus = 200, failAt = 1, adbStatus = 200, adbData = [], listStatus = 200, denyKeywords = '' } = {}) {
  const entity = { entity_id: entityId, state: 'playing', attributes: { friendly_name: 'Living room TV' } };
  const calls = [];
  let directCalls = 0;
  const client = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123', token: 'fixture-only', denyKeywords,
    logger: { warn() {} },
    fetchImpl: async (url, init) => {
      const { pathname, search } = new URL(url);
      if (pathname === `/api/states/${entityId}`) return { ok: true, text: async () => JSON.stringify(entity) };
      if (pathname === '/api/states') {
        calls.push({ pathname });
        return { ok: listStatus === 200, status: listStatus, text: async () => JSON.stringify(states ?? [
          { entity_id: 'media_player.android_tv_living', state: 'idle', attributes: { adb_response: null } },
        ]) };
      }
      const body = JSON.parse(init.body);
      calls.push({ pathname, search, body });
      const isDirect = pathname.startsWith('/api/services/media_player/');
      const status = isDirect
        ? (++directCalls >= failAt ? directStatus : 200) : adbStatus;
      return { ok: status === 200, status, text: async () => JSON.stringify(status === 200 ? (isDirect ? [] : adbData) : { message: `failed ${status}` }) };
    },
  });
  return { client, calls, entity };
}

test('volume_set normalizes all aliases, percentage units, boundaries and precedence', async () => {
  const { client, calls, entity } = volumeFixture();
  for (const [params, expected] of [
    [{ volume_level: 0 }, 0], [{ volume_level: 1 }, 1], [{ volumeLevel: 0.4567 }, 0.457],
    [{ volume: 0.5 }, 0.5], [{ volume: 45 }, 0.45], [{ volume_level: 75 }, 0.75],
    [{ volumePct: 1 }, 0.01], [{ volume_pct: '60' }, 0.6], [{ volumePct: 100 }, 1],
    [{ volume_level: 0.4, volumeLevel: 0.8, volume: 90 }, 0.4],
    [{ volume: 30, volumePct: 80 }, 0.3], [{ volume_level: null, volumeLevel: 0.6 }, 0.6],
  ]) {
    const result = await client.controlDevice({ entityId: entity.entity_id, action: 'volume_set', params });
    assert.equal(result.ok, true, JSON.stringify(params));
    assert.deepEqual(calls.at(-1).body, { entity_id: entity.entity_id, volume_level: expected });
  }
});

test('invalid volume and step parameters fail before any HA service call or ADB discovery', async () => {
  const { client, calls, entity } = volumeFixture({ directStatus: 500 });
  for (const params of [
    {}, null, [], { undefined: 50 }, { volume_level: '' }, { volume_level: ' ' }, { volume_level: false },
    { volume: [] }, { volume: {} }, { volume: NaN }, { volume: Infinity }, { volume: -1 },
    { volume: 101 }, { volume: 'bad' }, { volume_level: 'bad', volumePct: 50 },
  ]) {
    const result = await client.controlDevice({ entityId: entity.entity_id, action: 'volume_set', params });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_PARAMS', JSON.stringify(params));
    assert.ok(result.error);
  }
  for (const params of [{}, { mute: 'bad' }, { muted: 2 }, { muted: '' }]) {
    assert.equal((await client.controlDevice({ entityId: entity.entity_id, action: 'volume_mute', params })).code, 'INVALID_PARAMS');
  }
  for (const steps of [0, 6, 1.5, -1, '', false, Infinity, 'bad', []]) {
    for (const key of ['steps', 'repeat']) {
      assert.equal((await client.controlDevice({ entityId: entity.entity_id, action: 'volume_up', params: { [key]: steps } })).code, 'INVALID_PARAMS');
    }
  }
  assert.deepEqual(calls, []);
});

test('volume_mute maps boolean aliases without treating false strings as true', async () => {
  const { client, calls, entity } = volumeFixture();
  for (const [params, muted] of [
    [{ is_volume_muted: true }, true], [{ isVolumeMuted: false }, false],
    [{ muted: 'false' }, false], [{ mute: 'true' }, true], [{ mute: 0 }, false],
    [{ muted: '1' }, true], [{ is_volume_muted: false, mute: true }, false],
  ]) {
    assert.equal((await client.controlDevice({ entityId: entity.entity_id, action: 'volume_mute', params })).ok, true);
    assert.deepEqual(calls.at(-1).body, { entity_id: entity.entity_id, is_volume_muted: muted });
  }
});

test('volume_up/down perform bounded direct steps without discovery when HA succeeds', async () => {
  for (const [action, params, count] of [['volume_up', { steps: 5 }, 5], ['volume_down', { repeat: '2' }, 2]]) {
    const { client, calls, entity } = volumeFixture();
    assert.equal(evaluateSmartHomeSafety(entity, action).allowed, true);
    assert.equal((await client.controlDevice({ entityId: entity.entity_id, action, params })).ok, true);
    assert.equal(calls.length, count);
    assert.ok(calls.every(({ pathname, body }) => pathname.endsWith(`/${action}`) && Object.keys(body).length === 1));
  }
});

test('MIoT volume failures use only hardcoded ADB keyevent 24/25 and preserve route evidence', async () => {
  for (const [action, status, keyevent] of [['volume_up', 400, 24], ['volume_down', 500, 25]]) {
    const { client, calls, entity } = volumeFixture({ directStatus: status });
    const result = await client.controlDevice({
      entityId: entity.entity_id, action, params: { steps: 5, command: 'input keyevent 26; reboot', keyevent: 26, adbEntityId: 'media_player.evil' },
    });
    assert.deepEqual(result, {
      ok: true, entityId: 'media_player.android_tv_living', originalEntityId: entity.entity_id,
      name: 'Living room TV', domain: 'media_player', service: action,
      route: 'adb_volume_fallback', params: { keyevent, steps: 5 },
    });
    const adbCalls = calls.filter(({ pathname }) => pathname === '/api/services/androidtv/adb_command');
    assert.equal(adbCalls.length, 5);
    assert.ok(adbCalls.every(({ search, body }) => search === '?return_response'
      && body.entity_id === 'media_player.android_tv_living' && body.command === `input keyevent ${keyevent}`));
  }
});

test('fallback does not replay successful direct steps and stops at first ADB failure', async () => {
  const mixed = volumeFixture({ directStatus: 500, failAt: 3 });
  const result = await mixed.client.controlDevice({ entityId: mixed.entity.entity_id, action: 'volume_up', params: { steps: 5 } });
  assert.equal(result.ok, true);
  assert.equal(mixed.calls.filter(({ pathname }) => pathname.endsWith('/adb_command')).length, 3);
  const failed = volumeFixture({ directStatus: 500, adbStatus: 500 });
  const failure = await failed.client.controlDevice({ entityId: failed.entity.entity_id, action: 'volume_down', params: { repeat: 5 } });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /500/);
  assert.equal(failed.calls.filter(({ pathname }) => pathname.endsWith('/adb_command')).length, 1);
});

test('fallback surfaces discovery and ADB shell errors instead of reporting success', async () => {
  const failed = volumeFixture({ directStatus: 500, listStatus: 503 });
  const failure = await failed.client.controlDevice({ entityId: failed.entity.entity_id, action: 'volume_up' });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /503/);
  const entityId = 'media_player.android_tv_living';
  for (const adbData of [
    { service_response: { [entityId]: { adb_response: 'Error: device offline' } } },
    [{ entity_id: entityId, attributes: { adb_response: 'SecurityException: permission denied' } }],
  ]) {
    const { client, calls, entity } = volumeFixture({ directStatus: 400, adbData });
    const result = await client.controlDevice({ entityId: entity.entity_id, action: 'volume_down', params: { steps: 5 } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ADB_VOLUME_FAILED');
    assert.equal(calls.filter(({ pathname }) => pathname.endsWith('/adb_command')).length, 1);
  }
});

test('non-volume actions, non-TV targets, protected and unavailable ADB entities never trigger fallback', async () => {
  for (const [action, params] of [['turn_off', {}], ['volume_set', { volume: 50 }], ['volume_mute', { mute: true }], ['adb_command', {}]]) {
    const { client, calls, entity } = volumeFixture({ directStatus: 500 });
    assert.equal((await client.controlDevice({ entityId: entity.entity_id, action, params })).ok, false);
    assert.ok(calls.every(({ pathname }) => pathname !== '/api/states' && !pathname.endsWith('/adb_command')));
  }
  const speaker = volumeFixture({ entityId: 'media_player.speaker', directStatus: 400 });
  // The ID and friendly name must both be non-TV for this boundary.
  speaker.entity.attributes.friendly_name = 'Kitchen speaker';
  assert.equal((await speaker.client.controlDevice({ entityId: speaker.entity.entity_id, action: 'volume_up' })).ok, false);
  assert.equal(speaker.calls.length, 1);
  for (const [states, denyKeywords] of [
    [[], ''],
    [[{ entity_id: 'media_player.android_tv_offline', state: 'unavailable', attributes: { adb_response: '' } }], ''],
    [[{ entity_id: 'media_player.android_tv_unknown', state: 'unknown', attributes: { adb_response: '' } }], ''],
    [[{ entity_id: 'media_player.android_tv_blank', state: ' ', attributes: { adb_response: '' } }], ''],
    [[{ entity_id: 'media_player.android_tv_fake', state: 'idle', attributes: {} }], ''],
    [[{ entity_id: 'media_player.android_tv_denied', state: 'idle', attributes: { adb_response: '' } }], 'denied'],
    [[{ entity_id: 'media_player.android_tv_a', state: 'idle', attributes: { adb_response: '' } },
      { entity_id: 'media_player.android_tv_b', state: 'idle', attributes: { adb_response: '' } }], ''],
  ]) {
    const { client, calls, entity } = volumeFixture({ directStatus: 500, states, denyKeywords });
    assert.equal((await client.controlDevice({ entityId: entity.entity_id, action: 'volume_down' })).ok, false);
    assert.equal(calls.filter(({ pathname }) => pathname.endsWith('/adb_command')).length, 0);
  }
  const denied = volumeFixture({ directStatus: 500, denyKeywords: 'xiaomi' });
  assert.equal((await denied.client.controlDevice({ entityId: denied.entity.entity_id, action: 'volume_up' })).code, 'PROTECTED_ENTITY');
  assert.deepEqual(denied.calls, []);
});

function controlFixture(entity) {
  const posts = [];
  const client = createHomeAssistantClient({
    baseUrl: 'http://127.0.0.1:8123', token: 'ha-fixture', logger: { warn() {} },
    async fetchImpl(url, init) {
      if (init.method === 'POST') {
        posts.push({ pathname: new URL(url).pathname, body: JSON.parse(init.body) });
        return Response.json([]);
      }
      return Response.json(new URL(url).pathname === '/api/states' ? [entity] : entity);
    },
  });
  return { client, posts };
}

test('unavailable media, button, switch and scene controls fail before a misleading HTTP 200 service call', async () => {
  for (const [domain, action] of [['media_player', 'turn_on'], ['button', 'press'], ['switch', 'turn_off'], ['scene', 'turn_on']]) {
    for (const byQuery of [false, true]) {
      const entityId = `${domain}.living_room_tv`;
      const { client, posts } = controlFixture({
        entity_id: entityId, state: 'unavailable', attributes: { friendly_name: 'TV', supported_features: 0 },
      });
      assert.deepEqual(await client.controlDevice({ ...(byQuery ? { query: 'TV', domain } : { entityId }), action }), {
        ok: false, code: 'ENTITY_UNAVAILABLE', error: '设备当前离线（unavailable），无法执行控制。',
        entityId, state: 'unavailable',
      });
      assert.equal(posts.length, 0);
    }
  }
});

test('online stateless buttons and scenes remain callable with unknown and timestamp states', async () => {
  for (const [domain, action] of [['button', 'press'], ['scene', 'turn_on']]) {
    for (const state of ['unknown', '2026-12-31T00:00:00Z']) {
      const entityId = `${domain}.living_room_tv`;
      const { client, posts } = controlFixture({ entity_id: entityId, state, attributes: {} });
      assert.equal((await client.controlDevice({ entityId, action })).ok, true);
      assert.deepEqual(posts, [{ pathname: `/api/services/${domain}/${action}`, body: { entity_id: entityId } }]);
    }
  }
});

test('media-player power services require advertised TURN_ON/TURN_OFF bits, with backward-compatible missing metadata', async () => {
  for (const [action, bit, otherBit] of [['turn_on', 128, 256], ['turn_off', 256, 128]]) {
    for (const supported_features of [0, otherBit, 512, bit, bit + 512, 384, undefined, null, '0', 1.5, -1]) {
      const entityId = 'media_player.xiaomi_cn_mitv_living';
      const { client, posts } = controlFixture({
        entity_id: entityId, state: 'off', attributes: { supported_features },
      });
      const result = await client.controlDevice({ entityId, action });
      const rejected = [0, otherBit, 512].includes(supported_features);
      assert.equal(result.ok, !rejected, `${action}: ${supported_features}`);
      assert.equal(posts.length, rejected ? 0 : 1);
      if (rejected) {
        assert.equal(result.code, 'UNSUPPORTED_ENTITY_FEATURE');
        assert.equal(result.entityId, entityId);
        assert.match(result.error, new RegExp(`media_player\\.${action}`));
        assert.match(result.hint, /tv_remote_control/);
        if (action === 'turn_on') assert.match(result.hint, /power_on.*音箱模式.*ADB.*蓝牙/);
      }
    }
  }
});
