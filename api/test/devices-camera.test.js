'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore } = require('../src/lib/store');
const {
  enqueueDeviceCommand, getDeviceCommandResult, recordDeviceHeartbeat, sanitizeCommandPayload,
} = require('../src/lib/deviceRegistry');
const { genericCapabilities } = require('../src/lib/deviceCapabilities');

test('camera controls reject invalid values and extra fields before generic payload filtering', () => {
  for (const payload of [
    {}, { action: 'enable' }, { action: 'start', fps: '5' }, { action: 'start', fps: 0 },
    { action: 'start', fps: 16 }, { action: 'start', fps: 1.5 }, { action: 'start', resolution: null },
    { action: 'start', resolution: '00x10' }, { action: 'start', resolution: '99999x99999' },
    { action: 'start', resolution: '320x240,extra' }, { action: 'status', token: 'unused' },
    { action: 'start', host: 'localhost' }, { action: 'stop', extra: {} },
  ]) assert.equal(sanitizeCommandPayload('stream_control', payload).ok, false, JSON.stringify(payload));
  for (const payload of [{}, { enabled: 1 }, { enabled: 'false' }, { enabled: true, password: null }]) {
    assert.equal(sanitizeCommandPayload('privacy_mode', payload).ok, false);
  }
  for (const payload of [
    {}, { move: 'spin' }, { move: 'stop', durationMs: 400 }, { move: 'stop', ptzSpeed: 0.5 },
    { move: 'left', ptzSpeed: 0.05 }, { move: 'left', ptzSpeed: 1.5 }, { move: 'left', ptzSpeed: '0.5' },
    { move: 'right', durationMs: 50 }, { move: 'right', durationMs: 2500 }, { move: 'right', durationMs: 300.5 },
    { move: 'up', extra: true },
  ]) {
    assert.equal(sanitizeCommandPayload('ptz_control', payload).ok, false, JSON.stringify(payload));
  }
});

test('camera controls round-trip through the device queue and return only safe stream and PTZ status', async () => {
  const store = new MemoryStore();
  const deviceId = 'test-camera';
  const beat = (commandResults = [], supportedCommands = undefined) => recordDeviceHeartbeat(store, {
    hostId: 'test-host', body: { deviceId, kind: 'camera', ...(supportedCommands ? { supportedCommands } : {}), commandResults },
  });
  await beat();
  assert.equal(genericCapabilities('camera', undefined).includes('ptz_control'), false,
    'omitted supportedCommands must fail closed for ptz_control');
  assert.equal((await enqueueDeviceCommand(store, { deviceId, action: 'ptz_control', payload: { move: 'left' } })).ok, false,
    'camera with omitted supportedCommands must reject ptz_control');

  await beat([], ['bind_session', 'get_diagnostics', 'stream_control', 'privacy_mode', 'capture_photo']);
  assert.equal((await enqueueDeviceCommand(store, { deviceId, action: 'ptz_control', payload: { move: 'left' } })).ok, false,
    'non-PTZ camera must reject ptz_control');

  await beat([], ['bind_session', 'get_diagnostics', 'stream_control', 'privacy_mode', 'capture_photo', 'ptz_control']);
  const commands = [
    ['stream_control', { action: 'start', fps: 1, resolution: '640x360' }],
    ['stream_control', { action: 'start', fps: 15 }],
    ['stream_control', { action: 'status' }], ['stream_control', { action: 'stop' }],
    ['privacy_mode', { enabled: true }], ['privacy_mode', { enabled: false }],
    ['ptz_control', { move: 'left', ptzSpeed: 0.6, durationMs: 500 }],
  ];
  for (const [action, payload] of commands) {
    assert.equal((await enqueueDeviceCommand(store, { deviceId, action, payload })).ok, true);
  }
  const delivery = await beat([], ['bind_session', 'get_diagnostics', 'stream_control', 'privacy_mode', 'capture_photo', 'ptz_control']);
  assert.deepEqual(delivery.commands.map(({ action, payload }) => [action, payload]), commands);
  const { commandId, action } = delivery.commands[2];
  const ptzCmd = delivery.commands[6];
  const stream = { streaming: true, privacyMode: false, fps: 5, resolution: '640x360', clients: 2,
    lastFrameAgeMs: 30, frameSeq: 4, hasActiveSession: true };
  await beat([
    { commandId, action, ok: true, stream: { ...stream, token: 'unused', source: 'unused' } },
    { commandId: ptzCmd.commandId, action: 'ptz_control', ok: true, data: { move: 'left', ptzSpeed: 0.6, durationMs: 500, stopped: true, url: 'http://secret' } },
  ], ['bind_session', 'get_diagnostics', 'stream_control', 'privacy_mode', 'capture_photo', 'ptz_control']);
  const { result } = await getDeviceCommandResult(store, { deviceId, commandId });
  assert.deepEqual(result.stream, stream);
  const ptzRes = await getDeviceCommandResult(store, { deviceId, commandId: ptzCmd.commandId });
  assert.deepEqual(ptzRes.result.data, { move: 'left', ptzSpeed: 0.6, durationMs: 500, stopped: true });
});
