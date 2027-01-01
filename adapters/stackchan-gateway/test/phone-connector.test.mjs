import test from 'node:test';
import assert from 'node:assert/strict';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { buildConnectorDiagnosticsSnapshot, executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';
import { VOICE_FRONT_DESK_HINT, VOICE_FRONT_DESK_COMPACT_HINT } from '../src/spokenFilter.mjs';

test('phone configuration defaults closed, and both voice prompts defer phone access', async () => {
  const { androidPhone } = loadConfigFromEnv({});
  assert.deepEqual(androidPhone, { adbBin: 'adb', serial: '', allowedApps: [] });
  const gateway = createStackChanGateway({ androidPhone });
  const result = await executeConnectorCommand('phone_action', { action: 'press_key', key: 'back' }, gateway);
  assert.equal(result.code, 'PHONE_APP_ALLOWLIST_REQUIRED');
  const configured = loadConfigFromEnv({ STACKCHAN_ANDROID_ALLOWED_APPS: 'org.example.reader, org.example.notes',
    STACKCHAN_ANDROID_ADB_BIN: 'adb.exe', STACKCHAN_ANDROID_SERIAL: 'fixture' });
  assert.deepEqual(configured.androidPhone, { adbBin: 'adb.exe', serial: 'fixture', allowedApps: ['org.example.reader', 'org.example.notes'] });
  for (const hint of [VOICE_FRONT_DESK_HINT, VOICE_FRONT_DESK_COMPACT_HINT]) assert.match(hint, /手机.*scope="action".*待你拍板/);
});

test('gateway reports counts only, returns bounded trees and only uploads an authorized PNG', async () => {
  const uploaded = [];
  const buffer = Buffer.from('PNG fixture');
  const attachment = { attachmentId: 'tv_fixture.png', url: '/api/attachments/owner/tv_fixture.png', mime: 'image/png' };
  const gateway = createStackChanGateway({
    androidController: {
      getStatus: async () => ({ ok: true, ready: true, adbAvailable: true, devices: [{ serial: 'private' }], allowedAppCount: 2 }),
      snapshot: async () => ({ ok: true, tree: Array.from({ length: 12 }, (_, i) => `@e${i + 1} text`).join('\n'), text: 'private' }),
      captureScreenshot: async () => ({ ok: true, buffer }),
      executeAction: async () => ({ ok: false, code: 'PHONE_PASSWORD_FIELD_BLOCKED', text: 'private' }),
    },
    hubClient: { uploadAttachment: async (...args) => { uploaded.push(args); return attachment; } },
  });
  const status = await executeConnectorCommand('phone_status', {}, gateway);
  assert.equal(status.ready, true);
  const diag = buildConnectorDiagnosticsSnapshot(gateway.getStatus()).phone;
  assert.deepEqual(diag, { adbAvailable: true, deviceCount: 1, allowedAppsCount: 2 });
  const snapshot = await executeConnectorCommand('phone_snapshot', { maxElements: 10 }, gateway);
  assert.equal(snapshot.tree.split('\n').length, 10);
  assert.equal(snapshot.truncated, true);
  assert.equal((await gateway.phoneScreenshot({})).ok, false);
  const screen = await executeConnectorCommand('phone_screenshot', { sessionId: 'current' }, gateway);
  assert.equal(screen.attachments[0].attachmentId, attachment.attachmentId);
  assert.deepEqual(uploaded, [['current', { sessionScoped: true, buffer, filename: 'phone.png', mime: 'image/png' }]]);
  const result = projectConnectorCommandResult('phone_action', await gateway.phoneAction({ action: 'tap', ref: '@e1' }));
  assert.equal(result.code, 'PHONE_PASSWORD_FIELD_BLOCKED');
  assert.doesNotMatch(JSON.stringify({ status, screen, result, diag }), /private|buffer/i);
});

test('sync acknowledges asynchronous commands with scoped, redacted results and stable failure codes', async () => {
  const results = [];
  const commands = ['phone_snapshot', 'phone_action', 'phone_screenshot'].map(action => ({
    commandId: action, action, payload: action === 'phone_screenshot' ? { sessionId: 'current' } : {},
  }));
  const sync = createHubDeviceSync({
    hostToken: 'fixture', hubUrl: 'https://hub.example', logger: { warn: message => assert.doesNotMatch(message, /private/) },
    gateway: {
      getStatus: () => ({}),
      phoneSnapshot: async () => ({ ok: true, tree: '@e1 button\n@e2 input "private"', diff: '- @e3 input "private"', serial: 'private' }),
      phoneAction: async () => ({ ok: false, sent: true, code: 'PHONE_HIGH_RISK_BLOCKED', error: 'private', text: 'private' }),
      phoneScreenshot: async () => { throw new Error('private'); },
    },
    fetchImpl: async (_, init) => {
      results.push(...(JSON.parse(init.body).commandResults || []));
      const batch = commands.splice(0);
      return { ok: true, status: 200, json: async () => ({ commands: batch }) };
    },
  });
  const first = await sync.beat();
  assert.deepEqual(first.results.map(r => r.result.async), [true, true, true]);
  await new Promise(resolve => setImmediate(resolve));
  await sync.beat();
  sync.stop();
  const byAction = Object.fromEntries(results.map(r => [r.action, r]));
  assert.equal(byAction.phone_snapshot.tree, '@e1 button\n@e2 input [redacted]');
  assert.equal(byAction.phone_action.code, 'PHONE_HIGH_RISK_BLOCKED');
  assert.equal(byAction.phone_action.sent, true);
  assert.equal(byAction.phone_screenshot.sessionId, 'current');
  assert.equal(byAction.phone_screenshot.ok, false);
  assert.doesNotMatch(JSON.stringify(results), /private/);
});
