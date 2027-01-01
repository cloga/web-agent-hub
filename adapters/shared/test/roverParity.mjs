import assert from 'node:assert/strict';
import { buildOrdinaryDirectChatTools } from '../bridge/chief-handoff.mjs';

export const safeNames = ['rover_status', 'rover_stop'];
export const ownerNames = ['rover_drive', 'rover_set_led', ...safeNames];

export function roverFixture(overrides = {}) {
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
    { deviceId: 'cam', kind: 'camera', online: true },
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
        return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd', action: body.action } } };
      }
      assert.equal(path, '/api/devices/car/commands/cmd?sessionId=current');
      return { ok: true, data: { ok: true, status: 'completed', result: { commandId: 'cmd', ok: true } } };
    },
  };
  const hubTools = buildOrdinaryDirectChatTools(bridge, context).filter(t => t.name.startsWith('rover_'));
  const tools = Object.fromEntries(hubTools.map(t => [t.name, t]));
  return { context, hubTools, tools, bridge, devices, health, posts, approvals };
}

export async function checkRoverRegistration(fixture, registered, invoke) {
  const { tools, context, posts, approvals } = fixture;
  const names = context.executionMode === 'readonly' ? safeNames : ownerNames;
  assert.deepEqual(registered.map(t => t.name).sort(), names);
  for (const { name, parameters } of registered) assert.deepEqual(parameters, tools[name].parameters);
  const status = await invoke('rover_status', {});
  assert.equal(status.batteryPct, 65);
  assert.equal(posts.length, 0);
  assert.equal((await invoke('rover_stop', {})).ok, true);
  assert.equal(approvals.length, 0);
  if (names === ownerNames) {
    assert.equal((await invoke('rover_drive', { velocity: 0.2 })).ok, false);
    assert.equal(approvals.length, 1);
  }
  assert.deepEqual(posts.map(p => p.action), ['stop']);
}
