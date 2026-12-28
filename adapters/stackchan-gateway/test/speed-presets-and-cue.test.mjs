import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ALLOWED_SPEED_PRESETS,
  SPEED_PRESETS,
  normalizeSpeedPreset,
  hasToolIntent,
  hasDeepThinkIntent,
  resolveTurnExecutionOptions,
} from '../src/speedPresets.mjs';
import {
  DEFAULT_THINKING_CUE_DELAY_MS,
  THINKING_CUE_PHRASES,
  createThinkingCueController,
} from '../src/thinkingCue.mjs';
import { resolveFirmwareEmotion, createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createSessionRouter } from '../src/sessionRouter.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { buildVoiceTurnPrompt, VOICE_TURN_PROMPT_PREFIX } from '../src/streamingSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { wrapPcm16AsWav } from '../src/speech.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { buildGatewayBundle, GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function connectMockDevice({ port, deviceId = 'sc-speed-test' }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const events = [];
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
          events.push({ kind: 'json', msg: parsed, t: Date.now() });
          emitter.emit('json', parsed);
        } else if (opcode === 0x2) {
          const copy = Buffer.from(payload);
          binaryMessages.push(copy);
          events.push({ kind: 'binary', bytes: copy.length, data: copy, t: Date.now() });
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
          events,
          textMessages,
          binaryMessages,
          sendJson(obj) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), { masked: true }));
          },
          sendBinary(buf) {
            socket.write(encodeWsFrame(0x2, buf, { masked: true }));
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
            events.length = 0;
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

test('speedPresets: 3-tier presets, Tool-Intent Escape Valve, deep escalation, and legacy backward compatibility', () => {
  assert.deepEqual(ALLOWED_SPEED_PRESETS, ['', 'fast', 'balanced', 'deep']);
  assert.equal(normalizeSpeedPreset(' FAST '), 'fast');
  assert.equal(normalizeSpeedPreset('balanced'), 'balanced');
  assert.equal(normalizeSpeedPreset('Deep'), 'deep');
  assert.equal(normalizeSpeedPreset('unknown'), '');
  assert.equal(normalizeSpeedPreset(null), '');

  // Tool intent detection vs casual chat
  for (const toolUtterance of [
    '看看桌子上有什么',
    '帮我拍张照片',
    '玩狼人杀吧',
    '在副屏展示一张图片',
    '明天北京天气怎么样',
    '帮我查一下今天的日程',
    '检查一下宿主机在线状态',
    '看下这个 PR 和 issue 报错',
    '搜一下最新新闻',
  ]) {
    assert.equal(hasToolIntent(toolUtterance), true, `expected tool intent: ${toolUtterance}`);
  }
  for (const casual of [
    '今天开心吗',
    '讲个笑话',
    '1+1等于几',
    '晚上好呀',
    '为什么天空是蓝色的',
    'digital transformation 是什么意思',
  ]) {
    assert.equal(hasToolIntent(casual), false, `unexpected tool intent: ${casual}`);
  }

  // Deep think intent
  assert.equal(hasDeepThinkIntent('认真想想这道逻辑题'), true);
  assert.equal(hasDeepThinkIntent('帮我深入分析这个架构方案'), true);
  assert.equal(hasDeepThinkIntent('这个问题你仔细想想再回答我'), true);
  assert.equal(hasDeepThinkIntent('讲个笑话'), false);

  // Fast mode casual chat -> no_tools + none + fast promptHint
  const fastChat = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '讲个笑话',
  });
  assert.equal(fastChat.executionMode, 'no_tools');
  assert.equal(fastChat.reasoningEffort, 'none');
  assert.equal(fastChat.presetId, 'fast');
  assert.equal(fastChat.effectivePreset, 'fast');
  assert.equal(fastChat.toolEscaped, false);
  assert.equal(fastChat.deepEscalated, false);
  assert.equal(fastChat.promptHint, SPEED_PRESETS.fast.promptHint);

  // Fast mode Tool-Intent Escape Valve -> readonly or hitl for single turn
  const fastCamera = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '看看桌子上有什么',
  });
  assert.equal(fastCamera.executionMode, 'readonly');
  assert.equal(fastCamera.toolEscaped, true);
  assert.equal(fastCamera.effectivePreset, 'fast');

  const fastHitl = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'full_with_approval' },
    transcript: '帮我查一下宿主机日志',
  });
  assert.equal(fastHitl.executionMode, 'hitl');
  assert.equal(fastHitl.toolEscaped, true);

  // Balanced mode -> readonly + none + empty promptHint
  const balanced = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'balanced', toolPolicy: 'safe_readonly' },
    transcript: '讲个笑话',
  });
  assert.equal(balanced.executionMode, 'readonly');
  assert.equal(balanced.reasoningEffort, 'none');
  assert.equal(balanced.effectivePreset, 'balanced');
  assert.equal(balanced.promptHint, '');

  // Deep mode -> readonly + high + deep promptHint
  const deep = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'deep', toolPolicy: 'safe_readonly' },
    transcript: '分析一下微服务拆分的利弊',
  });
  assert.equal(deep.executionMode, 'readonly');
  assert.equal(deep.reasoningEffort, 'high');
  assert.equal(deep.effectivePreset, 'deep');
  assert.equal(deep.promptHint, SPEED_PRESETS.deep.promptHint);

  // Single-turn deep escalation overrides fast mode WITHOUT mutating computeBinding
  const binding = { speedPreset: 'fast', reasoningEffort: 'none', toolPolicy: 'safe_readonly' };
  const escalated = resolveTurnExecutionOptions({
    computeBinding: binding,
    transcript: '认真想想为什么光速不变',
  });
  assert.equal(escalated.executionMode, 'readonly');
  assert.equal(escalated.reasoningEffort, 'high');
  assert.equal(escalated.presetId, 'fast');
  assert.equal(escalated.effectivePreset, 'deep');
  assert.equal(escalated.deepEscalated, true);
  assert.equal(escalated.promptHint, SPEED_PRESETS.deep.promptHint);
  assert.equal(binding.speedPreset, 'fast');
  assert.equal(binding.reasoningEffort, 'none');

  // Legacy empty preset preserves exact backward-compatible behavior
  const legacy = resolveTurnExecutionOptions({
    computeBinding: { toolPolicy: 'safe_readonly', reasoningEffort: '' },
    transcript: '你好',
  });
  assert.equal(legacy.executionMode, 'readonly');
  assert.equal(legacy.reasoningEffort, '');
  assert.equal(legacy.effectivePreset, '');
  assert.equal(legacy.promptHint, '');

  // buildVoiceTurnPrompt appends presetHint cleanly and mentions speed modes in prefix
  assert.match(VOICE_TURN_PROMPT_PREFIX, /快速模式 \/ 均衡模式 \/ 深入思考模式/);
  const promptWithHint = buildVoiceTurnPrompt('你好', { presetHint: SPEED_PRESETS.fast.promptHint });
  assert.equal(promptWithHint, `${VOICE_TURN_PROMPT_PREFIX}\n${SPEED_PRESETS.fast.promptHint}\n\n用户语音：你好`);
  const promptNoHint = buildVoiceTurnPrompt('你好', { presetHint: '' });
  assert.equal(promptNoHint, `${VOICE_TURN_PROMPT_PREFIX}\n\n用户语音：你好`);
});

test('voiceCommands & sessionRouter: parse/execute speed presets, prevent false positives, and persist atomically', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-speed-preset-'));
  const stateFile = path.join(tmpDir, 'stackchan-session.json');
  try {
    const router = createSessionRouter({ defaultSessionId: 's_speed_1', stateFile });
    const deps = { sessionRouter: router };

    // Positive Layer-1 parses
    assert.deepEqual(parseLayer1VoiceCommand('快速模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'fast' });
    assert.deepEqual(parseLayer1VoiceCommand('切换到快问快答模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'fast' });
    assert.deepEqual(parseLayer1VoiceCommand('回答快一点', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'fast' });
    assert.deepEqual(parseLayer1VoiceCommand('fast mode', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'fast' });
    assert.deepEqual(parseLayer1VoiceCommand('均衡模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'balanced' });
    assert.deepEqual(parseLayer1VoiceCommand('恢复标准模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'balanced' });
    assert.deepEqual(parseLayer1VoiceCommand('balanced mode', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'balanced' });
    assert.deepEqual(parseLayer1VoiceCommand('深入思考模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'deep' });
    assert.deepEqual(parseLayer1VoiceCommand('切换到深度思考', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'deep' });
    assert.deepEqual(parseLayer1VoiceCommand('deep thinking mode', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'set', preset: 'deep' });
    assert.deepEqual(parseLayer1VoiceCommand('当前模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'query' });
    assert.deepEqual(parseLayer1VoiceCommand('当前速度模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'query' });
    assert.deepEqual(parseLayer1VoiceCommand('查看当前模式', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'query' });
    assert.deepEqual(parseLayer1VoiceCommand('现在是什么模式啊', deps), { matched: true, command: 'speed_preset', type: 'speed_preset', action: 'query' });

    // Non-false-positive bare words and natural sentences containing 快速 / 均衡 / 标准 / 深度
    for (const natural of [
      '快速',
      '极速',
      '畅聊',
      '均衡',
      '平衡',
      '标准',
      '深入',
      '深度',
      '认真思考',
      '快速回答一下这个问题',
      '怎么快速模式开发',
      '帮我深度分析一下这个问题',
      '认真思考一下明天去哪玩',
      '请告诉我深度优先搜索怎么写',
    ]) {
      assert.equal(parseLayer1VoiceCommand(natural, deps).matched, false, `must not false-trigger: ${natural}`);
    }

    // Execute query (unset -> fast -> balanced -> deep) & verify persistence
    const spoken = [];
    const device = { conn: { sendJson() {} } };
    const speakStub = async (_d, text) => { spoken.push(text); };

    await executeLayer1VoiceCommand({ command: 'speed_preset', action: 'query' }, { device, sessionRouter: router, speakToDevice: speakStub });
    assert.equal(spoken[0], '当前未指定预置模式，走默认配置。');

    await executeLayer1VoiceCommand({ command: 'speed_preset', action: 'set', preset: 'fast' }, { device, sessionRouter: router, speakToDevice: speakStub });
    assert.equal(spoken[1], '已切换到快速模式，闲聊会更快。');
    assert.equal(router.getComputeBinding().speedPreset, 'fast');
    assert.equal(router.getComputeBinding().reasoningEffort, 'none');

    await executeLayer1VoiceCommand({ command: 'speed_preset', action: 'query' }, { device, sessionRouter: router, speakToDevice: speakStub });
    assert.equal(spoken[2], '当前是快速模式。');

    await executeLayer1VoiceCommand({ command: 'speed_preset', action: 'set', preset: 'deep' }, { device, sessionRouter: router, speakToDevice: speakStub });
    assert.equal(spoken[3], '已切换到深入思考模式，适合复杂问题。');
    assert.equal(router.getComputeBinding().speedPreset, 'deep');
    assert.equal(router.getComputeBinding().reasoningEffort, 'high');

    // Invalid preset fails cleanly without mutating state
    const bad = router.setSpeedPreset('turbo');
    assert.equal(bad.ok, false);
    assert.equal(router.getComputeBinding().speedPreset, 'deep');

    // Reload from persisted stackchan-session.json
    const reloaded = createSessionRouter({ defaultSessionId: 's_speed_1', stateFile });
    assert.equal(reloaded.getComputeBinding().speedPreset, 'deep');
    assert.equal(reloaded.getComputeBinding().reasoningEffort, 'high');

    // voice_help mentions the 3 speed preset commands
    await executeLayer1VoiceCommand({ command: 'voice_help', topic: 'all' }, { device, speakToDevice: speakStub });
    assert.match(spoken.at(-1), /快速模式/);
    assert.match(spoken.at(-1), /深入思考模式/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deviceSpeaker: resolveFirmwareEmotion maps thinking -> doubtful while preserving gaze & other emotions', async () => {
  assert.equal(resolveFirmwareEmotion('thinking'), 'doubtful');
  assert.equal(resolveFirmwareEmotion('happy'), 'happy');
  assert.equal(resolveFirmwareEmotion('curious'), 'curious');
  assert.equal(resolveFirmwareEmotion('sad'), 'sad');
  assert.equal(resolveFirmwareEmotion('doubtful'), 'doubtful');
  assert.equal(resolveFirmwareEmotion(''), 'neutral');

  const sent = [];
  const gazeStates = [];
  const dev = {
    id: 'sc-emo',
    mcpSupported: true,
    listening: false,
    conn: { readyState: 'open', sendJson: (m) => sent.push(m), sendBinary() {} },
  };
  const ctrl = createHardwareController({
    devices: new Map([['sc-emo', dev]]),
    gazeCtrl: { applyStatePosture: (_d, st) => gazeStates.push(st) },
  });

  ctrl.setFeedbackState(dev, 'thinking');
  assert.equal(sent[0].type, 'llm');
  assert.equal(sent[0].emotion, 'doubtful');
  assert.deepEqual(gazeStates, ['thinking']);
  ctrl.stopAllPulses();

  // speakToDevice postState='thinking' without hardwareCtrl also emits firmware-native 'doubtful'
  sent.length = 0;
  await speakToDevice(dev, '好的。', { emotion: 'happy', postState: 'thinking' });
  const emotions = sent.filter((m) => m.type === 'llm').map((m) => m.emotion);
  assert.deepEqual(emotions, ['happy', 'doubtful']);
});

test('thinkingCue unit: cache miss lightweight bubble + silent error handling, cache hit zero-cloud playback, LRU cap, and barge-in abort', async () => {
  assert.equal(DEFAULT_THINKING_CUE_DELAY_MS, 750);
  assert.ok(THINKING_CUE_PHRASES.normal.length >= 2);
  assert.ok(THINKING_CUE_PHRASES.tool.length >= 2);

  let failSynth = true;
  let synthCalls = 0;
  const speechProvider = {
    configured: true,
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'zh_female_test',
    async synthesize(text) {
      synthCalls += 1;
      if (failSynth) throw new Error('Transient TTS 503');
      return { audio: wrapPcm16AsWav(Buffer.alloc(320, text.length & 0xff)), contentType: 'audio/wav' };
    },
  };
  const audioCodec = {
    encodeAudioToOpus: async () => Array.from({ length: 6 }, (_, i) => Buffer.from([0xf8, i])),
  };

  const sentJson = [];
  const sentBin = [];
  const dev = {
    id: 'sc-cue',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 25,
    usesStackChanFrames: false,
    conn: {
      readyState: 'open',
      sendJson: (m) => sentJson.push(m),
      sendBinary: (b) => sentBin.push(b),
    },
  };

  const cue = createThinkingCueController({
    speechProvider,
    audioCodec,
    downlinkPacing: true,
    downlinkPrebufferFrames: 1,
    delayMs: 30,
    keepaliveMs: 40,
    enabled: true,
    phrases: { normal: ['嗯，我想想。'], tool: ['好，我查一下。'] },
    logger: { debug() {}, warn() {} },
  });

  // 1. Cache miss + failing background synth: emotion only (zero tts:start/stop churn), zero throw, cache remains 0
  const turn1 = cue.startTurnCue({ device: dev, isDeepOrTool: true });
  await new Promise((r) => setTimeout(r, 60));
  await turn1.waitForIdle();
  assert.equal(turn1.fired(), true);
  assert.deepEqual(
    sentJson.map((m) => (m.type === 'llm' ? `llm:${m.emotion}` : `tts:${m.state}:${m.text || ''}`)),
    ['llm:doubtful'],
  );
  assert.equal(sentBin.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cue.getCacheSize(), 0);

  // 2. Warmup succeeds -> populates cache for normal & tool phrases
  failSynth = false;
  await cue.warmUp({ device: dev, volume: 70 });
  assert.equal(cue.getCacheSize(), 2);
  const synthBeforeHit = synthCalls;

  // 3. Cache hit + barge-in abort mid-playback -> zero synthesize(), sends packets, cleanly emits tts:stop
  sentJson.length = 0;
  sentBin.length = 0;
  let onFirstPacket = null;
  const firstPacketPromise = new Promise((resolve) => { onFirstPacket = resolve; });
  const origSendBin = dev.conn.sendBinary;
  dev.conn.sendBinary = (b) => {
    origSendBin(b);
    if (onFirstPacket) { const r = onFirstPacket; onFirstPacket = null; r(); }
  };
  const abortCtrl = new AbortController();
  const turn2 = cue.startTurnCue({ device: dev, signal: abortCtrl.signal, isDeepOrTool: false });
  await firstPacketPromise;
  dev.conn.sendBinary = origSendBin;
  assert.equal(turn2.fired(), true);
  abortCtrl.abort(new Error('barge-in'));
  await turn2.waitForIdle();
  assert.equal(synthCalls, synthBeforeHit, 'cache hit must make ZERO cloud synthesize calls');
  assert.ok(sentBin.length >= 1, 'cache hit streams cached Opus packets');
  assert.equal(sentJson[0].emotion, 'doubtful');
  assert.equal(sentJson[1].state, 'start');
  assert.equal(sentJson[2].text, '嗯，我想想。');
  assert.equal(sentJson.at(-1).state, 'stop', 'barge-in abort must always emit tts:stop');
  assert.ok(!sentJson.some((m) => m.state === 'sentence_end'), 'aborted cue skips sentence_end');

  // 4. Cache hit completing before reply: NO intermediate tts:stop, sends keepalive sentence_start, handoff transfers ttsAlreadyStarted: true
  sentJson.length = 0;
  sentBin.length = 0;
  let onKeepalive = null;
  const keepalivePromise = new Promise((resolve) => { onKeepalive = resolve; });
  const origSendJson = dev.conn.sendJson;
  dev.conn.sendJson = (m) => {
    origSendJson(m);
    if (onKeepalive && m?.type === 'tts' && m?.state === 'sentence_start' && m?.text === '正在处理，请稍候…') {
      const r = onKeepalive; onKeepalive = null; r();
    }
  };
  const turn3 = cue.startTurnCue({ device: dev, isDeepOrTool: true });
  await keepalivePromise;
  dev.conn.sendJson = origSendJson;
  await turn3.waitForIdle();
  assert.equal(sentJson.filter((m) => m.state === 'start').length, 1);
  assert.equal(sentJson.filter((m) => m.state === 'stop').length, 0, 'completed cue must NOT emit intermediate tts:stop');
  assert.ok(sentJson.some((m) => m.state === 'sentence_end' && m.text === '好，我查一下。'));
  assert.ok(sentJson.some((m) => m.state === 'sentence_start' && m.text === '正在处理，请稍候…'), 'keepalive sentence_start refreshes firmware 8s speaking timer');
  const handoff = turn3.handoffTtsSession();
  assert.deepEqual(handoff, { ttsAlreadyStarted: true });
  assert.equal(sentJson.filter((m) => m.state === 'stop').length, 0, 'handoff must keep tts:start session open');
  // Calling cancel() after handoff must NOT emit tts:stop (ownership transferred)
  turn3.cancel();
  assert.equal(sentJson.filter((m) => m.state === 'stop').length, 0);

  // 5. Bounded LRU cache max 12 entries
  for (let i = 0; i < 15; i += 1) {
    await cue.warmPhrase(`短语-${i}`, { device: dev });
  }
  assert.equal(cue.getCacheSize(), 12);
});

test('gateway integration: fast reply skips cue, slow cache-hit cue drains before real TTS, ttfaMs tracks real Agent audio, and speed presets wire end-to-end', async (t) => {
  const sentTurns = [];
  let replyDelayMs = 15;
  let replyText = '这是来自助手的真实回复。';
  let asrText = '讲个笑话';

  const hubClient = {
    async sendTurn(sessionId, opts) {
      sentTurns.push({ sessionId, ...opts });
      return { turnId: `t_${sentTurns.length}` };
    },
    async waitForTurnReply(_sessionId, _turnId, { signal } = {}) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, replyDelayMs);
        signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      return { status: 'completed', content: replyText, message: { effectiveModel: 'gpt-5-mini' } };
    },
    async stopTurn() {},
  };

  let synthLog = [];
  const speechProvider = {
    configured: true,
    getProvider: () => 'volcengine',
    getAsrProvider: () => 'azure',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'zh_female_test',
    async transcribe() {
      return { text: asrText, provider: 'azure' };
    },
    async synthesize(text) {
      synthLog.push(text);
      return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
    },
  };
  const audioCodec = {
    decodeOpusToPcm16: async () => Buffer.alloc(640),
    encodeAudioToOpus: async () => Array.from({ length: 5 }, (_, i) => Buffer.from([0xf8, 0x10 + i])),
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_gw_speed',
    speechProvider,
    hubClient,
    audioCodec,
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: true,
    downlinkPrebufferFrames: 1,
    thinkingCue: true,
    thinkingCueDelayMs: 60,
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const dev = await connectMockDevice({ port: addr.port });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 25 } });
  await dev.waitForJson((m) => m.type === 'hello');

  // Switch to fast mode via gateway API and confirm status
  const presetRes = gateway.setSpeedPreset('fast');
  assert.equal(presetRes.ok, true);
  assert.equal(gateway.getSpeedPreset(), 'fast');
  assert.equal(gateway.getStatus().speedPreset, 'fast');
  assert.equal(gateway.getStatus().computeBinding.speedPreset, 'fast');

  // Warm thinking cues in background before turns
  await gateway.warmThinkingCues();
  assert.ok(synthLog.includes('嗯，我想想。'));
  assert.ok(synthLog.includes('好，我查一下。'));

  // Case 1: Fast Agent reply (< 60ms delayMs) -> cue NEVER fires; fast mode sends no_tools + none
  dev.reset();
  synthLog = [];
  replyDelayMs = 10;
  asrText = '讲个笑话';
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x01]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  const fastSentences = dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'sentence_start').map((m) => m.text);
  assert.deepEqual(fastSentences, ['这是来自助手的真实回复。']);
  assert.equal(sentTurns[0].executionMode, 'no_tools');
  assert.equal(sentTurns[0].reasoningEffort, 'none');
  assert.match(sentTurns[0].prompt, /极简自然口语/);

  // Case 2: Slow Agent reply (> 60ms) with tool intent -> Escape Valve opens readonly, cache-hit tool cue plays with ZERO synth call during cue,
  // hands off ONE single tts:start session seamlessly to real Agent reply (ZERO intermediate tts:stop!), and e2eTelemetry ttfaMs reflects REAL Agent reply!
  dev.reset();
  synthLog = [];
  replyDelayMs = 260;
  asrText = '看看桌子上有什么';
  replyText = '桌子上有一杯咖啡。';
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x02]));
  dev.sendJson({ type: 'listen', state: 'stop' });

  // Wait for real agent reply and the single final tts:stop
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('咖啡'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  assert.equal(sentTurns[1].executionMode, 'readonly', 'Tool-Intent Escape Valve must re-enable readonly tools');
  // Only the real Agent reply called speechProvider.synthesize (cue was a zero-cloud cache hit)
  assert.deepEqual(synthLog, ['桌子上有一杯咖啡。']);

  const ttsEvents = dev.textMessages
    .filter((m) => m.type === 'tts')
    .map((m) => `${m.state}:${m.text || ''}`);
  assert.equal(ttsEvents.filter((e) => e === 'start:').length, 1, `must emit exactly ONE tts:start for cue+reply: ${JSON.stringify(ttsEvents)}`);
  assert.equal(ttsEvents.filter((e) => e === 'stop:').length, 1, `must emit exactly ONE final tts:stop (no intermediate stop): ${JSON.stringify(ttsEvents)}`);
  const cueStartIdx = ttsEvents.indexOf('start:');
  const cueTextIdx = ttsEvents.findIndex((e) => e === 'sentence_start:好，我查一下。');
  const realTextIdx = ttsEvents.findIndex((e) => e === 'sentence_start:桌子上有一杯咖啡。');
  const finalStopIdx = ttsEvents.indexOf('stop:');
  assert.ok(cueStartIdx === 0 && cueTextIdx > cueStartIdx && realTextIdx > cueTextIdx && finalStopIdx > realTextIdx, `expected seamless single-session cue->reply sequence, got ${JSON.stringify(ttsEvents)}`);

  // Wait a tick for e2eTelemetry to finish recording
  await new Promise((r) => setTimeout(r, 20));
  const diag = gateway.getDiagnostics();
  assert.equal(diag.telemetry.ttsErrors, 0);
  assert.equal(diag.lastDiagnostics.lastTtsError, null);
  assert.ok(diag.telemetry.lastTurn.ttfaMs >= 220, `ttfaMs (${diag.telemetry.lastTurn.ttfaMs}) must reflect real Agent reply (>=220ms), not 60ms cue`);
  assert.equal(diag.e2eTelemetry.recent[0].executionMode, 'readonly');

  // Case 3: Single-turn deep escalation from fast mode without mutating stored preset
  dev.reset();
  replyDelayMs = 10;
  asrText = '认真想想为什么海水是咸的';
  replyText = '主要是岩石风化带来的盐分。';
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x03]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns[2].executionMode, 'readonly');
  assert.equal(sentTurns[2].reasoningEffort, 'high');
  assert.equal(gateway.getSpeedPreset(), 'fast', 'single-turn escalation must not mutate stored speedPreset');

  // Case 4: Layer-1 voice command switches preset locally without forwarding to Hub
  dev.reset();
  asrText = '深入思考模式';
  const turnsBeforeVoiceCmd = sentTurns.length;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x04]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, turnsBeforeVoiceCmd, 'Layer-1 speed preset command must not hit Hub');
  assert.equal(gateway.getSpeedPreset(), 'deep');
});

test('gateway integration: single tts:start handoff prevents Xiaozhi auto-mode false DSH turn cancellation on streaming, error, and cache-miss paths while keeping mid-cue supersession clean', async (t) => {
  let failTurn = false;
  let onDeltaCb = null;
  let replyDelayMs = 120;
  const stopTurnCalls = [];
  const hubClient = {
    async sendTurn() {
      return { turnId: 't_stream_cue' };
    },
    async subscribeTurnDeltas(_sid, _tid, { onDelta } = {}) {
      onDeltaCb = onDelta;
      return { close() { onDeltaCb = null; } };
    },
    async waitForTurnReply(_sid, _tid, { signal } = {}) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, failTurn ? 90 : replyDelayMs);
        signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      if (failTurn) throw new Error('Hub backend 502');
      onDeltaCb?.({ delta: '流式第一句到了。', textEpoch: 0, textEnd: 8 });
      await new Promise((r) => setTimeout(r, 20));
      return { status: 'completed', content: '流式第一句到了。', message: {} };
    },
    async stopTurn(sid) {
      stopTurnCalls.push(sid);
    },
  };

  let failCueWarmup = false;
  const speechProvider = {
    configured: true,
    getProvider: () => 'azure',
    getAsrProvider: () => 'azure',
    getTtsProvider: () => 'azure',
    getVoice: () => 'zh-CN-XiaoxiaoNeural',
    async transcribe() {
      return { text: '聊聊架构设计', provider: 'azure' };
    },
    async synthesize(text) {
      if (failCueWarmup && text.includes('想')) throw new Error('Warmup network glitch');
      return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
    },
  };
  const audioCodec = {
    decodeOpusToPcm16: async () => Buffer.alloc(640),
    // 10 packets @ 30ms = 300ms cue duration so streaming delta arrives mid-cue or after cue finishes
    encodeAudioToOpus: async () => Array.from({ length: 10 }, (_, i) => Buffer.from([0xf8, i])),
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_cue_drain',
    speechProvider,
    hubClient,
    audioCodec,
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: true,
    downlinkPrebufferFrames: 1,
    thinkingCue: true,
    thinkingCueDelayMs: 40,
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-drain' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 30 } });
  await dev.waitForJson((m) => m.type === 'hello');

  // 1. Cache miss + failing background warmup -> emotion only (no empty tts:start/stop), real reply streams with ONE start/stop, zero TTS error pollution
  failCueWarmup = true;
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x01]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'start').length, 1);
  assert.equal(dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'stop').length, 1);
  assert.equal(gateway.getDiagnostics().telemetry.ttsErrors, 0);
  assert.equal(gateway.getDiagnostics().lastDiagnostics.lastTtsError, null);

  // 2. Warm cache, then trigger slow streaming reply arriving mid-cue -> single seamless tts:start..stop (no intermediate tts:stop)
  failCueWarmup = false;
  await gateway.warmThinkingCues();
  dev.reset();
  replyDelayMs = 120;
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x02]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && (m.text || '').includes('流式第一句'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');

  const ttsSeq = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  assert.equal(ttsSeq.filter((e) => e === 'start:').length, 1, `single tts:start expected: ${JSON.stringify(ttsSeq)}`);
  assert.equal(ttsSeq.filter((e) => e === 'stop:').length, 1, `single final tts:stop expected: ${JSON.stringify(ttsSeq)}`);
  assert.ok(ttsSeq.indexOf('sentence_start:流式第一句到了。') > ttsSeq.findIndex((e) => e.startsWith('sentence_start:') && e.includes('想')));

  // 3. Xiaozhi ESP32 auto-mode regression (#1118): cue COMPLETES (~340ms) well BEFORE reply arrives (460ms).
  //    Simulate exact Xiaozhi firmware behavior (application.cc:640-649): any tts:stop while speaking immediately triggers listen:start(mode=auto).
  //    Because cue keeps the tts:start session open until real reply finishes, ZERO spurious listen:start or hubClient.stopTurn() fires!
  dev.reset();
  stopTurnCalls.length = 0;
  replyDelayMs = 460;
  let simulatedAutoListenCount = 0;
  const origPush = dev.textMessages.push.bind(dev.textMessages);
  dev.textMessages.push = (msg) => {
    const res = origPush(msg);
    if (msg?.type === 'tts' && msg?.state === 'stop') {
      simulatedAutoListenCount += 1;
      // Firmware immediately transitions Speaking -> Listening and sends listen:start(auto)
      dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    }
    return res;
  };
  try {
    dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    dev.sendBinary(Buffer.from([0xf8, 0x05]));
    dev.sendJson({ type: 'listen', state: 'stop' });
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && (m.text || '').includes('流式第一句'));
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    dev.textMessages.push = origPush;
  }
  assert.equal(stopTurnCalls.length, 0, 'completed thinking cue MUST NOT trigger Xiaozhi auto-mode listen:start -> stopTurn cancellation');
  assert.equal(simulatedAutoListenCount, 1, 'firmware should only receive ONE tts:stop after real reply finishes');
  assert.equal(gateway.getDiagnostics().telemetry.lastTurn.ok, true, 'turn must complete cleanly without cancellation');

  // 4. Hub turn error mid-cue -> reuses open tts:start session seamlessly for error speech (ONE start, ONE stop)
  failTurn = true;
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x03]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  const errSeq = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  assert.equal(errSeq.filter((e) => e === 'start:').length, 1, `error speech reuses open tts:start: ${JSON.stringify(errSeq)}`);
  assert.equal(errSeq.filter((e) => e === 'stop:').length, 1, `error speech emits single final tts:stop: ${JSON.stringify(errSeq)}`);

  // 5. Mid-cue turn supersession by inline Layer-1 voice command -> cue synchronously emits tts:stop strictly before superseding turn tts:start
  failTurn = false;
  replyDelayMs = 200;
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x04]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  // Wait until thinking cue has started playing its cached Opus sentence
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && /想/.test(m.text || ''));
  // Supersede mid-cue with an immediate inline Layer-1 speed preset command
  dev.sendJson({ type: 'listen', state: 'stop', text: '快速模式' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && (m.text || '').includes('已切换到快速模式'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop' && dev.textMessages.filter((x) => x.type === 'tts' && x.state === 'stop').length >= 2);
  const supersedeSeq = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  const cueStopIdx = supersedeSeq.indexOf('stop:');
  const nextStartIdx = supersedeSeq.indexOf('start:', 1);
  const nextSentenceIdx = supersedeSeq.findIndex((e) => e.startsWith('sentence_start:已切换到快速模式'));
  const nextStopIdx = supersedeSeq.indexOf('stop:', nextStartIdx + 1);
  assert.ok(
    cueStopIdx > 0 && nextStartIdx > cueStopIdx && nextSentenceIdx > nextStartIdx && nextStopIdx > nextSentenceIdx,
    `cancelled cue tts:stop must strictly precede superseding turn tts:start: ${JSON.stringify(supersedeSeq)}`,
  );
  assert.equal(supersedeSeq.filter((e) => e === 'stop:').length, 2, `must emit exactly one stop per TTS session: ${JSON.stringify(supersedeSeq)}`);
});

test('Critic R1 regressions (#1118): tool suppression preserves handed-off tts:start under Xiaozhi auto-mode, and supersession mid-fallback or queued on _speakChain always emits tts:stop', async (t) => {
  // Regression 1: thinkingCue -> pre-tool delta -> onTool (suppressMidTurnStreaming) -> fallbackSpeak under Xiaozhi auto-mode simulator
  let onDeltaCb = null;
  let onToolCb = null;
  let toolReady = Promise.withResolvers();
  let releaseToolTurn = Promise.withResolvers();
  let synthStarted = null;
  let synthBlocker = null;
  const stopTurnCalls = [];
  let mode = 'tool_suppress';

  const hubClient = {
    async sendTurn() { return { turnId: `t_r1_${mode}` }; },
    async subscribeTurnDeltas(_sid, _tid, { onDelta, onTool } = {}) {
      onDeltaCb = onDelta;
      onToolCb = onTool;
      return { close() { onDeltaCb = null; onToolCb = null; } };
    },
    async waitForTurnReply(_sid, _tid, { signal } = {}) {
      if (mode === 'tool_suppress') {
        await new Promise((r) => setTimeout(r, 90));
        onDeltaCb?.({ delta: '好的我先查一下情况。', textEpoch: 0, textEnd: 10 });
        await new Promise((r) => setTimeout(r, 10));
        onToolCb?.({ label: '正在调用工具…', totalCount: 1, activeCount: 1, phase: 'start', name: 'check' });
        toolReady.resolve();
        await new Promise((resolve, reject) => {
          releaseToolTurn.promise.then(resolve);
          signal?.addEventListener?.('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { status: 'completed', content: '查完了，一切正常。', message: {} };
      }
      await new Promise((r) => setTimeout(r, 90));
      return { status: 'completed', content: '这是兜底最终回复。', message: {} };
    },
    async stopTurn(sid) { stopTurnCalls.push(sid); },
  };

  const speechProvider = {
    configured: true,
    getProvider: () => 'azure',
    getAsrProvider: () => 'azure',
    getTtsProvider: () => 'azure',
    getVoice: () => 'zh-CN-XiaoxiaoNeural',
    async transcribe() { return { text: '查一下状态', provider: 'azure' }; },
    async synthesize(text) {
      if (synthBlocker && text.includes('兜底')) {
        const p = synthBlocker;
        synthBlocker = null;
        synthStarted?.resolve();
        await p.promise;
      }
      return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
    },
  };
  const audioCodec = {
    decodeOpusToPcm16: async () => Buffer.alloc(640),
    encodeAudioToOpus: async () => Array.from({ length: 4 }, (_, i) => Buffer.from([0xf8, i])),
  };

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_r1_regressions',
    speechProvider,
    hubClient,
    audioCodec,
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: true,
    downlinkPrebufferFrames: 1,
    thinkingCueController: createThinkingCueController({
      speechProvider,
      audioCodec,
      downlinkPacing: true,
      downlinkPrebufferFrames: 1,
      delayMs: 30,
      enabled: true,
      phrases: { normal: ['嗯，我想想。'], tool: ['好，我查一下。'] },
      logger: { debug() {}, warn() {} },
    }),
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-r1' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 20 } });
  await dev.waitForJson((m) => m.type === 'hello');
  await gateway.warmThinkingCues();

  // Case 1: Pre-tool delta + onTool suppression while handed-off tts:start is open under Xiaozhi auto-mode simulator
  mode = 'tool_suppress';
  dev.reset();
  stopTurnCalls.length = 0;
  let autoListenSent = 0;
  const origPush = dev.textMessages.push.bind(dev.textMessages);
  dev.textMessages.push = (msg) => {
    const res = origPush(msg);
    if (msg?.type === 'tts' && msg?.state === 'stop') {
      autoListenSent += 1;
      dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    }
    return res;
  };
  try {
    dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
    dev.sendBinary(Buffer.from([0xf8, 0x01]));
    dev.sendJson({ type: 'listen', state: 'stop' });
    // Wait deterministically for tool suppression to settle before releasing tool completion
    await toolReady.promise;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(autoListenSent, 0, 'suppressMidTurnStreaming on handed-off session must NOT emit mid-turn tts:stop');
    assert.equal(stopTurnCalls.length, 0, 'must NOT trigger false stopTurn during tool execution');
    releaseToolTurn.resolve();
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && (m.text || '').includes('查完了'));
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  } finally {
    dev.textMessages.push = origPush;
  }
  const toolTts = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  assert.equal(toolTts.filter((e) => e === 'start:').length, 1, `single tts:start across cue+tool+fallback: ${JSON.stringify(toolTts)}`);
  assert.equal(toolTts.filter((e) => e === 'stop:').length, 1, `single final tts:stop across cue+tool+fallback: ${JSON.stringify(toolTts)}`);
  assert.equal(stopTurnCalls.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gateway.getDiagnostics().telemetry.lastTurn.ok, true);

  // Case 2a: Fallback speakToDevice({ signal, ttsAlreadyStarted: true }) aborted mid-synthesize by non-speaking inline '别说了'
  mode = 'fallback_abort';
  dev.reset();
  const blockSynth = Promise.withResolvers();
  synthStarted = Promise.withResolvers();
  synthBlocker = blockSynth;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
  dev.sendBinary(Buffer.from([0xf8, 0x02]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  // Wait deterministically for cue to open tts:start AND fallback speakToDevice to enter blocked synthesize()
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'start');
  await synthStarted.promise;
  // Supersede with non-speaking '别说了' while fallback synthesize is blocked
  dev.sendJson({ type: 'listen', state: 'stop', text: '别说了' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  blockSynth.resolve();
  await new Promise((r) => setTimeout(r, 40));
  const abortTts = dev.textMessages.filter((m) => m.type === 'tts');
  assert.equal(abortTts.filter((m) => m.state === 'start').length, 1);
  assert.equal(abortTts.filter((m) => m.state === 'stop').length, 1, 'aborted fallback speakToDevice with ttsAlreadyStarted must emit synchronous tts:stop');

  // Case 2b: Fallback speakToDevice({ signal, ttsAlreadyStarted: true }) queued on _speakChain behind in-flight gw.speak() and aborted by '别说了' before run() starts
  dev.reset();
  const blockSpeak = Promise.withResolvers();
  const speakEntered = Promise.withResolvers();
  const origSynth = speechProvider.synthesize;
  speechProvider.synthesize = async (text) => {
    if (text.includes('插队播报')) {
      speakEntered.resolve();
      await blockSpeak.promise;
    }
    return origSynth(text);
  };
  try {
    dev.sendJson({ type: 'listen', state: 'start', mode: 'manual' });
    dev.sendBinary(Buffer.from([0xf8, 0x03]));
    dev.sendJson({ type: 'listen', state: 'stop' });
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'start');
    // Occupy device._speakChain with a slow gw.speak() before the turn reply reaches fallback speakToDevice
    const bgSpeak = gateway.speak({ deviceId: 'sc-r1', text: '插队播报占住队列。' });
    await speakEntered.promise;
    await new Promise((r) => setTimeout(r, 110));
    // Now fallback speakToDevice({ ttsAlreadyStarted: true }) is queued behind bgSpeak; supersede with '别说了'
    dev.sendJson({ type: 'listen', state: 'stop', text: '别说了' });
    await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
    blockSpeak.resolve();
    await bgSpeak;
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    speechProvider.synthesize = origSynth;
  }
  const queuedTts = dev.textMessages.filter((m) => m.type === 'tts');
  assert.equal(
    queuedTts.filter((m) => m.state === 'start').length,
    queuedTts.filter((m) => m.state === 'stop').length,
    `queued speakToDevice abort must close its handed-off tts:start cleanly: ${JSON.stringify(queuedTts)}`,
  );
});

test('build-release & index config include speedPresets, thinkingCue, and env flags', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/speedPresets.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/thinkingCue.mjs'));
  const bundle = buildGatewayBundle();
  assert.ok(bundle.bytes > 0);
  assert.equal(bundle.fileCount, GATEWAY_BUNDLE_FILES.length);

  const cfgDefault = loadConfigFromEnv({});
  assert.equal(cfgDefault.thinkingCue, false);
  assert.equal(cfgDefault.thinkingCueDelayMs, undefined);

  const cfgCustom = loadConfigFromEnv({
    STACKCHAN_THINKING_CUE: 'true',
    STACKCHAN_THINKING_CUE_DELAY_MS: '900',
  });
  assert.equal(cfgCustom.thinkingCue, true);
  assert.equal(cfgCustom.thinkingCueDelayMs, 900);
});
