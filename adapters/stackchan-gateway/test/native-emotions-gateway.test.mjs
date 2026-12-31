import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';

import {
  deviceSupportsEmotion,
  resolveFirmwareEmotion,
  createHardwareController,
  speakToDevice,
} from '../src/deviceSpeaker.mjs';
import { TOOL_CUE_PHRASES, createThinkingCueController } from '../src/thinkingCue.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { PHOTO_POSE_CATALOG } from '../src/photoPose.mjs';

function connectMockDevice({ port, deviceId = 'sc-emotions-test' }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    const binaryMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseServerFrames = () => {
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const payload = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8'));
          textMessages.push(parsed);
          emitter.emit('json', parsed);
        } else if (opcode === 0x2) {
          const copy = Buffer.from(payload);
          binaryMessages.push(copy);
          emitter.emit('binary', copy);
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET /ws?deviceId=${encodeURIComponent(deviceId)} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const hdr = recvBuf.subarray(0, idx).toString('utf8');
        if (!hdr.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          reject(new Error(`WS upgrade failed: ${hdr.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          socket,
          textMessages,
          binaryMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          waitForJson(predicate, timeoutMs = 4000) {
            const existing = textMessages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                emitter.off('json', onMsg);
                rej(new Error('Timed out waiting for JSON message'));
              }, timeoutMs);
              const onMsg = (msg) => {
                if (predicate(msg)) {
                  clearTimeout(timer);
                  emitter.off('json', onMsg);
                  res(msg);
                }
              };
              emitter.on('json', onMsg);
            });
          },
          reset() {
            textMessages.length = 0;
            binaryMessages.length = 0;
          },
          close() {
            socket.destroy();
          },
        });
        parseServerFrames();
        return;
      }
      parseServerFrames();
    });
    socket.on('error', reject);
  });
}

async function waitForCondition(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(predicate(), 'Timed out waiting for condition');
}

function createTestGatewayWithToolHook(options = {}) {
  let emitTool = null;
  let turnStarted = Promise.withResolvers();
  let releaseTurn = Promise.withResolvers();

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_native_emo',
    pipelineMode: 'agent',
    streamingAsr: false,
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    downlinkPacing: false,
    toolCue: true,
    thinkingCue: false,
    speechProvider: {
      configured: true,
      getProvider: () => 'volcengine',
      getTtsProvider: () => 'volcengine',
      getVoice: () => 'zh_female_test',
      async synthesize(text) {
        return { audio: Buffer.from(`ID3\x03${text}`), mime: 'audio/mpeg' };
      },
      async transcribe() {
        return { text: '' };
      },
    },
    audioCodec: {
      async encodeAudioToOpus() {
        return [Buffer.from([0x18, 0x01])];
      },
    },
    hubClient: {
      configured: true,
      async sendTurn() {
        return { sessionId: 's_native_emo', turnId: 't_native_emo' };
      },
      async subscribeTurnDeltas(_sid, _tid, { onTool }) {
        emitTool = onTool;
        turnStarted.resolve();
        return { close() {} };
      },
      async waitForTurnReply(_sid, _tid, { signal } = {}) {
        await new Promise((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener('abort', resolve, { once: true });
          releaseTurn.promise.then(resolve);
        });
        if (signal?.aborted) return { status: 'aborted', content: '' };
        return { status: 'completed', content: '结果已经查好了。' };
      },
      async stopTurn() {
        return { ok: true };
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    ...options,
  });

  return {
    gateway,
    getEmitTool: () => emitTool,
    waitTurnStarted: () => turnStarted.promise,
    releaseTurn: () => releaseTurn.resolve(),
    resetTurnHooks() {
      emitTool = null;
      turnStarted = Promise.withResolvers();
      releaseTurn = Promise.withResolvers();
    },
  };
}

test('voice companion sends acknowledgement before the native badge, requires visible camera indication and excludes other vision modes', { timeout: 10_000 }, async (t) => {
  const nextSample = Promise.withResolvers();
  let visionCalls = 0;
  const { gateway } = createTestGatewayWithToolHook({
    gameCompanion: {
      schedule: (fn, ms) => { if (ms === 6000) nextSample.resolve(fn); },
      cancel() {},
    },
    hubClient: { configured: true, analyzeVision() { visionCalls += 1; return { ok: true }; } },
  });
  const { port } = await gateway.start();
  t.after(() => gateway.stop());
  const dev = await connectMockDevice({ port, deviceId: 'sc-game-companion' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 2, features: { mcp: true, emotions: ['game_companion_idle'] },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');
  const tools = await dev.waitForJson((m) => m.payload?.method === 'tools/list');
  const respond = (request, result) => dev.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id: request.payload.id, result } });
  respond(tools, { tools: [{ name: 'self.camera.set_stream' }, { name: 'self.robot.set_led_color' }] });
  const camera = (m) => m.payload?.params?.name === 'self.camera.set_stream';
  const indicator = (m) => {
    const rgb = m.payload?.params?.arguments;
    return m.payload?.params?.name === 'self.robot.set_led_color' && rgb?.red === 168 && rgb?.green === 40 && rgb?.blue === 96;
  };
  const ackIndicator = (request) => respond(request, { content: [{ type: 'text', text: 'true' }] });

  dev.sendJson({ type: 'listen', state: 'stop', text: '我们来打游戏' });
  const ack = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === '好的！');
  const badge = await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'game_companion_idle');
  assert.ok(dev.textMessages.indexOf(ack) < dev.textMessages.indexOf(badge));
  const first = await dev.waitForJson(indicator);
  assert.equal(dev.textMessages.some(camera), false);
  ackIndicator(first);
  const sample = await nextSample.promise;
  await waitForCondition(() => gateway.getDiagnostics().turnTrace.byDecision.layer1_cmd === 1);

  assert.match((await gateway.startHomework()).error, /先退出陪玩/);
  const watch = await fetch(`http://127.0.0.1:${port}/control/vision-watch/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal((await watch.json()).error, 'game_companion_active');
  dev.reset();
  sample();
  const beforeCapture = await dev.waitForJson(indicator);
  assert.equal(dev.textMessages.some(camera), false);
  ackIndicator(beforeCapture);
  await dev.waitForJson((m) => camera(m) && m.payload.params.arguments.enabled === true);
  dev.sendJson({ type: 'listen', state: 'stop', text: '退出陪玩' });
  await dev.waitForJson((m) => camera(m) && m.payload.params.arguments.enabled === false);
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'neutral');
  assert.equal(visionCalls, 0);
});

test('resolveFirmwareEmotion & deviceSupportsEmotion: legacy fallback vs capability-negotiated thinking', async () => {
  // Without device or with empty/null supportedEmotions -> legacy fallback
  assert.equal(resolveFirmwareEmotion('thinking'), 'doubtful');
  assert.equal(resolveFirmwareEmotion('thinking', null), 'doubtful');
  assert.equal(resolveFirmwareEmotion('thinking', {}), 'doubtful');
  assert.equal(resolveFirmwareEmotion('thinking', { supportedEmotions: [] }), 'doubtful');
  assert.equal(resolveFirmwareEmotion('thinking', { supportedEmotions: new Set() }), 'doubtful');
  assert.equal(resolveFirmwareEmotion('curious'), 'curious');
  assert.equal(resolveFirmwareEmotion(''), 'neutral');
  assert.equal(resolveFirmwareEmotion('happy', {}), 'happy');
  assert.equal(resolveFirmwareEmotion('sad', {}), 'sad');
  assert.equal(resolveFirmwareEmotion('doubtful', {}), 'doubtful');

  // With Set or Array (case-insensitive) -> native 'thinking' enabled
  const setDev = { supportedEmotions: new Set(['thinking', 'curious']) };
  const mixedSetDev = { supportedEmotions: new Set([' Thinking ']) };
  const arrDev = { supportedEmotions: ['Thinking', 'Curious', null, 42] };
  assert.equal(deviceSupportsEmotion(setDev, 'thinking'), true);
  assert.equal(deviceSupportsEmotion(mixedSetDev, 'thinking'), true);
  assert.equal(deviceSupportsEmotion(arrDev, 'thinking'), true);
  assert.equal(deviceSupportsEmotion(arrDev, 'curious'), true);
  assert.equal(deviceSupportsEmotion(arrDev, 'sleepy'), false);

  assert.equal(resolveFirmwareEmotion('thinking', setDev), 'thinking');
  assert.equal(resolveFirmwareEmotion('THINKING', mixedSetDev), 'thinking');
  assert.equal(resolveFirmwareEmotion('thinking', arrDev), 'thinking');
  assert.equal(resolveFirmwareEmotion('curious', setDev), 'curious');
  assert.equal(resolveFirmwareEmotion('curious', arrDev), 'curious');
  assert.equal(resolveFirmwareEmotion('', arrDev), 'neutral');

  // createHardwareController & speakToDevice & thinkingCue all honor device.supportedEmotions
  const sent = [];
  const upgradedDev = {
    id: 'sc-up-unit',
    mcpSupported: true,
    listening: false,
    supportedEmotions: new Set(['thinking', 'curious']),
    conn: { readyState: 'open', sendJson: (m) => sent.push(m), sendBinary() {} },
  };
  const ctrl = createHardwareController({ devices: new Map([['sc-up-unit', upgradedDev]]) });
  ctrl.setFeedbackState(upgradedDev, 'thinking');
  assert.equal(sent[0].type, 'llm');
  assert.equal(sent[0].emotion, 'thinking');
  ctrl.stopAllPulses();

  sent.length = 0;
  await speakToDevice(upgradedDev, '让我算一下。', { emotion: 'thinking', postState: 'thinking' });
  const spokenEmotions = sent.filter((m) => m.type === 'llm').map((m) => m.emotion);
  assert.deepEqual(spokenEmotions, ['thinking', 'thinking']);

  // thinkingCue emits 'thinking' on upgraded device and 'doubtful' on legacy device
  sent.length = 0;
  const cue = createThinkingCueController({
    enabled: true,
    delayMs: 15,
    phrases: { normal: ['嗯，我想想。'], tool: ['好，我查一下。'] },
    logger: { debug() {}, warn() {} },
  });
  const handle = cue.startTurnCue({ device: upgradedDev, isDeepOrTool: false });
  await new Promise((r) => setTimeout(r, 40));
  await handle.waitForIdle();
  assert.equal(sent.find((m) => m.type === 'llm')?.emotion, 'thinking');
});

test('gateway integration (legacy device): MCP initialize without capabilities.emotions falls back to doubtful on listen:stop and tool cue', async (t) => {
  const ctx = createTestGatewayWithToolHook();
  const addr = await ctx.gateway.start();
  t.after(async () => {
    ctx.releaseTurn();
    await ctx.gateway.stop();
  });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-legacy' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 2,
    features: { mcp: true },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await dev.waitForJson((m) => m.type === 'hello');
  const initReq = await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

  dev.sendJson({
    type: 'mcp',
    payload: {
      jsonrpc: '2.0',
      id: initReq.payload.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'M5Stack-StackChan', version: '1.6.2.8' },
      },
    },
  });

  await waitForCondition(() => ctx.gateway.getStatus().connectedDevices[0]?.firmwareVersion === '1.6.2.8');
  const statusDev = ctx.gateway.getStatus().connectedDevices[0];
  assert.equal(statusDev.firmwareVersion, '1.6.2.8');
  assert.deepEqual(statusDev.supportedEmotions, []);

  dev.reset();
  dev.sendJson({ type: 'listen', state: 'stop', text: '茄子' });
  const cue = await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes(' · '));
  assert.equal(cue.text, ctx.gateway.getStatus().stage.subtitle.text.replace(/^📸 /u, ''));
  assert.ok(dev.textMessages.some((m) => m.type === 'llm' && m.emotion === 'happy'));
  assert.ok(!dev.textMessages.some((m) => m.type === 'llm' && m.emotion.startsWith('photo_')));

  await ctx.gateway.warmThinkingCues();

  // Start turn -> listen:stop enters thinking phase (must emit 'doubtful')
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  dev.sendJson({ type: 'listen', state: 'stop', text: '帮我查一下今天天气' });
  await ctx.waitTurnStarted();
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'doubtful');
  assert.ok(
    !dev.textMessages.some((m) => m.type === 'llm' && m.emotion === 'thinking'),
    'legacy device must never receive native thinking emotion during listen:stop',
  );

  // Trigger tool cue -> must also emit 'doubtful' (not 'thinking')
  const countBeforeToolCue = dev.textMessages.length;
  ctx.getEmitTool()({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === TOOL_CUE_PHRASES.web);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  const toolCueLlm = dev.textMessages.slice(countBeforeToolCue).filter((m) => m.type === 'llm');
  assert.ok(toolCueLlm.some((m) => m.emotion === 'doubtful'), 'tool cue on legacy device must emit doubtful');
  assert.ok(!toolCueLlm.some((m) => m.emotion === 'thinking'), 'tool cue on legacy device must not emit thinking');

  // emoteMove('thinking') also resolves to 'doubtful' for legacy device
  const countBeforeEmote = dev.textMessages.length;
  ctx.gateway.emoteMove({ emotion: 'thinking', deviceId: 'sc-legacy' });
  await dev.waitForJson((m) => dev.textMessages.indexOf(m) >= countBeforeEmote && m.type === 'llm' && m.emotion === 'doubtful');

  ctx.releaseTurn();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('结果已经查好了'));
});

test('gateway reasserts the native pose on late auto/realtime acknowledgments, but not a new conversation', async (t) => {
  const { gateway, releaseTurn } = createTestGatewayWithToolHook();
  const { port } = await gateway.start();
  t.after(async () => { releaseTurn(); await gateway.stop(); });
  for (const mode of ['auto', 'realtime']) {
    const deviceId = `sc-photo-rearm-${mode}`;
    const dev = await connectMockDevice({ port, deviceId });
    t.after(() => dev.close());
    dev.sendJson({
      type: 'hello', version: 1, features: { emotions: PHOTO_POSE_CATALOG.map(({ emotion }) => emotion) },
    });
    await dev.waitForJson((msg) => msg.type === 'hello');
    dev.sendJson({ type: 'listen', state: 'start', mode });
    await dev.waitForJson((msg) => msg.type === 'llm' && msg.emotion === 'curious');
    dev.reset();
    dev.sendJson({ type: 'listen', state: 'stop', text: '一起拍照' });
    const isPose = (msg) => msg.type === 'llm' && msg.emotion.startsWith('photo_');
    const shown = await dev.waitForJson(isPose);
    const stop = await dev.waitForJson((msg) => msg.type === 'tts' && msg.state === 'stop');
    const stopIndex = dev.textMessages.indexOf(stop);
    await dev.waitForJson((msg) => isPose(msg) && dev.textMessages.indexOf(msg) > stopIndex);
    const beforeAck = dev.textMessages.length;
    dev.sendJson({ type: 'listen', state: 'start', mode });
    const refreshed = await dev.waitForJson((msg) => isPose(msg) && dev.textMessages.indexOf(msg) >= beforeAck, 1000);
    assert.equal(refreshed.emotion, shown.emotion, mode);
    await waitForCondition(() => gateway.getStatus().connectedDevices.find((d) => d.deviceId === deviceId)?.listening);
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    await dev.waitForJson((msg) => msg.type === 'llm' && msg.emotion === 'curious');
    dev.sendJson({ type: 'listen', state: 'stop', text: '笑一个' });
    const next = await dev.waitForJson((msg) => isPose(msg) && msg.emotion !== shown.emotion);
    assert.notEqual(next.emotion, shown.emotion);
    dev.close();
  }
});

test('gateway integration (upgraded device): MCP initialize capabilities.emotions enables native thinking on listen:stop and tool cue', async (t) => {
  const ctx = createTestGatewayWithToolHook();
  const addr = await ctx.gateway.start();
  t.after(async () => {
    ctx.releaseTurn();
    await ctx.gateway.stop();
  });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-upgraded' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 2,
    features: { mcp: true },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await dev.waitForJson((m) => m.type === 'hello');
  const initReq = await dev.waitForJson((m) => m.type === 'mcp' && m.payload?.method === 'initialize');

  dev.sendJson({
    type: 'mcp',
    payload: {
      jsonrpc: '2.0',
      id: initReq.payload.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, emotions: ['thinking', 'curious'] },
        serverInfo: { name: 'M5Stack-StackChan', version: '1.6.2.15' },
      },
    },
  });

  await waitForCondition(() => ctx.gateway.getStatus().connectedDevices[0]?.firmwareVersion === '1.6.2.15');
  const statusDev = ctx.gateway.getStatus().connectedDevices[0];
  assert.equal(statusDev.firmwareVersion, '1.6.2.15');
  assert.deepEqual(statusDev.supportedEmotions, ['thinking', 'curious']);

  // Subsequent non-initialize MCP result (e.g. tools/call) must NOT clobber firmwareVersion or supportedEmotions
  dev.sendJson({
    type: 'mcp',
    payload: {
      jsonrpc: '2.0',
      id: 99,
      result: { content: [{ type: 'text', text: 'ok' }] },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ctx.gateway.getStatus().connectedDevices[0].firmwareVersion, '1.6.2.15');
  assert.deepEqual(ctx.gateway.getStatus().connectedDevices[0].supportedEmotions, ['thinking', 'curious']);

  await ctx.gateway.warmThinkingCues();

  // listen:start emits 'curious'
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  // listen:stop enters thinking phase -> emits 'thinking' (NOT 'doubtful')
  dev.sendJson({ type: 'listen', state: 'stop', text: '帮我上网查一下最新消息' });
  await ctx.waitTurnStarted();
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'thinking');
  assert.ok(
    !dev.textMessages.some((m) => m.type === 'llm' && m.emotion === 'doubtful'),
    'upgraded device must emit native thinking instead of doubtful on listen:stop',
  );

  // Trigger tool cue -> emits 'thinking' (NOT 'doubtful')
  const countBeforeToolCue = dev.textMessages.length;
  ctx.getEmitTool()({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === TOOL_CUE_PHRASES.web);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  const toolCueLlm = dev.textMessages.slice(countBeforeToolCue).filter((m) => m.type === 'llm');
  assert.ok(toolCueLlm.some((m) => m.emotion === 'thinking'), 'tool cue on upgraded device must emit native thinking');
  assert.ok(!toolCueLlm.some((m) => m.emotion === 'doubtful'), 'tool cue on upgraded device must not emit doubtful');

  // emoteMove('thinking') also preserves 'thinking' on upgraded device
  const countBeforeEmote = dev.textMessages.length;
  ctx.gateway.emoteMove({ emotion: 'thinking', deviceId: 'sc-upgraded' });
  await dev.waitForJson((m) => dev.textMessages.indexOf(m) >= countBeforeEmote && m.type === 'llm' && m.emotion === 'thinking');

  ctx.releaseTurn();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('结果已经查好了'));
});

test('gateway integration (non-MCP hello features.emotions fallback): advertises thinking and enforces normalization bounds', async (t) => {
  const ctx = createTestGatewayWithToolHook();
  const addr = await ctx.gateway.start();
  t.after(async () => {
    ctx.releaseTurn();
    await ctx.gateway.stop();
  });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-hello-emo' });
  t.after(() => dev.close());

  dev.sendJson({
    type: 'hello',
    version: 2,
    features: { mcp: false, emotions: ['  Thinking  ', '', 123] },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await dev.waitForJson((m) => m.type === 'hello');

  await waitForCondition(() => ctx.gateway.getStatus().connectedDevices[0]?.supportedEmotions?.includes('thinking'));
  const statusDev = ctx.gateway.getStatus().connectedDevices[0];
  assert.equal(statusDev.firmwareVersion, '');
  assert.deepEqual(statusDev.supportedEmotions, ['thinking']);

  await ctx.gateway.warmThinkingCues();

  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'curious');

  dev.sendJson({ type: 'listen', state: 'stop', text: '查一下数据' });
  await ctx.waitTurnStarted();
  await dev.waitForJson((m) => m.type === 'llm' && m.emotion === 'thinking');
  assert.ok(!dev.textMessages.some((m) => m.type === 'llm' && m.emotion === 'doubtful'));

  const countBeforeToolCue = dev.textMessages.length;
  ctx.getEmitTool()({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === TOOL_CUE_PHRASES.web);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  const toolCueLlm = dev.textMessages.slice(countBeforeToolCue).filter((m) => m.type === 'llm');
  assert.ok(toolCueLlm.some((m) => m.emotion === 'thinking'));
  assert.ok(!toolCueLlm.some((m) => m.emotion === 'doubtful'));

  ctx.releaseTurn();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('结果已经查好了'));

  // Verify max 32 entries & max 32 chars cap via a second non-MCP device
  const devBounded = await connectMockDevice({ port: addr.port, deviceId: 'sc-bounded' });
  t.after(() => devBounded.close());
  const hugeList = Array.from({ length: 40 }, (_, i) => `  Emotion_${String(i).padStart(2, '0')}_${'x'.repeat(40)}  `);
  devBounded.sendJson({
    type: 'hello',
    version: 2,
    features: { mcp: false, emotions: hugeList },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 },
  });
  await devBounded.waitForJson((m) => m.type === 'hello');
  await waitForCondition(() => ctx.gateway.getStatus().connectedDevices.some((d) => d.deviceId === 'sc-bounded' && d.supportedEmotions.length === 32));
  const boundedStatus = ctx.gateway.getStatus().connectedDevices.find((d) => d.deviceId === 'sc-bounded');
  assert.equal(boundedStatus.supportedEmotions.length, 32);
  assert.ok(boundedStatus.supportedEmotions.every((e) => e.length <= 32 && e === e.toLowerCase()));
});
