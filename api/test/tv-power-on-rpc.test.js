'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { recordDeviceHeartbeat, sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { sanitizeConnectorResultFields } = require('../src/lib/deviceConnectorSanitizer');
const { handlePostDeviceCommand, handleGetDeviceCommandResult } = require('../src/functions/devices');

function request(headers, deviceId, body, commandId) {
  return {
    method: body ? 'POST' : 'GET', url: 'https://hub.example.test/api/devices',
    headers: { get: (key) => headers[key.toLowerCase()] || null },
    params: { deviceId, commandId }, async json() { return body; },
  };
}

test('TV power_on API validates single presses and allowlists wakeup methods through gateway projection', async () => {
  const { projectConnectorCommandResult } = await import('../../adapters/stackchan-gateway/src/hubConnectorCommands.mjs');
  assert.deepEqual(sanitizeCommandPayload('tv_remote_control', { action: 'power_on' }), {
    ok: true, payload: { action: 'power_on', repeat: 1 },
  });
  assert.deepEqual(sanitizeCommandPayload('tv_remote_control', {
    action: 'power_on', adbEntityId: 'media_player.living', repeat: 1,
  }).payload, { action: 'power_on', adbEntityId: 'media_player.living', repeat: 1 });
  for (const payload of [{ action: 'power_on', repeat: 2 }, { action: 'power_on', repeat: '1' },
    { action: 'power_on', command: 'input keyevent 26' }, { action: 'power_on', adbEntityId: 'switch.tv' }]) {
    assert.equal(sanitizeCommandPayload('tv_remote_control', payload).ok, false);
  }
  for (const wakeupMethod of ['adb_wakeup', 'exit_speaker_mode', 'already_on', 'unverified_ble']) {
    const raw = { action: 'power_on', repeat: 1, route: 'xiaomi_home', wakeupMethod, token: 'DROP' };
    const projected = projectConnectorCommandResult('tv_remote_control', raw);
    const fields = sanitizeConnectorResultFields('tv_remote_control', projected);
    assert.equal(fields.remoteAction, 'power_on');
    assert.equal(fields.wakeupMethod, wakeupMethod === 'unverified_ble' ? undefined : wakeupMethod);
    assert.equal(sanitizeConnectorResultFields('tv_remote_control', { wakeupMethod }).wakeupMethod, fields.wakeupMethod);
    assert.equal(fields.token, undefined);
  }
  for (const raw of [
    { code: 'ENTITY_UNAVAILABLE', entityId: 'button.tv', state: 'unavailable' },
    { code: 'UNSUPPORTED_ENTITY_FEATURE', hint: 'Use tv_remote_control power_on' },
  ]) {
    assert.deepEqual(sanitizeConnectorResultFields('smart_home_control', projectConnectorCommandResult('smart_home_control', raw)), raw);
  }
});

test('TV power_on member RPC round-trips success and deep-standby failures without converting them to ok', async (t) => {
  const previous = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'tv-rpc-session-secret-fixture';
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'tv-gateway': 'gateway-fixture' });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'tv-owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'], passcode: '1111' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    for (const key of ['HUB_SESSION_SECRET', 'HUB_HOST_TOKENS_JSON', 'HUB_MEMBERS_JSON']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const deviceId = 'tv-gateway';
  const headers = { cookie: `hub_session=${signSessionToken('tv-owner', process.env)}` };
  await recordDeviceHeartbeat(store, { hostId: deviceId, body: { deviceId, kind: 'stackchan' } });
  assert.equal((await handlePostDeviceCommand(request(headers, deviceId, {
    action: 'tv_remote_control', payload: { action: 'power_on', repeat: 2 },
  }))).status, 400);
  for (const raw of [
    { ok: true, wakeupMethod: 'adb_wakeup', route: 'ha_androidtv', entityId: 'media_player.living' },
    { ok: true, wakeupMethod: 'exit_speaker_mode', route: 'xiaomi_home', entityId: 'button.xiaomi_cn_mitv_living_turn_mode_off_a_8_2' },
    { ok: true, wakeupMethod: 'already_on', route: 'xiaomi_home', entityId: 'media_player.xiaomi_cn_mitv_living' },
    { ok: false, code: 'TV_OFFLINE_DEEP_STANDBY', error: 'TV offline', hint: 'Use remote or Mi Home Bluetooth' },
  ]) {
    const dispatched = await handlePostDeviceCommand(request(headers, deviceId, {
      action: 'tv_remote_control', payload: { action: 'power_on' },
    }));
    assert.equal(dispatched.status, 202);
    assert.deepEqual(dispatched.jsonBody.command.payload, { action: 'power_on', repeat: 1 });
    const { commandId } = dispatched.jsonBody.command;
    await recordDeviceHeartbeat(store, { hostId: deviceId, body: { deviceId, commandResults: [{
      commandId, action: 'tv_remote_control', remoteAction: 'power_on', repeat: 1, ...raw, token: 'DROP',
    }] } });
    const receipt = await handleGetDeviceCommandResult(request(headers, deviceId, null, commandId));
    assert.equal(receipt.status, 200);
    assert.equal(receipt.jsonBody.result.action, 'tv_remote_control');
    assert.equal(receipt.jsonBody.result.remoteAction, 'power_on');
    for (const [key, value] of Object.entries(raw)) assert.equal(receipt.jsonBody.result[key], value);
    assert.equal(receipt.jsonBody.result.token, undefined);
  }
});
