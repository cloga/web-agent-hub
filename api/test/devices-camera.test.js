'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MemoryStore } = require('../src/lib/store');
const {
  enqueueDeviceCommand, getDeviceCommandResult, recordDeviceHeartbeat, sanitizeCommandPayload,
} = require('../src/lib/deviceRegistry');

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
});

test('camera controls round-trip through the device queue and return only safe stream status', async () => {
  const store = new MemoryStore();
  const deviceId = 'test-camera';
  const beat = (commandResults = []) => recordDeviceHeartbeat(store, {
    hostId: 'test-host', body: { deviceId, kind: 'camera', commandResults },
  });
  await beat();
  const commands = [
    ['stream_control', { action: 'start', fps: 1, resolution: '640x360' }],
    ['stream_control', { action: 'start', fps: 15 }],
    ['stream_control', { action: 'status' }], ['stream_control', { action: 'stop' }],
    ['privacy_mode', { enabled: true }], ['privacy_mode', { enabled: false }],
  ];
  for (const [action, payload] of commands) {
    assert.equal((await enqueueDeviceCommand(store, { deviceId, action, payload })).ok, true);
  }
  const delivery = await beat();
  assert.deepEqual(delivery.commands.map(({ action, payload }) => [action, payload]), commands);
  const { commandId, action } = delivery.commands[2];
  const stream = { streaming: true, privacyMode: false, fps: 5, resolution: '640x360', clients: 2,
    lastFrameAgeMs: 30, frameSeq: 4, hasActiveSession: true };
  await beat([{ commandId, action, ok: true, stream: { ...stream, token: 'unused', source: 'unused' } }]);
  const { result } = await getDeviceCommandResult(store, { deviceId, commandId });
  assert.deepEqual(result.stream, stream);
});
