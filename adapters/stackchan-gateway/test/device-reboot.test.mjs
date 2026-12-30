import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDeviceHealthStore } from '../src/deviceHealth.mjs';
import { createDeviceRebootController, resolveRebootConfirmation } from '../src/deviceReboot.mjs';
import { createHardwareController } from '../src/deviceSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHttpControlClient, createStackChanMcpServer } from '../src/mcpServer.mjs';
import { executeLayer1VoiceCommand, parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';

const rebootTool = 'self.reboot';

function voiceFixture({ gatePolicy = 'off', profileCount = 0, mode = 'auto', playSpeech = () => ({ sentPackets: 1 }), discover } = {}) {
  const calls = [];
  const device = { id: 'robot-a', mcpSupported: true, mode, conn: { readyState: 'open' }, pendingReboot: null };
  let time = 0;
  const hardwareCtrl = {
    checkDeviceRebootSupport: discover || (async () => ({ ok: true })),
    rebootDevice: async () => { calls.push(['reboot']); return { ok: true, delivery: 'acknowledged' }; },
  };
  const speakToDevice = async (_device, text) => { calls.push(text); return playSpeech(text); };
  const deviceHealth = createDeviceHealthStore({ nowImpl: () => time, logger: {} });
  const { requestDeviceReboot } = createDeviceRebootController({ hardwareCtrl, deviceHealth, speakToDevice });
  const context = {
    device, now: () => new Date(time), hardwareCtrl, requestDeviceReboot, speakToDevice,
    speakerProfiles: { getInfo: () => ({ gatePolicy, profileCount }) },
    resumeAutoListening: () => calls.push('resume'), setIdle: () => calls.push('idle'), logger: {},
  };
  const say = async (text, speakerMatch = null) => {
    const cmd = resolveRebootConfirmation(device, (pendingRebootActive) => parseLayer1VoiceCommand(text, { pendingRebootActive }), time);
    if (cmd.type === 'power') await executeLayer1VoiceCommand(cmd, { ...context, speakerMatch });
    return cmd;
  };
  return { calls, device, deviceHealth, context, say, requestDeviceReboot, advance: (ms) => { time += ms; } };
}

test('Layer-1 requests, confirms, cancels and rejects expired device reboots', async () => {
  for (const phrase of ['重启自己', '重启设备', '重启机器人', '重启小智', '重启一下', '重新启动机器人', 'reboot']) {
    assert.equal(parseLayer1VoiceCommand(phrase).action, 'reboot_request', phrase);
  }
  assert.equal(parseLayer1VoiceCommand('重启网关').matched, false);
  const f = voiceFixture();
  await f.say('重启一下');
  assert.equal(f.device.pendingReboot?.expiresAt, 20_000);
  assert.match(f.calls[0], /确认重启或取消/u);
  assert.equal(f.calls[1], 'resume');
  await f.say('取消');
  assert.equal(f.device.pendingReboot, null);
  assert.match(f.calls.at(-2), /已取消重启/u);
  await f.say('重启设备');
  await f.say('今天天气不错');
  assert.equal(f.device.pendingReboot, null);
  await f.say('确认重启');
  assert.ok(!f.calls.some(Array.isArray));
  await f.say('reboot');
  f.advance(20_000);
  assert.notEqual((await f.say('confirm')).action, 'reboot_confirm');
  assert.equal(f.device.pendingReboot, null);
  assert.ok(!f.calls.some(Array.isArray));
  await f.say('重启小智');
  await f.say('好的');
  assert.match(f.calls.at(-2), /马上重启设备/u);
  assert.deepEqual(f.calls.at(-1), ['reboot']);
  assert.equal(f.device.pendingReboot, null);
});

test('inactive confirmation and cancellation restore feedback without arming or dispatching', async () => {
  for (const [mode, feedback] of [['auto', 'resume'], ['manual', 'idle']]) {
    const f = voiceFixture({ mode });
    for (const phrase of ['确认重启', '确定重启', '重启吧', '取消重启', '不重启', '别重启']) {
      assert.equal((await f.say(phrase)).action, 'reboot_inactive', phrase);
      assert.equal(f.calls.at(-1), feedback, phrase);
    }
    await f.say('重启设备');
    f.advance(20_000);
    assert.equal((await f.say('取消重启')).action, 'reboot_inactive');
    assert.equal(f.calls.at(-1), feedback);
    assert.equal(f.device.pendingReboot, null);
    assert.ok(!f.calls.some(Array.isArray));
    await f.say('重启设备');
    const activeConfirm = parseLayer1VoiceCommand('确认重启', { pendingRebootActive: true });
    f.advance(20_000);
    await executeLayer1VoiceCommand(activeConfirm, f.context);
    assert.equal(f.calls.at(-1), feedback, 'expiry between parsing and execution still restores feedback');
    assert.ok(!f.calls.some(Array.isArray));
  }
});

test('failed or throwing reboot prompt does not arm confirmation or stop auto listening', async () => {
  const f = voiceFixture({ playSpeech: () => ({ sentPackets: 0, ttsErrors: 1 }) });
  await f.say('重启设备');
  assert.equal(f.device.pendingReboot, null);
  assert.equal(f.calls.at(-1), 'resume');
  const failed = voiceFixture({ playSpeech: () => { throw new Error('TTS unavailable'); } });
  await assert.rejects(() => failed.say('重启设备'), /TTS unavailable/);
  assert.equal(failed.device.pendingReboot, null);
  assert.equal(failed.calls.at(-1), 'resume');
});

test('an HTTP reboot invalidates an in-progress voice prompt and holds the device lock', async () => {
  const prompt = Promise.withResolvers();
  const promptStarted = Promise.withResolvers();
  const f = voiceFixture({ playSpeech: () => { promptStarted.resolve(); return prompt.promise; } });
  const voice = f.say('重启设备');
  await promptStarted.promise;
  assert.equal((await f.requestDeviceReboot(f.device, { source: 'http', announce: false })).ok, true);
  assert.equal((await f.requestDeviceReboot(f.device, { source: 'mcp', announce: false })).ok, false);
  prompt.resolve({ sentPackets: 1 });
  await voice;
  assert.equal(f.device.pendingReboot, null);
  assert.equal(f.calls.filter(Array.isArray).length, 1);
  assert.equal(f.calls.filter((call) => call === 'resume').length, 0);
});

test('a newer power transition during discovery prevents dispatch and keeps its feedback guard', async () => {
  const discovery = Promise.withResolvers();
  const f = voiceFixture({ discover: () => discovery.promise });
  const reboot = f.requestDeviceReboot(f.device, { source: 'http', announce: false });
  const otherTransition = Date.now() + 10_000;
  f.device.powerTransitionUntil = otherTransition;
  discovery.resolve({ ok: true });
  assert.equal((await reboot).ok, false);
  assert.equal(f.device.powerTransitionUntil, otherTransition);
  assert.ok(!f.calls.some(Array.isArray));
});

test('an uncertain send resumes auto listening without releasing the duplicate-reboot cooldown', async () => {
  const f = voiceFixture();
  f.context.hardwareCtrl.rebootDevice = async () => ({ ok: false, uncertain: true, error: 'Timed out awaiting receipt' });
  await f.say('重启设备');
  await f.say('确认重启');
  assert.match(f.calls.at(-2), /暂时无法确认/u);
  assert.equal(f.calls.at(-1), 'resume');
  assert.ok(f.device.powerTransitionUntil > Date.now());
  assert.equal(f.deviceHealth.getSnapshot().lastDeviceReboot.delivery, 'uncertain');
});

test('voice reboot requires a verified speaker on both legs with tag or enrolled_only', async () => {
  const alice = { matched: true, speakerName: 'Alice' };
  for (const gatePolicy of ['tag', 'enrolled_only']) {
    const f = voiceFixture({ gatePolicy, profileCount: 1 });
    for (const match of [{ matched: false }, null, { ...alice, sticky: true }]) {
      await f.say('重启设备', match);
      assert.equal(f.device.pendingReboot, null);
      assert.ok(f.calls.some((line) => /只有已登记的家人/u.test(line)));
    }
    await f.say('重启设备', alice);
    assert.equal(f.device.pendingReboot?.requestedBy, 'Alice');
    await f.say('确认重启', { matched: false });
    assert.equal(f.device.pendingReboot, null);
    assert.ok(!f.calls.some(Array.isArray));
    await f.say('重启设备', alice);
    await f.say('confirm', alice);
    assert.deepEqual(f.calls.at(-1), ['reboot']);
    assert.equal(f.deviceHealth.getSnapshot().lastDeviceReboot.requestedBy, 'Alice');
  }
  for (const opts of [{ gatePolicy: 'tag', profileCount: 0 }, { gatePolicy: 'off', profileCount: 1 }]) {
    const f = voiceFixture(opts);
    await f.say('重启设备', { matched: false });
    assert.ok(f.device.pendingReboot);
    assert.ok(!f.calls.some(Array.isArray));
  }
});

test('a failed announcement or an ambiguous or preserved HTTP target cannot cause a reboot', async () => {
  const first = { id: 'one', conn: { readyState: 'open' } };
  const second = { id: 'two', conn: { readyState: 'open' } };
  const devices = new Map([[first.id, first], [second.id, second]]);
  let rebootCalls = 0;
  const deviceHealth = createDeviceHealthStore({ logger: {} });
  const { controlDeviceReboot } = createDeviceRebootController({
    devices, getPreservedDevices: () => [{ deviceId: 'old' }], deviceHealth,
    hardwareCtrl: {
      checkDeviceRebootSupport: async () => ({ ok: true }),
      rebootDevice: async () => { rebootCalls += 1; return { ok: true }; },
    },
    speakToDevice: async () => ({ sentPackets: 1, ttsMuted: true }),
  });
  assert.match((await controlDeviceReboot({}, 'http')).error, /Specify deviceId/);
  assert.match((await controlDeviceReboot({ deviceId: 'old' }, 'http')).error, /draining gateway/);
  assert.match((await controlDeviceReboot({ deviceId: 'one' }, 'http')).error, /announcement was not played/);
  assert.equal(first.powerTransitionUntil, 0);
  assert.equal(deviceHealth.getSnapshot().lastDeviceReboot, null);
  assert.equal(rebootCalls, 0);
});

test('hardware reboot discovers the firmware user tool and distinguishes ack, disconnect and failure', async () => {
  for (const outcome of ['ack', 'abort_after_send', 'disconnect', 'send_failure', 'error', 'unsupported', 'offline', 'timeout']) {
    const sent = [];
    const abort = new AbortController();
    const hardware = createHardwareController({ devices: new Map(), logger: {} });
    const device = {
      id: 'robot-a', mcpSupported: true, mcpTools: new Set(['self.get_device_status']),
      conn: {
        readyState: outcome === 'offline' ? 'closed' : 'open',
        sendJson({ payload }) {
          sent.push(payload);
          if (payload.method === 'tools/list') {
            hardware.handleMcpResponse(device, { id: payload.id, result: { tools: outcome === 'unsupported' ? [] : [{ name: rebootTool }] } });
          } else if (outcome === 'send_failure') {
            return false;
          } else if (outcome === 'disconnect') {
            device.conn.readyState = 'closed';
            hardware.clearDeviceMcp(device);
          } else if (outcome !== 'timeout') {
            if (outcome === 'abort_after_send') abort.abort();
            hardware.handleMcpResponse(device, outcome === 'error'
              ? { id: payload.id, error: { code: -32603, message: 'Reboot failed' } }
              : { id: payload.id, result: { content: [{ type: 'text', text: 'true' }], isError: false } });
          }
        },
      },
    };
    const result = await hardware.rebootDevice(device, { timeoutMs: 30, signal: abort.signal });
    assert.equal(result.ok, ['ack', 'abort_after_send', 'disconnect'].includes(outcome), outcome);
    assert.equal(Boolean(result.unsupported), outcome === 'unsupported', outcome);
    assert.equal(Boolean(result.uncertain), outcome === 'timeout', outcome);
    if (outcome === 'offline') assert.equal(sent.length, 0);
    else {
      assert.deepEqual(sent[0].params, { withUserTools: true });
      assert.equal(sent[1]?.params?.name, outcome === 'unsupported' ? undefined : rebootTool);
    }
  }
});

test('reboot health uses fresh telemetry only from the same reconnected device', () => {
  let nowMs = 1000;
  const health = createDeviceHealthStore({ nowImpl: () => nowMs, logger: {} });
  health.recordOtaCheck({ deviceId: 'robot-a', channel: 8, rssi: -65 });
  health.recordOtaCheck({ deviceId: 'robot-b', channel: 11, rssi: -80 });
  const req = health.recordDeviceReboot({ deviceId: 'robot-a', source: 'voice', requestedBy: 'Alice' });
  health.recordDeviceStatus({ deviceId: 'robot-a', channel: 9, rssi: -70 });
  health.recordOtaCheck({ deviceId: 'robot-b', channel: 10, rssi: -81 });
  assert.equal(health.getSnapshot().lastDeviceReboot.reconnectedAt, null);
  assert.equal(health.getSnapshot().lastDeviceReboot.afterChannel, null);
  assert.deepEqual([req.beforeChannel, req.beforeRssi], [8, -65]);
  health.recordDisconnect({ deviceId: 'robot-a', code: 1006 });
  nowMs += 1000;
  health.recordOtaCheck({ deviceId: 'robot-a', channel: 1, rssi: -50, resetReason: 'sw' });
  assert.equal(health.getSnapshot().lastDeviceReboot.reconnectedAt, null);
  health.recordHello({ deviceId: 'robot-a' });
  const reboot = health.getSnapshot().lastDeviceReboot;
  assert.deepEqual([reboot.afterChannel, reboot.afterRssi, reboot.afterResetReason], [1, -50, 'sw']);
  assert.equal(reboot.reconnectedAt, new Date(nowMs).toISOString());
  nowMs += 1000;
  health.recordDeviceStatus({ deviceId: 'robot-a', rssi: -48 });
  assert.equal(health.getSnapshot().lastDeviceReboot.afterRssi, -48);
});

test('gateway voice, authenticated HTTP and MCP reboot only the device and report its reconnect', { timeout: 15_000 }, async (t) => {
  const controlToken = 'test-control';
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, controlToken, lanPresenceProbe: false, downlinkPacing: false,
    streamingAsr: false, onnxVoiceprint: false, voiceprintStorePath: '', logger: {},
    speechProvider: { configured: true, async synthesize() { return { audio: Buffer.from('ID3\x03fake'), contentType: 'audio/mpeg' }; } },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0xf8, 0x01])]; } },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const baseUrl = `http://127.0.0.1:${port}`;
  const deviceId = 'aa:bb:cc:dd:ee:11';
  const health = () => gateway.getDiagnostics().hardwareHealth.lastDeviceReboot;
  const post = (path, body, headers = {}) => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const auth = { Authorization: `Bearer ${controlToken}` };
  const ota = (channel, rssi, resetCode) => post('/xiaozhi/ota/', {
    version: 2, application: { version: '1.6.2.25' }, board: { channel, rssi }, system: { reset_reason_code: resetCode },
  }, { 'Device-Id': deviceId });
  const waitFor = async (probe) => {
    const deadline = Date.now() + 2000;
    while (!probe() && Date.now() < deadline) await delay(10);
    assert.ok(probe(), 'timed out waiting for the gateway');
  };
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=${deviceId}`);
    t.after(() => ws.close());
    const messages = [];
    const send = (msg) => ws.send(JSON.stringify(msg));
    ws.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      messages.push(msg);
      const { id, method, params } = msg.payload || {};
      if (msg.type !== 'mcp' || !method) return;
      if (method === 'tools/call' && params.name === rebootTool) {
        ws.close();
        return;
      }
      const result = method === 'tools/list'
        ? { tools: params?.withUserTools ? [{ name: rebootTool }] : [] }
        : { content: [{ type: 'text', text: 'true' }] };
      send({ type: 'mcp', payload: { jsonrpc: '2.0', id, result } });
    });
    await once(ws, 'open');
    send({ type: 'hello', version: 1, features: { mcp: true } });
    await waitFor(() => messages.some((msg) => msg.type === 'hello'));
    return {
      ws, messages,
      say: (text) => send({ type: 'listen', state: 'stop', text }),
      autoListen: () => send({ type: 'listen', state: 'start', mode: 'auto' }),
      close: async () => { const closed = once(ws, 'close'); ws.close(); await closed; },
    };
  };
  const isReboot = (msg) => msg.type === 'mcp' && msg.payload?.params?.name === rebootTool;
  const stoppedSpeech = (messages, from = 0) => messages.findIndex((msg, i) => i >= from && msg.type === 'tts' && msg.state === 'stop');

  assert.equal((await ota(8, -65, 1)).status, 200);
  let dev = await connect();
  assert.equal((await post('/control/reboot', { announce: false })).status, 401);
  assert.equal((await post('/control/reboot', { deviceId: 'unknown', announce: false }, auth)).status, 400);
  assert.ok(!dev.messages.some(isReboot));
  dev.autoListen();
  const isListening = () => gateway.getStatus().connectedDevices.find((device) => device.deviceId === deviceId)?.listening;
  await waitFor(isListening);
  dev.say('重启设备');
  await waitFor(() => stoppedSpeech(dev.messages) >= 0);
  dev.say('现在几点');
  const previousStop = stoppedSpeech(dev.messages);
  await waitFor(() => stoppedSpeech(dev.messages, previousStop + 1) >= 0);
  dev.say('确认重启');
  await waitFor(() => dev.messages.some((msg) => msg.type === 'stt' && msg.text === '确认重启'));
  await waitFor(isListening);
  assert.ok(!dev.messages.some(isReboot));
  const beforeRequest = dev.messages.length;
  dev.say('重启机器人');
  await waitFor(() => stoppedSpeech(dev.messages, beforeRequest) >= 0);
  await dev.close();

  dev = await connect();
  dev.say('确认重启');
  await waitFor(() => dev.messages.some((msg) => msg.type === 'stt' && msg.text === '确认重启'));
  assert.ok(!dev.messages.some(isReboot));
  const start = dev.messages.length;
  dev.say('reboot');
  await waitFor(() => stoppedSpeech(dev.messages, start) >= 0);
  const closed = once(dev.ws, 'close');
  const confirm = dev.messages.length;
  dev.say('yes');
  await closed;
  await waitFor(() => health()?.delivery === 'disconnected');
  assert.ok(stoppedSpeech(dev.messages, confirm) >= 0 && stoppedSpeech(dev.messages, confirm) < dev.messages.findIndex(isReboot));
  assert.equal(health().source, 'voice');
  assert.equal(health().reconnectedAt, null);

  assert.equal((await ota(1, -51, 3)).status, 200);
  dev = await connect();
  const authHealth = await fetch(`${baseUrl}/health`, { headers: auth }).then((res) => res.json());
  assert.ok(authHealth.hardwareHealth.lastDeviceReboot.reconnectedAt);
  assert.deepEqual([health().beforeChannel, health().afterChannel, health().afterRssi, health().afterResetReason], [8, 1, -51, 'sw']);

  const http = await post('/control/reboot', { reason: 'Reconnect Wi-Fi' }, auth);
  assert.equal(http.status, 200);
  assert.deepEqual(await http.json(), { ok: true, scope: 'device', deviceId, previousWifi: { channel: 1, rssi: -51 }, delivery: 'disconnected' });
  assert.ok(stoppedSpeech(dev.messages) >= 0 && stoppedSpeech(dev.messages) < dev.messages.findIndex(isReboot));
  assert.equal(health().source, 'http');

  dev = await connect();
  const rpcMessages = [];
  const mcp = createStackChanMcpServer({
    client: createHttpControlClient({ baseUrl, controlToken }), output: { write: (line) => rpcMessages.push(JSON.parse(line)) },
  });
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.match(rpcMessages[0].result.tools.find((tool) => tool.name === 'robot.reboot_device').description, /Does not restart the host/);
  await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
    name: 'robot.reboot_device', arguments: { deviceId, announce: false, reason: 'Check MCP' },
  } }));
  assert.equal(rpcMessages[1].result.isError, false);
  assert.equal(JSON.parse(rpcMessages[1].result.content[0].text).scope, 'device');
  assert.equal(health().source, 'mcp');
  assert.equal(health().reason, 'Check MCP');
  assert.equal(stoppedSpeech(dev.messages), -1);
});
