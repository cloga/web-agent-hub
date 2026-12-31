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
