'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  CONNECTOR_DEVICE_COMMANDS,
  ALLOWED_DEVICE_COMMANDS,
  isCommandAllowedForKind,
} = require('../src/lib/deviceCapabilities');
const {
  CONNECTOR_COMMAND_ACTIONS: SANITIZER_CONNECTOR_ACTIONS,
  sanitizeConnectorCommandPayload,
  sanitizeConnectorResultFields,
} = require('../src/lib/deviceConnectorSanitizer');
const { sanitizeCommandPayload } = require('../src/lib/deviceRegistry');

const TV_HA_CONNECTOR_ACTIONS = Object.freeze([
  'smart_home_status',
  'smart_home_list',
  'smart_home_control',
  'music_control',
  'tv_play_video',
  'tv_capture_screen',
  'tv_remote_control',
]);

const MAX_HA_ENTITY_ID_LEN = 255;
const MEDIA_PLAYER_255 = `media_player.${'a'.repeat(MAX_HA_ENTITY_ID_LEN - 'media_player.'.length)}`;
const MEDIA_PLAYER_256 = `media_player.${'a'.repeat(MAX_HA_ENTITY_ID_LEN + 1 - 'media_player.'.length)}`;
const LIGHT_255 = `light.${'b'.repeat(MAX_HA_ENTITY_ID_LEN - 'light.'.length)}`;
const BLOCKED_SECRETS = Object.freeze({
  token: 'secret-token-value',
  cookie: 'session=secret-cookie-value',
  authorization: 'Bearer secret-auth-value',
});

assert.equal(MEDIA_PLAYER_255.length, 255);
assert.equal(MEDIA_PLAYER_256.length, 256);
assert.equal(LIGHT_255.length, 255);

async function loadGatewayConnectorCommands() {
  return import('../../adapters/stackchan-gateway/src/hubConnectorCommands.mjs');
}

function assertNoBlockedSecrets(obj, label) {
  for (const key of ['token', 'cookie', 'authorization']) {
    assert.equal(Object.prototype.hasOwnProperty.call(obj, key), false, `${label} must strip ${key}`);
  }
  const serialized = JSON.stringify(obj);
  for (const value of Object.values(BLOCKED_SECRETS)) {
    assert.equal(serialized.includes(value), false, `${label} must not leak secret value`);
  }
}

test('TV/HA/Music connector actions are registered consistently across capabilities, sanitizer, and gateway', async () => {
  const gateway = await loadGatewayConnectorCommands();
  const capabilitySet = new Set(CONNECTOR_DEVICE_COMMANDS);
  const allowedSet = new Set(ALLOWED_DEVICE_COMMANDS);
  const gatewaySupportedSet = new Set(gateway.SUPPORTED_CONNECTOR_COMMANDS);

  for (const action of TV_HA_CONNECTOR_ACTIONS) {
    assert.equal(capabilitySet.has(action), true, `deviceCapabilities missing ${action}`);
    assert.equal(allowedSet.has(action), true, `ALLOWED_DEVICE_COMMANDS missing ${action}`);
    assert.equal(isCommandAllowedForKind('stackchan', action), true, `stackchan kind missing ${action}`);
    assert.equal(SANITIZER_CONNECTOR_ACTIONS.has(action), true, `deviceConnectorSanitizer missing ${action}`);
    assert.equal(gateway.CONNECTOR_COMMAND_ACTIONS.has(action), true, `hubConnectorCommands missing ${action}`);
    assert.equal(gatewaySupportedSet.has(action), true, `SUPPORTED_CONNECTOR_COMMANDS missing ${action}`);
  }

  assert.deepEqual(
    [...SANITIZER_CONNECTOR_ACTIONS].sort(),
    [...capabilitySet].sort(),
    'deviceConnectorSanitizer actions must match deviceCapabilities CONNECTOR_DEVICE_COMMANDS',
  );
  assert.deepEqual(
    [...gateway.CONNECTOR_COMMAND_ACTIONS].sort(),
    [...capabilitySet].sort(),
    'hubConnectorCommands actions must match deviceCapabilities CONNECTOR_DEVICE_COMMANDS',
  );
});

test('TV/HA payload and result sanitization preserve 255-char HA entity IDs without ReferenceError or truncation', async () => {
  const { projectConnectorCommandResult } = await loadGatewayConnectorCommands();

  const statusPayload = sanitizeConnectorCommandPayload('smart_home_status', {}, { relayId: 'relay-1' });
  assert.deepEqual(statusPayload, { ok: true, payload: { relayId: 'relay-1' } });

  const listPayload = sanitizeConnectorCommandPayload('smart_home_list', {}, { domain: 'light', limit: 20 });
  assert.equal(listPayload.ok, true);

  const controlPayload = sanitizeConnectorCommandPayload('smart_home_control', {}, {
    entityId: LIGHT_255,
    action: 'turn_on',
    params: { brightnessPct: 80, ...BLOCKED_SECRETS },
  });
  assert.equal(controlPayload.ok, true);
  assert.equal(controlPayload.payload.entityId, LIGHT_255);
  assert.equal(controlPayload.payload.entityId.length, 255);
  assertNoBlockedSecrets(controlPayload.payload.params, 'smart_home_control payload.params');

  const musicPayload = sanitizeConnectorCommandPayload('music_control', {}, {
    action: 'play',
    output: 'tv',
    query: 'test song',
    playerEntityId: MEDIA_PLAYER_255,
    adbEntityId: MEDIA_PLAYER_255,
  });
  assert.equal(musicPayload.ok, true);
  assert.equal(musicPayload.payload.playerEntityId, MEDIA_PLAYER_255);
  assert.equal(musicPayload.payload.adbEntityId, MEDIA_PLAYER_255);

  const tvPlayPayload = sanitizeConnectorCommandPayload('tv_play_video', {}, {
    query: 'demo video',
    playerEntityId: MEDIA_PLAYER_255,
    adbEntityId: MEDIA_PLAYER_255,
  });
  assert.equal(tvPlayPayload.ok, true);
  assert.equal(tvPlayPayload.payload.playerEntityId, MEDIA_PLAYER_255);
  assert.equal(tvPlayPayload.payload.adbEntityId, MEDIA_PLAYER_255);

  const tvCapturePayload = sanitizeConnectorCommandPayload('tv_capture_screen', {}, {
    sessionId: 'sess_contract_1',
    adbEntityId: MEDIA_PLAYER_255,
  });
  assert.equal(tvCapturePayload.ok, true);
  assert.equal(tvCapturePayload.payload.adbEntityId, MEDIA_PLAYER_255);

  const tvRemotePayload = sanitizeConnectorCommandPayload('tv_remote_control', {}, {
    action: 'ok',
    adbEntityId: MEDIA_PLAYER_255,
  });
  assert.equal(tvRemotePayload.ok, true);
  assert.equal(tvRemotePayload.payload.adbEntityId, MEDIA_PLAYER_255);

  const resultFixtures = {
    smart_home_status: {
      configured: true,
      enabled: true,
      baseUrl: 'http://ha.local:8123',
      denyKeywordsCount: 2,
      blockedDomains: ['lock'],
    },
    smart_home_list: {
      count: 1,
      devices: [{ entityId: LIGHT_255, domain: 'light', name: 'Long Lamp', state: 'on', ...BLOCKED_SECRETS }],
    },
    smart_home_control: {
      entityId: LIGHT_255,
      originalEntityId: MEDIA_PLAYER_255,
      domain: 'light',
      service: 'turn_on',
      params: { brightnessPct: 80, ...BLOCKED_SECRETS },
    },
    music_control: {
      state: 'playing',
      active: true,
      output: 'tv',
      route: 'adb',
      entityId: MEDIA_PLAYER_255,
      tv: { state: 'playing', active: true, route: 'adb', entityId: MEDIA_PLAYER_255, speakerMode: false },
    },
    tv_play_video: {
      route: 'adb',
      entityId: MEDIA_PLAYER_255,
      title: 'Demo Video',
      app: 'xiaomi',
    },
    tv_capture_screen: {
      route: 'ha_androidtv',
      entityId: MEDIA_PLAYER_255,
      suspectedDrmBlank: false,
    },
    tv_remote_control: {
      route: 'ha_androidtv',
      entityId: MEDIA_PLAYER_255,
      action: 'ok',
      repeat: 1,
    },
  };

  for (const action of TV_HA_CONNECTOR_ACTIONS) {
    const raw = { ...resultFixtures[action], ...BLOCKED_SECRETS };
    const projected = projectConnectorCommandResult(action, raw);
    const sanitized = sanitizeConnectorResultFields(action, projected);
    for (const key of ['token', 'cookie', 'authorization']) {
      assert.equal(Object.prototype.hasOwnProperty.call(projected, key), false, `${action} projected must strip top-level ${key}`);
    }
    assertNoBlockedSecrets(sanitized, `${action} sanitized`);

    if (action === 'smart_home_list') {
      assert.equal(sanitized.devices[0].entityId, LIGHT_255);
      assertNoBlockedSecrets(sanitized.devices[0], 'smart_home_list device item');
    } else if (action === 'smart_home_control') {
      assert.equal(projected.entityId, LIGHT_255);
      assert.equal(projected.originalEntityId, MEDIA_PLAYER_255);
      assert.equal(sanitized.entityId, LIGHT_255);
      assert.equal(sanitized.originalEntityId, MEDIA_PLAYER_255);
      assertNoBlockedSecrets(sanitized.params, 'smart_home_control sanitized.params');
    } else if (action === 'music_control') {
      assert.equal(projected.entityId, MEDIA_PLAYER_255);
      assert.equal(projected.tv.entityId, MEDIA_PLAYER_255);
      assert.equal(sanitized.entityId, MEDIA_PLAYER_255);
      assert.equal(sanitized.tv.entityId, MEDIA_PLAYER_255);
    } else if (action === 'tv_play_video' || action === 'tv_capture_screen' || action === 'tv_remote_control') {
      assert.equal(projected.entityId, MEDIA_PLAYER_255, `${action} projected entityId must preserve 255 chars`);
      assert.equal(sanitized.entityId, MEDIA_PLAYER_255, `${action} sanitized entityId must preserve 255 chars`);
    }
  }
});

test('TV/HA payload sanitization rejects oversized (>255) or invalid entity IDs, disallowed actions, and secret params', async () => {
  const { projectConnectorCommandResult } = await loadGatewayConnectorCommands();

  assert.equal(ALLOWED_DEVICE_COMMANDS.includes('tv_unregistered_action'), false);
  assert.equal(isCommandAllowedForKind('stackchan', 'tv_unregistered_action'), false);
  assert.deepEqual(projectConnectorCommandResult('tv_unregistered_action', { entityId: MEDIA_PLAYER_255 }), {});
  assert.deepEqual(sanitizeConnectorResultFields('tv_unregistered_action', { entityId: MEDIA_PLAYER_255 }), {});

  const invalidCases = [
    ['smart_home_list', { limit: 0 }],
    ['smart_home_list', { limit: 101 }],
    ['smart_home_control', { action: 'turn_on' }],
    ['smart_home_control', { entityId: LIGHT_255, action: 'bad action!' }],
    ['music_control', { action: 'explode' }],
    ['music_control', { action: 'play', output: 'tv', playerEntityId: MEDIA_PLAYER_256 }],
    ['music_control', { action: 'play', output: 'tv', adbEntityId: MEDIA_PLAYER_256 }],
    ['music_control', { action: 'play', output: 'tv', adbEntityId: 'switch.not_media_player' }],
    ['music_control', { action: 'play', output: 'tv', adbEntityId: 'media_player.invalid-dash' }],
    ['tv_play_video', {}],
    ['tv_play_video', { query: 'demo', app: 'disallowed_app' }],
    ['tv_play_video', { query: 'demo', mode: 'disallowed_mode' }],
    ['tv_play_video', { query: 'demo', source: 'disallowed_source' }],
    ['tv_capture_screen', { sessionId: 'sess_1', adbEntityId: MEDIA_PLAYER_256 }],
    ['tv_capture_screen', { sessionId: 'sess_1', adbEntityId: 'light.wrong_domain' }],
    ['tv_capture_screen', { sessionId: 'sess_1', token: BLOCKED_SECRETS.token }],
    ['tv_capture_screen', { sessionId: 'sess_1', cookie: BLOCKED_SECRETS.cookie }],
    ['tv_capture_screen', { sessionId: 'sess_1', authorization: BLOCKED_SECRETS.authorization }],
    ['tv_remote_control', { action: 'reboot' }],
    ['tv_remote_control', { action: 'ok', adbEntityId: MEDIA_PLAYER_256 }],
    ['tv_remote_control', { action: 'ok', adbEntityId: 'switch.wrong_domain' }],
    ['tv_remote_control', { action: 'ok', token: BLOCKED_SECRETS.token }],
    ['tv_remote_control', { action: 'ok', cookie: BLOCKED_SECRETS.cookie }],
    ['tv_remote_control', { action: 'ok', authorization: BLOCKED_SECRETS.authorization }],
  ];

  for (const [action, payload] of invalidCases) {
    const res = sanitizeCommandPayload(action, payload);
    assert.equal(res.ok, false, `Expected ${action} with ${JSON.stringify(payload)} to be rejected`);
  }
});
