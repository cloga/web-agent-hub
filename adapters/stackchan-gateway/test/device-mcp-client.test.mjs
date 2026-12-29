import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractMcpToolText,
  parseMcpJsonResult,
  createDeviceMcpClient,
} from '../src/deviceMcpClient.mjs';
import { createHardwareController } from '../src/deviceSpeaker.mjs';

function createMockDevice({ id = 'stackchan-test', mcpSupported = true, readyState = 'open', onSendJson = null } = {}) {
  const sent = [];
  const device = {
    id,
    mcpSupported,
    conn: {
      readyState,
      sendJson(msg) {
        sent.push(msg);
        onSendJson?.(msg, device);
      },
      sendBinary() {},
    },
  };
  return { device, sent };
}

test('extractMcpToolText and parseMcpJsonResult handle MCP content blocks, primitives, objects, and invalid JSON', () => {
  assert.equal(
    extractMcpToolText({ content: [{ type: 'text', text: '{"battery":{"level":85}}' }] }),
    '{"battery":{"level":85}}',
  );
  assert.equal(
    extractMcpToolText({
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', data: 'ignored' },
        { type: 'text', text: 'second' },
      ],
    }),
    'first\nsecond',
  );
  assert.equal(extractMcpToolText('plain text'), 'plain text');
  assert.equal(extractMcpToolText(true), 'true');
  assert.equal(extractMcpToolText(42), '42');
  assert.equal(extractMcpToolText(0), '0');
  assert.equal(extractMcpToolText(null), '');
  assert.equal(extractMcpToolText(undefined), '');

  assert.deepEqual(
    parseMcpJsonResult({ content: [{ type: 'text', text: '{"screen":{"brightness":72}}' }] }),
    { screen: { brightness: 72 } },
  );
  assert.deepEqual(parseMcpJsonResult('[{"id":1,"message":"tea"}]'), [{ id: 1, message: 'tea' }]);
  assert.deepEqual(parseMcpJsonResult({ battery: { level: 90, charging: true } }), { battery: { level: 90, charging: true } });
  assert.deepEqual(parseMcpJsonResult([{ id: 2 }]), [{ id: 2 }]);
  assert.equal(parseMcpJsonResult(true), true);
  assert.equal(parseMcpJsonResult(false), false);
  assert.equal(parseMcpJsonResult(12), 12);
  assert.equal(parseMcpJsonResult({ content: [{ type: 'text', text: '12' }] }), 12);
  assert.equal(parseMcpJsonResult('not-valid-json'), null);
  assert.equal(parseMcpJsonResult({ content: [{ type: 'text', text: '{broken' }] }), null);
  assert.equal(parseMcpJsonResult(''), null);
  assert.equal(parseMcpJsonResult(null), null);
  assert.equal(parseMcpJsonResult(undefined), null);
});

test('createDeviceMcpClient: tools/call success, error, isError, timeout, abort, clearDevice, and multi-page tools/list', async () => {
  const client = createDeviceMcpClient({ defaultTimeoutMs: 200, logger: { debug() {}, warn() {} } });

  // Disconnected and non-MCP errors
  const { device: closedDev } = createMockDevice({ readyState: 'closed' });
  await assert.rejects(
    () => client.callTool(closedDev, 'self.get_device_status', {}),
    (err) => err.code === 'DEVICE_NOT_CONNECTED',
  );
  const { device: nonMcpDev } = createMockDevice({ mcpSupported: false });
  await assert.rejects(
    () => client.callTool(nonMcpDev, 'self.get_device_status', {}),
    (err) => err.code === 'MCP_UNSUPPORTED',
  );

  // Successful tools/call + unmatched ID returns false
  const { device, sent } = createMockDevice();
  const pendingOk = client.callTool(device, 'self.get_device_status', {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'mcp');
  assert.equal(sent[0].payload.jsonrpc, '2.0');
  assert.equal(sent[0].payload.method, 'tools/call');
  assert.equal(sent[0].payload.id, 10000);
  assert.deepEqual(sent[0].payload.params, { name: 'self.get_device_status', arguments: {} });
  assert.equal(client.handleMessage(device, { id: 99999, result: {} }), false);
  assert.equal(
    client.handleMessage(device, {
      jsonrpc: '2.0',
      id: sent[0].payload.id,
      result: { content: [{ type: 'text', text: '{"ok":true}' }] },
    }),
    true,
  );
  const okResult = await pendingOk;
  assert.deepEqual(parseMcpJsonResult(okResult), { ok: true });

  // JSON-RPC error rejection
  const pendingRpcErr = client.callTool(device, 'self.system.power_off', { delay_ms: 500 });
  const rpcErrReq = sent[sent.length - 1];
  assert.equal(
    client.handleMessage(device, {
      jsonrpc: '2.0',
      id: rpcErrReq.payload.id,
      error: { code: -32601, message: 'Unknown tool: self.system.power_off' },
    }),
    true,
  );
  await assert.rejects(
    () => pendingRpcErr,
    (err) => err.code === 'MCP_TOOL_ERROR' && /Unknown tool/.test(err.message),
  );

  // MCP result.isError === true rejection
  const pendingIsErr = client.callTool(device, 'self.robot.stop_reminder', { id: 99 });
  const isErrReq = sent[sent.length - 1];
  assert.equal(
    client.handleMessage(device, {
      jsonrpc: '2.0',
      id: isErrReq.payload.id,
      result: { isError: true, content: [{ type: 'text', text: 'Reminder not found' }] },
    }),
    true,
  );
  await assert.rejects(
    () => pendingIsErr,
    (err) => err.code === 'MCP_TOOL_ERROR' && err.message === 'Reminder not found',
  );

  // Timeout rejection
  await assert.rejects(
    () => client.callTool(device, 'self.get_device_status', {}, { timeoutMs: 30 }),
    (err) => err.code === 'MCP_TIMEOUT',
  );

  // Pre-aborted and in-flight AbortSignal rejection
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => client.callTool(device, 'self.get_device_status', {}, { signal: preAborted.signal }),
    (err) => err.code === 'ABORTED',
  );
  const inFlightAbort = new AbortController();
  const pendingAborted = client.callTool(device, 'self.get_device_status', {}, { signal: inFlightAbort.signal, timeoutMs: 2000 });
  const abortReq = sent[sent.length - 1];
  inFlightAbort.abort();
  await assert.rejects(() => pendingAborted, (err) => err.code === 'ABORTED');
  assert.equal(client.handleMessage(device, { id: abortReq.payload.id, result: true }), false);

  // clearDevice rejects all in-flight requests on disconnect
  const p1 = client.callTool(device, 'self.get_device_status', {}, { timeoutMs: 5000 });
  const p2 = client.callTool(device, 'self.robot.get_reminders', {}, { timeoutMs: 5000 });
  const clearedCount = client.clearDevice(device, 'Socket closed');
  assert.equal(clearedCount, 2);
  await assert.rejects(() => p1, (err) => err.code === 'DEVICE_DISCONNECTED' && err.message === 'Socket closed');
  await assert.rejects(() => p2, (err) => err.code === 'DEVICE_DISCONNECTED' && err.message === 'Socket closed');

  // Multi-page tools/list pagination (including stopping on repeated cursor)
  const listRequests = [];
  const { device: pagedDev } = createMockDevice({
    id: 'paged-bot',
    onSendJson(msg, dev) {
      if (msg.type !== 'mcp' || msg.payload?.method !== 'tools/list') return;
      listRequests.push(msg.payload.params);
      const cursor = msg.payload.params?.cursor || '';
      queueMicrotask(() => {
        if (!cursor) {
          client.handleMessage(dev, {
            id: msg.payload.id,
            result: {
              tools: [{ name: 'self.get_device_status' }, { name: 'self.screen.set_brightness' }],
              nextCursor: 'page-2',
            },
          });
        } else if (cursor === 'page-2') {
          client.handleMessage(dev, {
            id: msg.payload.id,
            result: {
              tools: [{ name: 'self.robot.create_reminder' }, { name: 'self.system.power_off' }],
              nextCursor: 'page-2', // repeated cursor must terminate loop
            },
          });
        }
      });
    },
  });
  const tools = await client.listTools(pagedDev, { withUserTools: true });
  assert.equal(listRequests.length, 2);
  assert.deepEqual(listRequests[0], { withUserTools: true });
  assert.deepEqual(listRequests[1], { cursor: 'page-2', withUserTools: true });
  assert.deepEqual(tools, [
    'self.get_device_status',
    'self.screen.set_brightness',
    'self.robot.create_reminder',
    'self.system.power_off',
  ]);
  assert.ok(pagedDev.mcpTools instanceof Set);
  assert.equal(pagedDev.mcpTools.has('self.system.power_off'), true);
});

test('createHardwareController: status, brightness memory + sleep/wake across reconnect, theme, reminders, and powerOffDevice', async () => {
  const devices = new Map();
  let gazeCalls = 0;
  const mockGaze = {
    applyStatePosture() { gazeCalls += 1; },
    setTarget() { gazeCalls += 1; },
    resetTarget() { gazeCalls += 1; },
  };
  const ctrl = createHardwareController({
    devices,
    gazeCtrl: mockGaze,
    logger: { debug() {}, warn() {}, info() {} },
  });

  // Auto-responder helper for device MCP requests
  const responderState = {
    statusResponse: {
      audio_speaker: { volume: 70 },
      screen: { brightness: 65, theme: 'dark' },
      battery: { level: 82, charging: false },
      network: { type: 'wifi', ssid: 'HomeNet', signal: 'strong' },
    },
    reminders: [{ id: 1, duration_ms: 300000, message: 'Stretch', repeat: false }],
    nextReminderId: 2,
    tools: ['self.get_device_status', 'self.screen.set_brightness', 'self.system.power_off'],
    powerOffError: null,
    suppressToolsList: false,
  };

  function makeConnectedDevice(id = 'sc-smart-1') {
    return createMockDevice({
      id,
      onSendJson(msg, dev) {
        if (msg.type !== 'mcp') return;
        const { id: rpcId, method, params } = msg.payload || {};
        if (method === 'tools/list') {
          if (responderState.suppressToolsList) return;
          queueMicrotask(() => {
            ctrl.handleMcpResponse(dev, {
              id: rpcId,
              result: { tools: responderState.tools.map((name) => ({ name })) },
            });
          });
          return;
        }
        if (method !== 'tools/call') return;
        const tool = params?.name;
        const args = params?.arguments || {};
        queueMicrotask(() => {
          if (tool === 'self.get_device_status') {
            ctrl.handleMcpResponse(dev, {
              id: rpcId,
              result: { content: [{ type: 'text', text: JSON.stringify(responderState.statusResponse) }] },
            });
          } else if (tool === 'self.robot.create_reminder') {
            const createdId = responderState.nextReminderId++;
            responderState.reminders.push({
              id: createdId,
              duration_ms: args.duration_seconds * 1000,
              message: args.message,
              repeat: args.repeat,
            });
            ctrl.handleMcpResponse(dev, {
              id: rpcId,
              result: { content: [{ type: 'text', text: String(createdId) }] },
            });
          } else if (tool === 'self.robot.get_reminders') {
            ctrl.handleMcpResponse(dev, {
              id: rpcId,
              result: { content: [{ type: 'text', text: JSON.stringify(responderState.reminders) }] },
            });
          } else if (tool === 'self.robot.stop_reminder') {
            const idx = responderState.reminders.findIndex((r) => r.id === args.id);
            const ok = idx !== -1;
            if (ok) responderState.reminders.splice(idx, 1);
            ctrl.handleMcpResponse(dev, {
              id: rpcId,
              result: { content: [{ type: 'text', text: String(ok) }] },
            });
          } else if (tool === 'self.system.power_off') {
            if (responderState.powerOffError) {
              ctrl.handleMcpResponse(dev, { id: rpcId, error: responderState.powerOffError });
            } else {
              ctrl.handleMcpResponse(dev, { id: rpcId, result: { content: [{ type: 'text', text: 'true' }] } });
            }
          }
        });
      },
    });
  }

  const { device: dev1, sent: sent1 } = makeConnectedDevice('sc-smart-1');
  devices.set(dev1.id, dev1);

  // discoverMcpTools + deviceHasMcpTool
  const discovered = await ctrl.discoverMcpTools(dev1);
  assert.deepEqual(discovered, ['self.get_device_status', 'self.screen.set_brightness', 'self.system.power_off']);
  assert.equal(ctrl.deviceHasMcpTool(dev1, 'self.system.power_off'), true);
  assert.equal(ctrl.deviceHasMcpTool(dev1, 'self.nonexistent'), false);

  // discoverMcpTools catches errors softly and returns []
  responderState.suppressToolsList = true;
  const { device: silentDev } = makeConnectedDevice('sc-silent');
  const silentTools = await ctrl.discoverMcpTools(silentDev, { timeoutMs: 25 });
  assert.deepEqual(silentTools, []);
  assert.equal(ctrl.deviceHasMcpTool(silentDev, 'self.system.power_off'), false);
  responderState.suppressToolsList = false;

  // getDeviceStatus parses battery & brightness and remembers non-zero brightness
  assert.equal(ctrl.getRememberedBrightness(dev1), 80);
  const statusRes = await ctrl.getDeviceStatus(dev1);
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status.battery.level, 82);
  assert.equal(statusRes.status.screen.brightness, 65);
  assert.equal(ctrl.getRememberedBrightness(dev1), 65);

  // setScreenBrightness clamps 0..100 and updates memory
  assert.equal(ctrl.setScreenBrightness(dev1, 'invalid').ok, false);
  const brRes = ctrl.setScreenBrightness(dev1, 120);
  assert.deepEqual(brRes, { ok: true, brightness: 100 });
  assert.equal(ctrl.getRememberedBrightness(dev1), 100);
  assert.deepEqual(ctrl.setScreenBrightness(dev1, 45), { ok: true, brightness: 45 });
  assert.equal(ctrl.getRememberedBrightness(dev1), 45);

  // sleepDevice({ screenOff: true }) stops pulse, zeros LED & head directly (without gaze), reads status, turns screen off
  responderState.statusResponse.screen.brightness = 55;
  sent1.length = 0;
  gazeCalls = 0;
  const sleepRes = await ctrl.sleepDevice(dev1, { screenOff: true });
  assert.deepEqual(sleepRes, { ok: true, screenOff: true, restoreBrightness: 55 });
  assert.equal(gazeCalls, 0);
  const sleepTools = sent1
    .filter((m) => m.type === 'mcp' && m.payload.method === 'tools/call')
    .map((m) => ({ name: m.payload.params.name, args: m.payload.params.arguments }));
  assert.deepEqual(sleepTools, [
    { name: 'self.robot.set_led_color', args: { red: 0, green: 0, blue: 0 } },
    { name: 'self.robot.set_head_angles', args: { yaw: 0, pitch: 0, speed: 150 } },
    { name: 'self.get_device_status', args: {} },
    { name: 'self.screen.set_brightness', args: { brightness: 0 } },
  ]);

  // Simulate WebSocket disconnect & reconnect with a brand-new device object sharing the same id
  dev1.conn.readyState = 'closed';
  ctrl.clearDeviceMcp(dev1, 'Disconnected for sleep');
  const { device: dev1Reconnected, sent: sentReconnected } = makeConnectedDevice('sc-smart-1');
  devices.set(dev1Reconnected.id, dev1Reconnected);

  const restoreRes = ctrl.restoreScreenOnWake(dev1Reconnected);
  assert.deepEqual(restoreRes, { restored: true, brightness: 55 });
  assert.equal(sentReconnected.length, 1);
  assert.equal(sentReconnected[0].payload.params.name, 'self.screen.set_brightness');
  assert.deepEqual(sentReconnected[0].payload.params.arguments, { brightness: 55 });
  // Second wake call is a no-op once restored
  assert.deepEqual(ctrl.restoreScreenOnWake(dev1Reconnected), { restored: false });

  // setScreenTheme validation and dispatch
  assert.equal(ctrl.setScreenTheme(dev1Reconnected, 'neon').ok, false);
  assert.deepEqual(ctrl.setScreenTheme(dev1Reconnected, 'Dark'), { ok: true, theme: 'dark' });
  assert.deepEqual(ctrl.setScreenTheme(dev1Reconnected, 'light'), { ok: true, theme: 'light' });
  const lastThemeCall = sentReconnected[sentReconnected.length - 1];
  assert.equal(lastThemeCall.payload.params.name, 'self.screen.set_theme');
  assert.deepEqual(lastThemeCall.payload.params.arguments, { theme: 'light' });

  // Reminders: create, list, stop
  const createRes = await ctrl.createReminder(dev1Reconnected, { durationSeconds: 999999, message: 'Drink water', repeat: true });
  assert.deepEqual(createRes, { ok: true, id: 2, durationSeconds: 86400, message: 'Drink water', repeat: true });
  const listRes = await ctrl.getReminders(dev1Reconnected);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.reminders.length, 2);
  assert.equal(listRes.reminders[1].id, 2);
  const stopRes = await ctrl.stopReminder(dev1Reconnected, 2);
  assert.deepEqual(stopRes, { ok: true, id: 2 });
  const stopMissing = await ctrl.stopReminder(dev1Reconnected, 999);
  assert.equal(stopMissing.ok, false);

  // powerOffDevice: supported firmware
  dev1Reconnected.mcpTools = new Set(['self.get_device_status', 'self.system.power_off']);
  sentReconnected.length = 0;
  const powerOk = await ctrl.powerOffDevice(dev1Reconnected, { delayMs: 0 });
  assert.deepEqual(powerOk, { ok: true });
  const powerCalls = sentReconnected.map((m) => ({ name: m.payload.params.name, args: m.payload.params.arguments }));
  assert.deepEqual(powerCalls, [
    { name: 'self.robot.set_led_color', args: { red: 0, green: 0, blue: 0 } },
    { name: 'self.robot.set_head_angles', args: { yaw: 0, pitch: 0, speed: 150 } },
    { name: 'self.system.power_off', args: { delay_ms: 0 } },
  ]);

  // powerOffDevice: unsupported firmware caught via discovered mcpTools Set
  dev1Reconnected.mcpTools = new Set(['self.get_device_status', 'self.reboot']);
  sentReconnected.length = 0;
  const powerUnsupportedCached = await ctrl.powerOffDevice(dev1Reconnected);
  assert.equal(powerUnsupportedCached.ok, false);
  assert.equal(powerUnsupportedCached.unsupported, true);
  assert.equal(sentReconnected.length, 0);

  // powerOffDevice: unsupported firmware caught via JSON-RPC Unknown tool when mcpTools not yet populated
  delete dev1Reconnected.mcpTools;
  responderState.powerOffError = { code: -32601, message: 'Unknown tool: self.system.power_off' };
  const powerUnsupportedRpc = await ctrl.powerOffDevice(dev1Reconnected, { delayMs: 2500 });
  assert.equal(powerUnsupportedRpc.ok, false);
  assert.equal(powerUnsupportedRpc.unsupported, true);
  assert.match(powerUnsupportedRpc.error, /Unknown tool/);

  // sleepDevice({ screenOff: true }) falls back to remembered brightness when status times out,
  // and explicit non-zero setScreenBrightness cancels pending wake restore.
  const { device: silentSleepDev, sent: silentSleepSent } = createMockDevice({ id: 'sc-timeout-sleep' });
  ctrl.setScreenBrightness(silentSleepDev, 70);
  silentSleepSent.length = 0;
  const fallbackSleep = await ctrl.sleepDevice(silentSleepDev, { screenOff: true, statusTimeoutMs: 25 });
  assert.deepEqual(fallbackSleep, { ok: true, screenOff: true, restoreBrightness: 70 });
  assert.equal(silentSleepSent[silentSleepSent.length - 1].payload.params.name, 'self.screen.set_brightness');
  assert.deepEqual(silentSleepSent[silentSleepSent.length - 1].payload.params.arguments, { brightness: 0 });
  ctrl.setScreenBrightness(silentSleepDev, 40);
  assert.deepEqual(ctrl.restoreScreenOnWake(silentSleepDev), { restored: false });

  // rememberScreenOffForWake clamps low prior brightness to >= 10
  assert.equal(ctrl.rememberScreenOffForWake(silentSleepDev, 3), 10);
  const lowRestore = ctrl.restoreScreenOnWake(silentSleepDev);
  assert.deepEqual(lowRestore, { restored: true, brightness: 10 });

  // sleepDevice({ screenOff: true, signal }) aborted mid-getDeviceStatus must NOT set brightness=0 or arm wakeRestoreBrightness
  const { device: abortSleepDev, sent: abortSleepSent } = createMockDevice({ id: 'sc-abort-sleep' });
  const sleepAc = new AbortController();
  const sleepPending = ctrl.sleepDevice(abortSleepDev, { screenOff: true, statusTimeoutMs: 500, signal: sleepAc.signal });
  setTimeout(() => sleepAc.abort(new Error('user barge-in')), 15);
  const abortSleepRes = await sleepPending;
  assert.equal(abortSleepRes.ok, false);
  assert.equal(abortSleepRes.aborted, true);
  assert.equal(abortSleepSent.some((m) => m.payload?.params?.name === 'self.screen.set_brightness'), false);
  assert.deepEqual(ctrl.restoreScreenOnWake(abortSleepDev), { restored: false });

  // sleepDevice({ screenOff: true }) if socket closes mid-getDeviceStatus must NOT arm wakeRestoreBrightness
  const { device: closeSleepDev, sent: closeSleepSent } = createMockDevice({ id: 'sc-close-sleep' });
  const closePending = ctrl.sleepDevice(closeSleepDev, { screenOff: true, statusTimeoutMs: 500 });
  setTimeout(() => { closeSleepDev.conn.readyState = 'closed'; ctrl.clearDeviceMcp(closeSleepDev, 'closed'); }, 15);
  const closeSleepRes = await closePending;
  assert.equal(closeSleepRes.ok, false);
  assert.equal(closeSleepSent.some((m) => m.payload?.params?.name === 'self.screen.set_brightness'), false);
  closeSleepDev.conn.readyState = 'open';
  assert.deepEqual(ctrl.restoreScreenOnWake(closeSleepDev), { restored: false });
});
