import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readBundleSource } from '../releaseBundle.mjs';
import { buildOrdinaryDirectChatTools } from '../bridge/chief-handoff.mjs';
import { buildGlobalConnectorTools } from '../bridge/device-tools.mjs';

const names = ['device_command', 'list_devices', 'request_model_escalation'];

export function checkDeviceBundle(build) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const { files } = JSON.parse(gunzipSync(build(root).bytes));
  for (const path of ['adapters/shared/bridge/device-command.mjs', 'adapters/shared/bridge/device-tools.mjs',
    'adapters/shared/bridge/model-escalation.mjs']) {
    assert.equal(files[path], readBundleSource(root, path));
  }
  assert.equal('adapters/shared/bridge/rover-tools.mjs' in files, false);
}

export function deviceFixture(overrides = {}) {
  const context = {
    sessionId: 'current', turnId: 'turn', member: { memberId: 'account', role: 'owner' },
    executionMode: 'hitl', signal: new AbortController().signal, ...overrides,
  };
  const health = {
    battery: { level: 65 }, packVoltageV: 11.55, tempC: 21, moving: false,
    imu: { roll: 1, pitch: -2, yaw: 3, extra: 'omit-me' }, extra: 'omit-me',
  };
  const devices = [
    { deviceId: 'desk', kind: 'stackchan', online: true, activeSession: { sessionId: 'current' } },
    { deviceId: 'cam', kind: 'camera', online: true, telemetry: { streaming: false, privacyMode: true } },
    { deviceId: 'off', kind: 'mobile_robot', online: false },
    { deviceId: 'car', kind: 'mobile_robot', online: true, diagnostics: { hardwareHealth: health } },
  ];
  const posts = [];
  const approvals = [];
  const bridge = {
    async requestWebApproval(request) { approvals.push(request); return 'rejected'; },
    async _hubApiRequest(method, path, body) {
      if (path === '/api/devices?sessionId=current') return { ok: true, data: { ok: true, devices } };
      if (method === 'POST') {
        posts.push({ path, ...body });
        if (path === '/api/sessions/current/turns/turn/escalate') {
          return { ok: true, httpStatus: 202, data: { ok: true, queued: true, escalatedOnce: true,
            continuationTurnId: 't_next', model: 'gemini-4-neon', reasoningEffort: 'high', extra: 'omit-me' } };
        }
        return { ok: true, httpStatus: 202, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd', action: body.action } } };
      }
      const { path: target, action } = posts.at(-1);
      assert.equal(path, `${target}s/cmd?sessionId=current`);
      const data = action === 'drive' ? { durationMs: 200, extra: 'omit-me' } : {};
      return { ok: true, data: { ok: true, status: 'completed', result: { commandId: 'cmd', action, ok: true, data } } };
    },
  };
  if (context.chief) {
    context.member.deviceCommandMode = context.executionMode;
    bridge.activeTurns = new Map([[context.turnId, context]]);
  }
  const specs = context.chief ? buildGlobalConnectorTools(bridge, {
    sessionId: context.sessionId, turnId: context.turnId, memberId: context.member.memberId, signal: context.signal,
  }) : buildOrdinaryDirectChatTools(bridge, context);
  const hubTools = specs.filter(t => names.includes(t.name) || t.name.startsWith('rover_'));
  const tools = Object.fromEntries(hubTools.map(t => [t.name, t]));
  return { context, hubTools, tools, bridge, devices, health, posts, approvals };
}

export async function checkDeviceRegistration(fixture, registered, invoke) {
  const { tools, context, posts, approvals } = fixture;
  const owner = context.member.role === 'owner';
  assert.deepEqual(registered.map(t => t.name).sort(), owner ? names : ['device_command', 'list_devices']);
  for (const { name, parameters } of registered) assert.deepEqual(parameters, tools[name].parameters);
  const status = await invoke('list_devices', {});
  assert.equal(status.devices.find(d => d.deviceId === 'car').telemetry.batteryPct, 65);
  assert.equal(posts.length, 0);
  const conservative = context.executionMode === 'readonly' || context.phaseProfile === 'stackchan';
  const schema = registered.find(t => t.name === 'device_command').parameters.properties.payload.properties;
  assert.deepEqual([schema.velocity.maximum, schema.angularVelocity.maximum, schema.durationMs.maximum],
    conservative ? [0.25, 1.2, 1500] : [0.5, 2, 5000]);
  const step = conservative ? { velocity: -0.25, angularVelocity: 1.2, durationMs: 1500 }
    : { velocity: -0.5, angularVelocity: 2, durationMs: 5000 };
  if (conservative) {
    assert.match(tools.device_command.description, /Drive limits: ±0.25 m\/s, ±1.2 rad\/s, 1500 ms\./);
    assert.doesNotMatch(tools.device_command.description, /owner match|voiceprint/i);
    for (const fields of [{ velocity: 0.251 }, { velocity: -0.251 }, { angularVelocity: -1.201 }, { durationMs: 1501 }]) {
      const result = await invoke('device_command', { action: 'drive', payload: { ...step, ...fields } });
      assert.equal(result.code, 'DEVICE_INVALID_PARAMS');
    }
    assert.equal(posts.length, 0);
  }
  const result = await invoke('device_command', { action: 'drive', payload: { ...step, watchdogTimeoutMs: 200 } });
  assert.equal(result.ok, true);
  assert.equal(result.effectiveDurationMs, 200);
  assert.doesNotMatch(JSON.stringify(result), /omit-me/);
  assert.deepEqual(posts[0], { path: '/api/devices/car/command', action: 'drive', sessionId: 'current', sourceTurnId: 'turn',
    payload: { ...step, watchdogTimeoutMs: 200, minBatteryPct: 15 } });
  const led = { action: 'set_led', deviceId: 'car', payload: { brightness: 10 } };
  assert.equal((await invoke('device_command', led)).ok, true);
  assert.equal(posts[1].sourceTurnId, 'turn');
  assert.ok(status.devices.find(d => d.deviceId === 'car').capabilities.includes('set_oled'));
  for (const payload of [{ text: 'x'.repeat(25) }, { lineNum: 4, text: '' }, { lineNum: 1.5, text: '' },
    { lineNum: null, text: '' }, { text: 'bad\ntext' }, { text: 'ok', extra: true }, {}]) {
    assert.equal((await invoke('device_command', { action: 'set_oled', deviceId: 'car', payload })).code, 'DEVICE_INVALID_PARAMS');
  }
  assert.equal((await invoke('device_command', { action: 'set_oled', deviceId: 'car', payload: { lineNum: 3, text: 'OLED OK' } })).ok, true);
  assert.deepEqual(posts[2], { path: '/api/devices/car/command', action: 'set_oled', sessionId: 'current', sourceTurnId: 'turn',
    payload: { lineNum: 3, text: 'OLED OK' } });
  if (conservative) {
    const request = fixture.bridge._hubApiRequest;
    fixture.bridge._hubApiRequest = (method, path, body) => method === 'POST' && ['drive', 'set_led', 'set_oled'].includes(body.action)
      ? { ok: false, httpStatus: 403, data: { code: 'ROVER_ACTIVE_TURN_REQUIRED', error: 'omit-me' } }
      : request(method, path, body);
    for (const args of [led, { action: 'drive', payload: step }, { action: 'set_oled', deviceId: 'car', payload: { text: '' } }]) {
      const blocked = await invoke('device_command', args);
      assert.equal(blocked.code, 'ROVER_ACTIVE_TURN_REQUIRED');
      assert.equal(blocked.doNotRetry, true);
      assert.match(blocked.error, /活跃轮次/);
      assert.doesNotMatch(JSON.stringify(blocked), /omit-me/);
    }
  }
  assert.equal((await invoke('device_command', { action: 'stop' })).ok, true);
  assert.equal((await invoke('device_command', { action: 'get_diagnostics', deviceId: 'car' })).ok, true);
  assert.equal(approvals.length, 0);
  assert.deepEqual(posts.map(p => p.action), ['drive', 'set_led', 'set_oled', 'stop', 'get_diagnostics']);
  if (!owner) return;
  const escalation = await invoke('request_model_escalation', { reason: '需要排查竞态' });
  assert.equal(escalation.continuationTurnId, 't_next');
  assert.equal(escalation.doNotRetry, true);
  assert.doesNotMatch(JSON.stringify(escalation), /omit-me/);
  assert.equal(posts.at(-1).path, '/api/sessions/current/turns/turn/escalate');
  assert.equal(posts.at(-1).targetEffort, 'high');
}
