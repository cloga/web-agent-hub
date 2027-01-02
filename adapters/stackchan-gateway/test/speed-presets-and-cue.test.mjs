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
  DEEP_MODEL_UPGRADE_MAP,
  normalizeSpeedPreset,
  hasToolIntent,
  hasDeepThinkIntent,
  resolveDeepModel,
  resolveTurnExecutionOptions,
} from '../src/speedPresets.mjs';
import {
  DEFAULT_THINKING_CUE_DELAY_MS,
  DEFAULT_SLOW_PROGRESS_CUE_MS,
  SLOW_PROGRESS_CUE_PHRASE,
  THINKING_CUE_PHRASES,
  TOOL_CUE_PHRASES,
  classifyToolCueCategory,
  resolveSlowProgressCueMs,
  resolveToolWaitCueMs,
  createThinkingCueController,
} from '../src/thinkingCue.mjs';
import { resolveFirmwareEmotion, createHardwareController, speakToDevice } from '../src/deviceSpeaker.mjs';
import { createSessionRouter } from '../src/sessionRouter.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { buildVoiceTurnPrompt, VOICE_TURN_PROMPT_PREFIX, VOICE_TURN_PROMPT_COMPACT_PREFIX } from '../src/streamingSpeaker.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { waitForVoiceTurnReply } from '../src/streamingTurnWait.mjs';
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
    '小智，你把自己音量大一点声，音量怎么这么小？',
    '小智，帮我把声音调轻点儿吧',
    '把灯光调成蓝色吧',
    '抬头看着我',
    '帮我切换成火山语音',
    '那美股怎么样啊？明天A股会受影响吗',
    '你能看一下最近的数据吗？',
    '介绍一下天蚕土豆最新的一本新书',
    '你为什么不能联网？',
    '让 Chief 安排人把这个需求做了',
    '帮我给页面加个改名功能',
    '帮我修一下这个 bug',
    '提个需求优化一下按钮文案',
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
    '你声音挺温柔的',
    '我家宝宝平时作业老写不完，你给他鼓励鼓励',
    '大声朗读这首诗',
    '你最近怎么样？',
    '最近怎么了',
    '我最近情况不太好',
    '今年春节怎么样',
    '讲个小火车的故事',
  ]) {
    assert.equal(hasToolIntent(casual), false, `unexpected tool intent: ${casual}`);
  }

  // Deep think intent
  assert.equal(hasDeepThinkIntent('认真想想这道逻辑题'), true);
  assert.equal(hasDeepThinkIntent('帮我深入分析这个架构方案'), true);
  assert.equal(hasDeepThinkIntent('这个问题你仔细想想再回答我'), true);
  assert.equal(hasDeepThinkIntent('讲个笑话'), false);

  // Default/fast voice mode -> readonly + skills enabled (disableSkills=false) + none + concise promptHint
  const fastChat = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '讲个笑话',
  });
  assert.equal(fastChat.executionMode, 'readonly');
  assert.equal(fastChat.disableSkills, false);
  assert.equal(fastChat.reasoningEffort, 'none');
  assert.equal(fastChat.presetId, 'fast');
  assert.equal(fastChat.effectivePreset, 'fast');
  assert.equal(fastChat.toolEscaped, false);
  assert.equal(fastChat.deepEscalated, false);
  assert.equal(fastChat.promptHint, SPEED_PRESETS.fast.promptHint);

  // Balanced & deep presets load skills (disableSkills=false) and stay readonly
  const balancedChat = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'balanced', toolPolicy: 'safe_readonly' },
    transcript: '讲个笑话',
  });
  assert.equal(balancedChat.executionMode, 'readonly');
  assert.equal(balancedChat.disableSkills, false);
  assert.equal(balancedChat.reasoningEffort, 'none');

  const deepChat = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'deep', toolPolicy: 'safe_readonly' },
    transcript: '讲个笑话',
  });
  assert.equal(deepChat.executionMode, 'readonly');
  assert.equal(deepChat.disableSkills, false);
  assert.equal(deepChat.reasoningEffort, 'high');

  // Fast mode Tool-Intent Escape Valve -> readonly or hitl for single turn
  const fastCamera = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '看看桌子上有什么',
  });
  assert.equal(fastCamera.executionMode, 'readonly');
  assert.equal(fastCamera.toolEscaped, true);
  assert.equal(fastCamera.effectivePreset, 'fast');

  // Chief handoff / engineering requests escape fast+safe_readonly to readonly (exposing handoff_to_chief)
  const fastChiefHandoff = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '让 Chief 安排人给页面加上改名功能',
  });
  assert.equal(fastChiefHandoff.executionMode, 'readonly');
  assert.equal(fastChiefHandoff.toolEscaped, true);

  // buildVoiceTurnPrompt injects read-only front-desk delegation hint only when readonlyFrontDesk=true
  const frontDeskPrompt = buildVoiceTurnPrompt('帮我加个功能', { readonlyFrontDesk: true });
  assert.match(frontDeskPrompt, /handoff_to_chief\(scope="action"\)/);
  assert.match(frontDeskPrompt, /待你拍板/);
  const frontDeskCompact = buildVoiceTurnPrompt('帮我加个功能', { compact: true, readonlyFrontDesk: true });
  assert.match(frontDeskCompact, /只读语音前台/);
  const fullCapPrompt = buildVoiceTurnPrompt('帮我加个功能', { readonlyFrontDesk: false });
  assert.doesNotMatch(fullCapPrompt, /只读语音前台/);

  // Legacy full_with_approval binding is permanently locked to readonly (never hitl);
  // build/create/engineering requests escape fast mode to readonly so handoff_to_chief is available
  const legacyFullLogs = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'full_with_approval' },
    transcript: '帮我查一下宿主机日志',
  });
  assert.equal(legacyFullLogs.executionMode, 'readonly');
  assert.equal(legacyFullLogs.toolEscaped, true);

  const legacyFullBuild = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'full_with_approval' },
    transcript: '帮我给孩子做个小游戏',
  });
  assert.equal(legacyFullBuild.executionMode, 'readonly');
  assert.equal(legacyFullBuild.reasoningEffort, 'none');
  assert.equal(legacyFullBuild.effectivePreset, 'fast');
  assert.equal(legacyFullBuild.toolEscaped, true);
  assert.equal(legacyFullBuild.promptHint, SPEED_PRESETS.fast.promptHint);

  // Fast mode under safe_readonly still escapes to readonly for natural device control & real-time queries
  const fastSafeVolume = resolveTurnExecutionOptions({
    computeBinding: { speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '小智，你把自己音量大一点声，音量怎么这么小？',
  });
  assert.equal(fastSafeVolume.executionMode, 'readonly');
  assert.equal(fastSafeVolume.toolEscaped, true);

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

  // buildVoiceTurnPrompt appends presetHint cleanly, guides single-turn deep thinking & skill delegation
  assert.doesNotMatch(VOICE_TURN_PROMPT_PREFIX, /快速模式 \/ 均衡模式 \/ 深入思考模式/);
  assert.match(VOICE_TURN_PROMPT_PREFIX, /认真想想/);
  const promptWithSkills = buildVoiceTurnPrompt('帮我查一下楼盘网签', { readonlyFrontDesk: true });
  assert.match(promptWithSkills, /已启用 Skill/);
  assert.match(promptWithSkills, /只读查询类 Skill/);
  assert.match(promptWithSkills, /waitForReply=false/);
  assert.match(promptWithSkills, /严禁在同一轮调用 read_chief_handoff_result/);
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

    // voice_help guides single-turn deep thinking instead of 3-tier mode switching
    await executeLayer1VoiceCommand({ command: 'voice_help', topic: 'all' }, { device, speakToDevice: speakStub });
    assert.match(spoken.at(-1), /认真想想/);
    assert.doesNotMatch(spoken.at(-1), /快速模式、深入思考模式/);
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
    enabled: true,
    phrases: { normal: ['嗯，我想想。'], tool: ['好，我查一下。'] },
    logger: { debug() {}, warn() {} },
  });

  // 1. Cache miss + failing background synth: instant bubble, zero throw, cache remains 0, and onBeforeSpeak runs before tts:start
  const beforeSpeakEvents = [];
  const turn1 = cue.startTurnCue({
    device: dev,
    isDeepOrTool: true,
    onBeforeSpeak: () => {
      beforeSpeakEvents.push({ phase: 'cache_miss', ttsAlreadySent: sentJson.some((m) => m.type === 'tts' && m.state === 'start') });
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  await turn1.waitForIdle();
  assert.equal(turn1.fired(), true);
  assert.deepEqual(beforeSpeakEvents, [{ phase: 'cache_miss', ttsAlreadySent: false }]);
  assert.deepEqual(
    sentJson.map((m) => (m.type === 'llm' ? `llm:${m.emotion}` : `tts:${m.state}:${m.text || ''}`)),
    ['llm:doubtful', 'tts:start:', 'tts:sentence_start:好，我查一下…', 'tts:stop:'],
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
  const abortCtrl = new AbortController();
  const turn2 = cue.startTurnCue({ device: dev, volume: 70, signal: abortCtrl.signal, isDeepOrTool: false });
  await new Promise((r) => setTimeout(r, 50));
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

  // 4. The shared LRU now defaults to 64 entries, including memory-only custom cues.
  for (let i = 0; i < 67; i += 1) {
    await cue.warmPhrase(`短语-${i}`, { device: dev });
  }
  assert.equal(cue.getCacheSize(), 64);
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
    getProvider: () => 'azure',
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

  // Case 1: Fast Agent reply (< 60ms delayMs) -> cue NEVER fires; fast mode sends readonly + disableSkills + none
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
  assert.equal(sentTurns[0].executionMode, 'readonly');
  assert.equal(sentTurns[0].disableSkills, undefined);
  assert.equal(sentTurns[0].reasoningEffort, 'none');
  assert.match(sentTurns[0].prompt, /极简自然口语/);

  // Case 2: Slow Agent reply (> 60ms) with tool intent -> Escape Valve opens readonly, cache-hit tool cue plays with ZERO synth call during cue,
  // then cleanly emits tts:stop BEFORE real Agent tts:start, and e2eTelemetry ttfaMs reflects REAL Agent reply!
  dev.reset();
  synthLog = [];
  replyDelayMs = 190;
  asrText = '看看桌子上有什么';
  replyText = '桌子上有一杯咖啡。';
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x02]));
  dev.sendJson({ type: 'listen', state: 'stop' });

  // Wait for both cue stop AND real agent reply stop
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('咖啡'));
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop' && dev.textMessages.filter((x) => x.type === 'tts' && x.state === 'stop').length >= 2);

  assert.equal(sentTurns[1].executionMode, 'readonly', 'Tool-Intent Escape Valve must re-enable readonly tools');
  // Only the real Agent reply called speechProvider.synthesize (cue was a zero-cloud cache hit)
  assert.deepEqual(synthLog, ['桌子上有一杯咖啡。']);

  const ttsEvents = dev.textMessages
    .filter((m) => m.type === 'tts')
    .map((m) => `${m.state}:${m.text || ''}`);
  const cueStartIdx = ttsEvents.indexOf('start:');
  const cueTextIdx = ttsEvents.findIndex((e) => e === 'sentence_start:好，我查一下。');
  const cueStopIdx = ttsEvents.indexOf('stop:', cueStartIdx + 1);
  const realStartIdx = ttsEvents.indexOf('start:', cueStopIdx + 1);
  const realTextIdx = ttsEvents.findIndex((e) => e === 'sentence_start:桌子上有一杯咖啡。');
  assert.ok(cueStartIdx >= 0 && cueTextIdx > cueStartIdx && cueStopIdx > cueTextIdx, `expected cue sequence, got ${JSON.stringify(ttsEvents)}`);
  assert.ok(realStartIdx > cueStopIdx && realTextIdx > realStartIdx, `cue tts:stop must precede real Agent tts:start: ${JSON.stringify(ttsEvents)}`);

  // Wait a tick for e2eTelemetry to finish recording
  await new Promise((r) => setTimeout(r, 20));
  const diag = gateway.getDiagnostics();
  assert.equal(diag.telemetry.ttsErrors, 0);
  assert.equal(diag.lastDiagnostics.lastTtsError, null);
  assert.ok(diag.telemetry.lastTurn.ttfaMs >= 160, `ttfaMs (${diag.telemetry.lastTurn.ttfaMs}) must reflect real Agent reply (>=160ms), not 60ms cue`);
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

test('gateway integration: streaming delta mid-cue and Hub turn error both drain cue tts:stop before subsequent speech, and cache-miss warmup errors never pollute diagnostics', async (t) => {
  let failTurn = false;
  let holdTurn = false;
  let onDeltaCb = null;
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
        const timer = holdTurn ? null : setTimeout(resolve, failTurn ? 90 : 120);
        signal?.addEventListener?.('abort', () => { if (timer) clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
      });
      if (failTurn) throw new Error('Hub backend 502');
      onDeltaCb?.({ delta: '流式第一句到了。', textEpoch: 0, textEnd: 8 });
      await new Promise((r) => setTimeout(r, 20));
      return { status: 'completed', content: '流式第一句到了。', message: {} };
    },
    async stopTurn() {},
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
    // 10 packets @ 30ms = 300ms cue duration so streaming delta arrives mid-cue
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

  // 1. Cache miss + failing background warmup -> bubble plays, real reply streams, zero TTS error pollution
  failCueWarmup = true;
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x01]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop' && dev.textMessages.filter((x) => x.type === 'tts' && x.state === 'stop').length >= 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gateway.getDiagnostics().telemetry.ttsErrors, 0);
  assert.equal(gateway.getDiagnostics().lastDiagnostics.lastTtsError, null);

  // 2. Warm cache, then trigger slow streaming reply arriving mid-cue -> cue drains tts:stop strictly before real tts:start
  failCueWarmup = false;
  await gateway.warmThinkingCues();
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x02]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop' && dev.textMessages.filter((x) => x.type === 'tts' && x.state === 'stop').length >= 2);

  const ttsSeq = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  const firstStop = ttsSeq.indexOf('stop:');
  const secondStart = ttsSeq.indexOf('start:', 1);
  assert.ok(firstStop > 0 && secondStart > firstStop, `cue must emit tts:stop before streaming tts:start: ${JSON.stringify(ttsSeq)}`);

  // 3. Hub turn error mid-cue -> cue drains tts:stop strictly before error speech tts:start
  failTurn = true;
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'start' });
  dev.sendBinary(Buffer.from([0xf8, 0x03]));
  dev.sendJson({ type: 'listen', state: 'stop' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop' && dev.textMessages.filter((x) => x.type === 'tts' && x.state === 'stop').length >= 2);
  const errSeq = dev.textMessages.filter((m) => m.type === 'tts').map((m) => `${m.state}:${m.text || ''}`);
  const errCueStop = errSeq.indexOf('stop:');
  const errSpeechStart = errSeq.indexOf('start:', 1);
  assert.ok(errCueStop > 0 && errSpeechStart > errCueStop, `cue must emit tts:stop before error speech tts:start: ${JSON.stringify(errSeq)}`);

  // 4. Mid-cue turn supersession by inline Layer-1 voice command -> cue synchronously emits tts:stop strictly before superseding turn tts:start
  failTurn = false;
  holdTurn = true;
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

test('build-release & index config include speedPresets, thinkingCue, and env flags', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/speedPresets.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/thinkingCue.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/controlSpeak.mjs'));
  const bundle = buildGatewayBundle();
  assert.ok(bundle.bytes > 0);
  assert.equal(bundle.fileCount, GATEWAY_BUNDLE_FILES.length);

  const cfgDefault = loadConfigFromEnv({});
  assert.equal(cfgDefault.thinkingCue, false);
  assert.equal(cfgDefault.toolCue, false);
  assert.equal(cfgDefault.thinkingCueDelayMs, undefined);

  const cfgCustom = loadConfigFromEnv({
    STACKCHAN_THINKING_CUE: 'true',
    STACKCHAN_TOOL_CUE: 'true',
    STACKCHAN_THINKING_CUE_DELAY_MS: '900',
  });
  assert.equal(cfgCustom.thinkingCue, true);
  assert.equal(cfgCustom.toolCue, true);
  assert.equal(cfgCustom.thinkingCueDelayMs, 900);
});

test('event-driven tool cue: silent by default, suppresses handoff_to_chief/request_human_decision, and speaks once when opted in', async (t) => {
  assert.equal(classifyToolCueCategory({ name: 'web_search', label: '正在调用 web_search…' }), 'web');
  assert.equal(classifyToolCueCategory({ name: 'device_take_photo', label: '正在拍照…' }), 'photo');
  assert.equal(classifyToolCueCategory({ name: 'powershell', label: '正在执行命令…' }), 'generic');
  assert.equal(classifyToolCueCategory({ name: 'device_get_diagnostics' }), 'device');
  assert.equal(classifyToolCueCategory({ name: 'handoff_to_chief', label: '正在调用 handoff_to_chief…' }), 'silent');
  assert.equal(classifyToolCueCategory({ name: 'request_human_decision', label: '正在调用 request_human_decision…' }), 'silent');

  const synthCalls = [];
  const stopTurnCalls = [];
  let emitTool = null;
  let releaseTurn = Promise.withResolvers();
  let turnStarted = Promise.withResolvers();

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_tool_cue',
    pipelineMode: 'agent',
    toolCue: true,
    streamingAsr: false,
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    downlinkPacing: false,
    speechProvider: {
      configured: true,
      getProvider: () => 'volcengine',
      getTtsProvider: () => 'volcengine',
      getVoice: () => 'zh_female_cancan_mars_bigtts',
      async synthesize(text) {
        synthCalls.push(text);
        return { audio: Buffer.from(`ID3\x03${text}`), mime: 'audio/mpeg' };
      },
      async transcribe() { return { text: '' }; },
    },
    audioCodec: {
      async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; },
    },
    hubClient: {
      configured: true,
      async sendTurn() {
        return { sessionId: 's_tool_cue', turnId: 't_tool_cue' };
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
        return { status: 'completed', content: '美古最新局势已经查到。' };
      },
      async stopTurn(sid) {
        stopTurnCalls.push(sid);
        return { ok: true };
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { releaseTurn.resolve(); await gateway.stop(); });

  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-tool-cue' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 1, features: { mcp: false }, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  await gateway.warmThinkingCues();
  assert.ok(synthCalls.includes(TOOL_CUE_PHRASES.web), 'warmThinkingCues should pre-warm web tool cue');
  assert.ok(synthCalls.includes(TOOL_CUE_PHRASES.photo), 'warmThinkingCues should pre-warm photo tool cue');
  assert.ok(synthCalls.includes(TOOL_CUE_PHRASES.generic), 'warmThinkingCues should pre-warm generic tool cue');
  assert.ok(synthCalls.includes(TOOL_CUE_PHRASES.device));
  synthCalls.length = 0;

  // Start a turn in auto mode; fire web_search tool -> speaks cached web cue once
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '帮我搜一下古巴和美国的最新新闻' });
  await turnStarted.promise;

  // Passive thinking event, phase:'finish', and fast approval tools (handoff_to_chief / request_human_decision) must NOT trigger voice cue
  emitTool({ label: '正在思考…', totalCount: 0, activeCount: 0 });
  emitTool({ phase: 'finish', name: 'web_search', label: '工具执行完成…', totalCount: 1, activeCount: 0 });
  emitTool({ phase: 'start', name: 'handoff_to_chief', label: '正在调用 handoff_to_chief…', totalCount: 1, activeCount: 1 });
  emitTool({ phase: 'start', name: 'request_human_decision', label: '正在调用 request_human_decision…', totalCount: 1, activeCount: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'start').length, 0);

  // Real web_search tool event triggers cached web cue (zero new cloud TTS calls)
  emitTool({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === TOOL_CUE_PHRASES.web);
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(synthCalls.length, 0, 'pre-warmed tool cue must play from cache with zero cloud TTS calls');

  // Firmware bounce-back listen:start (mode: auto) right after cue tts:stop MUST be ignored and NOT abort the turn!
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stopTurnCalls.length, 0, 'post-cue auto listen:start bounce-back must not abort active tool turn');
  assert.equal(gateway.getStatus().telemetry.postCueSuppressed, 1);

  // Second tool call in the same turn must NOT repeat the voice cue
  const ttsStartsBeforeSecondTool = dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'start').length;
  emitTool({ phase: 'start', name: 'web_fetch', label: '正在读取网页…', totalCount: 2, activeCount: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(dev.textMessages.filter((m) => m.type === 'tts' && m.state === 'start').length, ttsStartsBeforeSecondTool);

  // Complete turn -> final answer speaks cleanly
  releaseTurn.resolve();
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('美古最新局势已经查到'));
  assert.equal(stopTurnCalls.length, 0);

  // Explicit abort during post-cue suppression window MUST STILL abort immediately
  releaseTurn = Promise.withResolvers();
  turnStarted = Promise.withResolvers();
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '再查一条新闻' });
  await turnStarted.promise;
  emitTool({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  dev.sendJson({ type: 'abort', reason: 'wake_word_detected' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stopTurnCalls.length, 1, 'explicit abort must still cancel turn immediately');

  // A genuine start shortly after an audible cue is no longer swallowed by a multi-second suppression window.
  releaseTurn = Promise.withResolvers();
  turnStarted = Promise.withResolvers();
  dev.textMessages.length = 0;
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  dev.sendJson({ type: 'listen', state: 'stop', text: '第三轮普通提问' });
  await turnStarted.promise;
  emitTool({ phase: 'start', name: 'web_search', label: '正在调用 web_search…', totalCount: 1, activeCount: 1 });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  await new Promise((r) => setTimeout(r, 150));
  dev.sendJson({ type: 'listen', state: 'start', mode: 'auto' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(stopTurnCalls.length, 2, 'stale suppressAutoListenUntil must not leak into subsequent turns');
});

test('deep-mode per-preset model routing, compact voice prompt prefix, and turn-start PubSub prewarm (Issue #1162)', async (t) => {
  // 1. resolveDeepModel & resolveTurnExecutionOptions model routing
  // DeepSeek Flash stays on itself under deep escalation (reasoningEffort: high) to avoid 22-42s Pro latency unless deepModel is explicitly configured
  assert.equal(DEEP_MODEL_UPGRADE_MAP['deepseek-official/deepseek-flash'], undefined);
  assert.deepEqual(resolveDeepModel('deepseek-official/deepseek-flash'), {
    model: 'deepseek-official/deepseek-flash',
    upgraded: false,
  });
  assert.deepEqual(resolveDeepModel('volcengine/doubao-seed-2-2-turbo-261215'), {
    model: 'volcengine/doubao-seed-2-1-pro-260915',
    upgraded: true,
  });
  assert.deepEqual(resolveDeepModel('deepseek-official/deepseek-v4-pro'), {
    model: 'deepseek-official/deepseek-v4-pro',
    upgraded: false,
  });
  assert.deepEqual(resolveDeepModel('deepseek-official/deepseek-flash', 'custom/pro-model'), {
    model: 'custom/pro-model',
    upgraded: true,
  });
  assert.deepEqual(resolveDeepModel('deepseek-official/deepseek-flash', 'off'), {
    model: 'deepseek-official/deepseek-flash',
    upgraded: false,
  });

  const fastExec = resolveTurnExecutionOptions({
    computeBinding: { model: 'deepseek-official/deepseek-flash', speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '今天天气不错',
  });
  assert.equal(fastExec.model, 'deepseek-official/deepseek-flash');
  assert.equal(fastExec.modelUpgraded, false);
  assert.equal(fastExec.disableSkills, false);

  const deepEscalatedExec = resolveTurnExecutionOptions({
    computeBinding: { model: 'deepseek-official/deepseek-flash', speedPreset: 'fast', toolPolicy: 'safe_readonly' },
    transcript: '认真想想为什么量子纠缠不能超光速通信',
  });
  assert.equal(deepEscalatedExec.effectivePreset, 'deep');
  assert.equal(deepEscalatedExec.reasoningEffort, 'high');
  assert.equal(deepEscalatedExec.disableSkills, false);
  assert.equal(deepEscalatedExec.model, 'deepseek-official/deepseek-flash');
  assert.equal(deepEscalatedExec.modelUpgraded, false);

  const explicitDeepExec = resolveTurnExecutionOptions({
    computeBinding: { model: 'deepseek-official/deepseek-flash', speedPreset: 'fast', toolPolicy: 'safe_readonly', deepModel: 'gpt-6.2-sol' },
    transcript: '认真想想为什么量子纠缠不能超光速通信',
  });
  assert.equal(explicitDeepExec.model, 'gpt-6.2-sol');
  assert.equal(explicitDeepExec.modelUpgraded, true);

  const envCfg = loadConfigFromEnv({ STACKCHAN_DEEP_MODEL: 'deepseek-official/deepseek-v4-pro' });
  assert.equal(envCfg.deepModel, 'deepseek-official/deepseek-v4-pro');

  // 2. Compact prompt prefix is dramatically smaller while keeping [StackChan 语音对话] marker
  assert.ok(Buffer.byteLength(VOICE_TURN_PROMPT_COMPACT_PREFIX, 'utf8') < 360);
  for (const compact of [false, true]) {
    const prompt = buildVoiceTurnPrompt('test', { compact, readonlyFrontDesk: true });
    assert.match(prompt, /闲聊.*免工具.*禁串行.*并行≤3次/);
    assert.match(prompt, /不盲目重试/);
    assert.match(prompt, /仅跨机.*Chief 台账.*一次handoff_to_chief/);
    assert.match(prompt, /已启用 Skill/);
  }
  assert.ok(Buffer.byteLength(VOICE_TURN_PROMPT_PREFIX, 'utf8') > 600);
  const compactPrompt = buildVoiceTurnPrompt('讲个笑话', { compact: true, presetHint: SPEED_PRESETS.fast.promptHint });
  assert.equal(compactPrompt, `${VOICE_TURN_PROMPT_COMPACT_PREFIX}\n${SPEED_PRESETS.fast.promptHint}\n\n用户语音：讲个笑话`);

  // 3. Gateway multi-turn integration: Turn 1 uses full prefix, Turn 2 uses compact prefix, deep turn upgrades model, and prewarmPubSub fires before sendTurn
  const callOrder = [];
  const sentTurns = [];
  let hubClosed = false;
  const hubClient = {
    async prewarmPubSub(sessionId) {
      callOrder.push(`prewarm:${sessionId}`);
      return true;
    },
    async sendTurn(sessionId, opts) {
      callOrder.push(`sendTurn:${sessionId}`);
      sentTurns.push({ sessionId, ...opts });
      return { turnId: `t_${sentTurns.length}` };
    },
    async waitForTurnReply() {
      return { status: 'completed', content: '收到啦。', message: {} };
    },
    async subscribeTurnDeltas() {
      return { close() {}, isConnected: () => false, getWakeSeq: () => 0, onWake: () => () => {} };
    },
    async stopTurn() {},
    close() { hubClosed = true; },
  };
  const speechProvider = {
    configured: true,
    getProvider: () => 'azure',
    getAsrProvider: () => 'azure',
    getTtsProvider: () => 'azure',
    getVoice: () => 'zh-CN-XiaoxiaoNeural',
    async synthesize() {
      return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
    },
  };
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_opt_1',
    speechProvider,
    hubClient,
    audioCodec: { encodeAudioToOpus: async () => [Buffer.from([0xf8, 0x01])] },
    streamingAsr: false,
    lanPresenceProbe: false,
    downlinkPacing: false,
    thinkingCue: false,
    logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  });
  gateway.bindCompute({
    hostId: 'home-dell-7400-dsh',
    sessionId: 's_opt_1',
    model: 'deepseek-official/deepseek-flash',
    reasoningEffort: 'none',
    toolPolicy: 'safe_readonly',
    speedPreset: 'fast',
  });
  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });
  const dev = await connectMockDevice({ port: addr.port, deviceId: 'sc-opt-test' });
  t.after(() => dev.close());
  dev.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await dev.waitForJson((m) => m.type === 'hello');

  // Turn 1: full prefix + flash model + prewarmPubSub called before sendTurn
  dev.sendJson({ type: 'listen', state: 'stop', text: '第一句闲聊' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, 1);
  assert.ok(sentTurns[0].prompt.startsWith(VOICE_TURN_PROMPT_PREFIX), 'Turn 1 must use full voice prompt prefix');
  assert.equal(sentTurns[0].model, 'deepseek-official/deepseek-flash');
  assert.equal(callOrder[0], 'prewarm:s_opt_1');
  assert.equal(callOrder[1], 'sendTurn:s_opt_1');

  // Turn 2 (same session): compact prefix + deep escalation elevates reasoningEffort=high while keeping deepseek-flash
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'stop', text: '认真想想为什么天空是蓝色的' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, 2);
  assert.ok(sentTurns[1].prompt.startsWith(VOICE_TURN_PROMPT_COMPACT_PREFIX), 'Turn 2 must use compact voice prompt prefix');
  assert.equal(sentTurns[1].model, 'deepseek-official/deepseek-flash');
  assert.equal(sentTurns[1].reasoningEffort, 'high');

  // Turn 3: computeBinding.deepModel='off' survives bindCompute() and disables deep model upgrade
  gateway.bindCompute({
    hostId: 'home-dell-7400-dsh',
    sessionId: 's_opt_1',
    model: 'deepseek-official/deepseek-flash',
    reasoningEffort: '',
    toolPolicy: 'safe_readonly',
    speedPreset: 'deep',
    deepModel: 'off',
  });
  assert.equal(gateway.getStatus().computeBinding.deepModel, 'off');
  dev.reset();
  dev.sendJson({ type: 'listen', state: 'stop', text: '分析这个系统的瓶颈' });
  await dev.waitForJson((m) => m.type === 'tts' && m.state === 'stop');
  assert.equal(sentTurns.length, 3);
  assert.equal(sentTurns[2].model, 'deepseek-official/deepseek-flash');
  assert.equal(sentTurns[2].reasoningEffort, 'high');

  // Turn 4: computeBinding.deepModel explicit override persists across sessionRouter reload
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-deep-model-'));
  try {
    const statePath = path.join(tmpStateDir, 'state.json');
    const r1 = createSessionRouter({ defaultSessionId: 's_dm', stateFile: statePath });
    r1.bindCompute({ hostId: 'h1', sessionId: 's_dm', model: 'deepseek-official/deepseek-flash', speedPreset: 'deep', deepModel: 'volcengine/doubao-seed-2-1-pro-260915' });
    const r2 = createSessionRouter({ defaultSessionId: 's_dm', stateFile: statePath });
    assert.equal(r2.getComputeBinding().deepModel, 'volcengine/doubao-seed-2-1-pro-260915');
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }

  await gateway.stop();
  assert.equal(hubClosed, true, 'gateway.stop() must close hubClient persistent PubSub resources');
});

test('tool wait delay accepts only positive numeric settings', () => {
  for (const raw of [undefined, null, true, false, '', '  ', [2500], {}, Infinity]) assert.equal(resolveToolWaitCueMs(raw), 0);
  assert.equal(resolveToolWaitCueMs('2500'), 2500);
  assert.equal(resolveToolWaitCueMs(1), 50);
});

for (const calls of [1, 14]) {
  test(`tool wait: ${calls} fast call(s) preserve the original 30s turn deadline`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { toolWaitCueMs, slowProgressCueMs } = loadConfigFromEnv({ STACKCHAN_TOOL_WAIT_CUE_MS: '2500' });
    const phrases = [];
    const device = { conn: { readyState: 'open', sendJson() {} } };
    const handle = createThinkingCueController({
      toolWaitCueMs, slowProgressCueMs,
      speechProvider: { configured: true, async synthesize(phrase) { phrases.push(phrase); return null; } },
    }).startTurnCue({ device });
    for (let ordinal = 1; ordinal <= calls; ordinal++) {
      const tool = { name: 'list_devices', ordinal };
      handle.triggerToolCue({ ...tool, phase: 'start' });
      t.mock.timers.tick(2000);
      handle.triggerToolCue({ ...tool, phase: 'finish' });
    }
    t.mock.timers.tick(29_999 - calls * 2000);
    assert.equal(handle.fired(), false);
    t.mock.timers.tick(1);
    await handle.waitForIdle();
    assert.deepEqual(phrases, [SLOW_PROGRESS_CUE_PHRASE]);
    handle.triggerToolCue({ name: 'smart_home_list', phase: 'start' });
    t.mock.timers.tick(30_000);
    assert.equal(phrases.length, 1);
  });
}

test('delayed tool transition is opt-in, ignores fast and silent tools, and drains on the first reply delta', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(loadConfigFromEnv({}).toolWaitCueMs, 0);
  const config = loadConfigFromEnv({ STACKCHAN_TOOL_WAIT_CUE_MS: '2500', STACKCHAN_SLOW_PROGRESS_CUE_MS: 'off' });
  const events = [];
  const device = { id: 'cue', conn: { readyState: 'open', sendJson: (m) => events.push(m), sendBinary() {} },
    audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60 };
  const cue = createThinkingCueController({
    toolWaitCueMs: config.toolWaitCueMs, slowProgressCueMs: config.slowProgressCueMs, downlinkPacing: false,
    enabled: true, delayMs: 500,
    speechProvider: { configured: true, synthesize: async () => ({ audio: wrapPcm16AsWav(Buffer.alloc(320)) }) },
    audioCodec: { encodeAudioToOpus: async () => [Buffer.from([1])] },
  });
  const handle = cue.startTurnCue({ device });
  for (const name of ['handoff_to_chief', 'request_human_decision']) handle.triggerToolCue({ name, phase: 'start' });
  t.mock.timers.tick(3000);
  const start = { name: 'list_devices', phase: 'start', ordinal: 1 };
  handle.triggerToolCue(start);
  t.mock.timers.tick(2499);
  handle.triggerToolCue({ ...start, phase: 'finish', activeCount: 2 });
  t.mock.timers.tick(100);
  assert.equal(handle.fired(), false);
  handle.triggerToolCue({ ...start, ordinal: 2 });
  handle.triggerToolCue({ ...start, ordinal: 3 });
  handle.triggerToolCue({ ...start, ordinal: 2, phase: 'finish' });
  t.mock.timers.tick(2499);
  assert.equal(handle.fired(), false);
  t.mock.timers.tick(1);
  assert.equal(handle.fired(), true);
  await new Promise(setImmediate);
  handle.cancel();
  await handle.waitForIdle();
  assert.equal(events.filter((m) => m.state === 'sentence_start').length, 1);
  assert.equal(events.filter((m) => m.state === 'stop').length, 1);

  const fast = createThinkingCueController({ toolWaitCueMs: 2500 }).startTurnCue({ device });
  let firstDeltas = 0;
  await waitForVoiceTurnReply({
    speaker: { notifyTool() {}, pushDelta() {} },
    onToolEvent: fast.triggerToolCue, onFirstReplyDelta() { firstDeltas++; fast.cancel(); },
    hubClient: {
      subscribeTurnDeltas(_session, _turn, { onTool, onDelta }) {
        onTool(start);
        onDelta({ delta: ' ' });
        assert.equal(firstDeltas, 0);
        onDelta({ delta: 'reply' });
        onDelta({ delta: ' continued' });
        t.mock.timers.tick(30_000);
      },
      waitForTurnReply() { return { status: 'completed' }; },
    },
  });
  assert.equal(fast.fired(), false);
  assert.equal(firstDeltas, 1);

  const cold = Promise.withResolvers();
  const pending = createThinkingCueController({
    toolWaitCueMs: 2500,
    speechProvider: { configured: true, synthesize: () => cold.promise },
  }).startTurnCue({ device });
  pending.triggerToolCue(start);
  t.mock.timers.tick(2500);
  assert.equal(pending.fired(), true);
  pending.cancel();
  await pending.waitForIdle();
  cold.resolve(null);
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.equal(events.filter((m) => m.state === 'sentence_start').length, 1);
});

test('slow progress cue defaults to 30s, fires once during slow tool calls, ignores silent tools, and cancels cleanly', async () => {
  assert.equal(DEFAULT_SLOW_PROGRESS_CUE_MS, 30_000);
  assert.equal(resolveSlowProgressCueMs(undefined), 30_000);
  assert.equal(resolveSlowProgressCueMs('off'), 0);
  assert.equal(resolveSlowProgressCueMs('60000'), 60_000);
  assert.equal(loadConfigFromEnv({}).slowProgressCueMs, 30_000);
  assert.equal(loadConfigFromEnv({ STACKCHAN_SLOW_PROGRESS_CUE_MS: '60000' }).slowProgressCueMs, 60_000);
  assert.equal(loadConfigFromEnv({ STACKCHAN_SLOW_PROGRESS_CUE_MS: 'off' }).slowProgressCueMs, 0);

  const sentJson = [];
  const dev = {
    id: 'sc-slow-cue',
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    mcpSupported: true,
    audioEpoch: 0,
    conn: {
      readyState: 'open',
      sendJson: (m) => sentJson.push(m),
      sendBinary: () => {},
    },
  };
  let synthCount = 0;
  const cue = createThinkingCueController({
    enabled: false,
    toolCueEnabled: false,
    slowProgressCueMs: 60,
    downlinkPacing: false,
    speechProvider: {
      configured: true,
      getTtsProvider: () => 'volcengine',
      synthesize: async () => {
        synthCount += 1;
        return { audio: wrapPcm16AsWav(Buffer.alloc(320)), contentType: 'audio/wav' };
      },
    },
    audioCodec: {
      encodeAudioToOpus: async () => [Buffer.from([0xaa, 0xbb])],
    },
  });

  // 1. No tool event -> never fires even past slowProgressCueMs.
  const noToolTurn = cue.startTurnCue({ device: dev });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(noToolTurn.fired(), false);
  noToolTurn.cancel();

  // 2. Silent tool (handoff_to_chief) -> never fires.
  const silentTurn = cue.startTurnCue({ device: dev });
  assert.equal(silentTurn.triggerToolCue({ name: 'handoff_to_chief', phase: 'start' }), false);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(silentTurn.fired(), false);
  silentTurn.cancel();

  // 3. Real tool call cancelled before threshold -> never fires.
  const fastToolTurn = cue.startTurnCue({ device: dev });
  assert.equal(fastToolTurn.triggerToolCue({ name: 'ask_host_readonly', phase: 'start' }), false);
  await new Promise((r) => setTimeout(r, 20));
  fastToolTurn.cancel();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(fastToolTurn.fired(), false);
  assert.equal(synthCount, 0);

  // 4. Slow real tool call exceeding threshold -> fires once with SLOW_PROGRESS_CUE_PHRASE.
  const slowToolTurn = cue.startTurnCue({ device: dev });
  assert.equal(slowToolTurn.triggerToolCue({ name: 'ask_host_readonly', phase: 'start' }), false);
  assert.equal(slowToolTurn.triggerToolCue({ name: 'device_get_diagnostics', phase: 'start' }), false);
  await new Promise((r) => setTimeout(r, 95));
  await slowToolTurn.waitForIdle();
  assert.equal(slowToolTurn.fired(), true);
  assert.equal(synthCount, 1);
  assert.ok(sentJson.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === SLOW_PROGRESS_CUE_PHRASE));
  assert.equal(sentJson.at(-1)?.state, 'stop');
  slowToolTurn.cancel();
});
