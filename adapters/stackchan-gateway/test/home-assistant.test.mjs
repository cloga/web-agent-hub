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
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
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

test('evaluateSmartHomeSafety enforces fail-closed guardrails on high-risk domains, protected devices, and switch whitelist', () => {
  // Safe domains allowed
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[0], 'turn_on').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[1], 'set_temperature').allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[2], 'open_cover').allowed, true);

  // High-risk domains always blocked
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[7], 'unlock').code, 'BLOCKED_DOMAIN');
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[8], 'alarm_disarm').code, 'BLOCKED_DOMAIN');

  // Protected keywords always blocked even if whitelisted!
  assert.equal(
    evaluateSmartHomeSafety(SAMPLE_STATES[3], 'turn_off', { allowedSwitches: ['switch.router_plug'] }).code,
    'PROTECTED_ENTITY',
  );
  assert.equal(
    evaluateSmartHomeSafety(SAMPLE_STATES[4], 'turn_off', { allowedSwitches: ['switch.dell_7400_plug'] }).code,
    'PROTECTED_ENTITY',
  );
  assert.equal(
    evaluateSmartHomeSafety(SAMPLE_STATES[5], 'turn_off', { allowedSwitches: ['switch.fridge_plug'] }).code,
    'PROTECTED_ENTITY',
  );

  // Non-whitelisted switch blocked by default; whitelisted non-protected switch allowed
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[6], 'turn_on').code, 'SWITCH_NOT_WHITELISTED');
  assert.equal(
    evaluateSmartHomeSafety(SAMPLE_STATES[6], 'turn_on', { allowedSwitches: ['switch.desk_lamp_plug'] }).allowed,
    true,
  );
  assert.equal(
    evaluateSmartHomeSafety(SAMPLE_STATES[6], 'turn_on', { allowedSwitches: ['书房台灯插座'] }).allowed,
    true,
  );

  // Explicit allowAll=true unlocks controllable switch/keyword entities while keeping blocked high-risk domains and custom denyKeywords enforced
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[5], 'turn_on', { allowAll: true }).allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[6], 'turn_on', { allowAll: true }).allowed, true);
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[7], 'unlock', { allowAll: true }).code, 'BLOCKED_DOMAIN');
  assert.equal(evaluateSmartHomeSafety(SAMPLE_STATES[5], 'turn_off', { allowAll: true, denyKeywords: ['冰箱'] }).code, 'PROTECTED_ENTITY');
});

test('createHomeAssistantClient lists devices, marks protected items, controls safe entities, and never leaks token', async () => {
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
    allowedSwitches: 'switch.desk_lamp_plug',
    fetchImpl,
    logger: { warn() {} },
  });

  assert.equal(client.isEnabled(), true);
  const status = client.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(JSON.stringify(status).includes('ha_secret_long_lived_token_xyz'), false);

  const list = await client.listDevices({ includeSensors: true });
  assert.equal(list.ok, true);
  assert.equal(list.devices.find((d) => d.entityId === 'light.living_room').protected, false);
  assert.equal(list.devices.find((d) => d.entityId === 'switch.router_plug').protected, true);
  assert.equal(list.devices.find((d) => d.entityId === 'switch.desk_lamp_plug').protected, false);
  assert.equal(list.devices.find((d) => d.entityId === 'lock.front_door').protected, true);

  // Fuzzy control light with brightness clamping
  const lightRes = await client.controlDevice({ query: '客厅吸顶灯', action: 'turn_on', params: { brightnessPct: 80 } });
  assert.equal(lightRes.ok, true);
  assert.equal(lightRes.entityId, 'light.living_room');
  const lastCall = calls[calls.length - 1];
  assert.equal(lastCall.url, 'http://127.0.0.1:8123/api/services/light/turn_on');
  assert.deepEqual(lastCall.body, { entity_id: 'light.living_room', brightness_pct: 80 });
  assert.equal(lastCall.auth, 'Bearer ha_secret_long_lived_token_xyz');

  // Protected router switch rejected without calling HA service
  const prevCount = calls.length;
  const routerBlocked = await client.controlDevice({ entityId: 'switch.router_plug', action: 'turn_off' });
  assert.equal(routerBlocked.ok, false);
  assert.equal(routerBlocked.code, 'PROTECTED_ENTITY');
  assert.equal(calls.length, prevCount + 1); // only GET /api/states/switch.router_plug, no POST /api/services
});

test('parseSmartHomeVoiceCommand & Layer-1 execution control lights/AC/curtains and fall through when HA disabled', async () => {
  assert.deepEqual(parseSmartHomeVoiceCommand('打开客厅灯'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'light', action: 'turn_on', query: '客厅灯',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('关闭卧室空调'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'climate', action: 'turn_off', query: '卧室空调',
  });
  assert.deepEqual(parseSmartHomeVoiceCommand('拉开客厅窗帘'), {
    matched: true, command: 'smart_home', type: 'smart_home', domain: 'cover', action: 'open_cover', query: '客厅窗帘',
  });
  assert.equal(parseSmartHomeVoiceCommand('今天天气怎么样').matched, false);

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
    if (u.pathname === '/api/states/lock.front_door') return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_STATES[7]) };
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

    const lockRes = await fetch(`http://127.0.0.1:${port}/control/smart-home/control`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ctrl-ha-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ entityId: 'lock.front_door', action: 'unlock' }),
    });
    assert.equal(lockRes.status, 403);
    const lockJson = await lockRes.json();
    assert.equal(lockJson.code, 'BLOCKED_DOMAIN');
  } finally {
    await gateway.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
