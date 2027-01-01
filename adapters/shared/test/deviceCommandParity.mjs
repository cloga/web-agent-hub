import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readBundleSource } from '../releaseBundle.mjs';
import { buildOrdinaryDirectChatTools } from '../bridge/chief-handoff.mjs';

const names = ['device_command', 'list_devices'];

export function checkDeviceBundle(build) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const { files } = JSON.parse(gunzipSync(build(root).bytes));
  for (const path of ['adapters/shared/bridge/device-command.mjs', 'adapters/shared/bridge/device-tools.mjs']) {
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
        return { ok: true, httpStatus: 202, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd', action: body.action } } };
      }
      const { path: target, action } = posts.at(-1);
      assert.equal(path, `${target}s/cmd?sessionId=current`);
      const data = action === 'drive' ? { durationMs: 200, extra: 'omit-me' } : {};
      return { ok: true, data: { ok: true, status: 'completed', result: { commandId: 'cmd', action, ok: true, data } } };
    },
  };
  const hubTools = buildOrdinaryDirectChatTools(bridge, context).filter(t => names.includes(t.name) || t.name.startsWith('rover_'));
  const tools = Object.fromEntries(hubTools.map(t => [t.name, t]));
  return { context, hubTools, tools, bridge, devices, health, posts, approvals };
}

export async function checkDeviceRegistration(fixture, registered, invoke) {
  const { tools, context, posts, approvals } = fixture;
  assert.deepEqual(registered.map(t => t.name).sort(), names);
  for (const { name, parameters } of registered) assert.deepEqual(parameters, tools[name].parameters);
  const status = await invoke('list_devices', {});
  assert.equal(status.devices.find(d => d.deviceId === 'car').telemetry.batteryPct, 65);
  assert.equal(posts.length, 0);
  const result = await invoke('device_command', { action: 'drive', payload: { velocity: -0.5, durationMs: 5000, watchdogTimeoutMs: 200 } });
  assert.equal(result.ok, true);
  assert.equal(result.effectiveDurationMs, 200);
  assert.doesNotMatch(JSON.stringify(result), /omit-me/);
  const conservative = context.executionMode === 'readonly' || context.phaseProfile === 'stackchan';
  assert.deepEqual(posts[0], { path: '/api/devices/car/command', action: 'drive', sessionId: 'current',
    payload: { velocity: conservative ? -0.35 : -0.5, angularVelocity: 0, durationMs: conservative ? 3000 : 5000,
      watchdogTimeoutMs: 200, minBatteryPct: 15 } });
  assert.equal((await invoke('device_command', { action: 'stop' })).ok, true);
  assert.equal(approvals.length, 0);
  assert.deepEqual(posts.map(p => p.action), ['drive', 'stop']);
}
