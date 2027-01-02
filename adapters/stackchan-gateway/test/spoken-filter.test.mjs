import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { EventEmitter } from 'node:events';

import {
  DETAIL_HINT,
  DEFAULT_SPOKEN_MAX_CHARS,
  DEFAULT_SPOKEN_MAX_SENTENCES,
  VOICE_TURN_PROMPT_PREFIX, VOICE_TURN_PROMPT_COMPACT_PREFIX,
  VOICE_FRONT_DESK_HINT, VOICE_FRONT_DESK_COMPACT_HINT,
  buildVoiceTurnPrompt,
  extractSpokenSentences,
  stripAlreadySpokenPrefix,
} from '../src/spokenFilter.mjs';
import { createThinkingCueController, classifyToolCueCategory } from '../src/thinkingCue.mjs';
import { createStreamingSpeaker, runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { speakToDevice } from '../src/deviceSpeaker.mjs';
import { createAudioFocusManager, AUDIO_CHANNELS } from '../src/audioFocus.mjs';
import {
  DEFAULT_CONTROL_SPEAK_DEDUP_MS,
  selectPrimarySpeakTarget,
  createControlSpeakCoordinator,
} from '../src/controlSpeak.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';

test('full and compact voice screen requests route explicitly and retain tool discipline', () => {
  for (const compact of [false, true]) {
    assert.match(buildVoiceTurnPrompt('小车第一视角', { compact }), /kind="camera".*快照.*实时.*确认/);
    for (const transcript of ['网页摘要投屏', '机器人小屏图片', '电视清屏', '浏览器副屏卡片', '电脑画面放大']) {
      const prompt = buildVoiceTurnPrompt(transcript, { compact });
      assert.match(prompt, /screen_push.*image.*card.*webpage/);
      assert.match(prompt, /我自己的小屏.*快照.*target=stackchan/);
      assert.match(prompt, /电脑网页画面.*实时.*target=stage/);
      assert.match(prompt, /明确.*电视.*target=tv/);
      assert.match(prompt, /禁说.*副屏.*stage.*不明.*三种称呼.*确认/);
      assert.match(prompt, /clear=true/);
      assert.match(prompt, /不盲目重试/);
      assert.match(prompt, /原始公网链接/);
    }
  }
});

test('both voice prompts separate direct local lookups, async local research and Chief diagnostics within budget', () => {
  for (const [prefix, desk, budget] of [
    [VOICE_TURN_PROMPT_PREFIX, VOICE_FRONT_DESK_HINT, 378 + 594],
    [VOICE_TURN_PROMPT_COMPACT_PREFIX, VOICE_FRONT_DESK_COMPACT_HINT, 130 + 461],
  ]) {
    assert.match(prefix, /get_quick_summary/);
    assert.match(prefix, /本机.*并行grep\/glob\/view直答.*深查start_background_research即止/);
    assert.match(prefix, /不盲目重试/);
    assert.match(desk, /本机代码\/配置.*不转Chief.*禁串行.*并行≤3次/);
    assert.match(desk, /多文件.*异步.*自动播报.*勿让追问/);
    assert.match(desk, /仅跨机.*多节点.*Chief 台账.*一次handoff_to_chief.*慢.*waitForReply=false/);
    assert.match(desk, /不轮询|严禁在同一轮调用/);
    assert.doesNotMatch(desk, /重研究.*waitForReply|代码code_config_readonly/);
    assert.match(desk, /隐私.*网页确认.*不公放/);
    assert.ok(prefix.length + desk.length <= budget);
  }
});

test('both voice prefixes forbid internal identifiers and provide short approval and callback speech', () => {
  for (const prefix of [VOICE_TURN_PROMPT_PREFIX, VOICE_TURN_PROMPT_COMPACT_PREFIX]) {
    assert.match(prefix, /禁念.*术语.*英文标识符.*工具名.*Chief.*stage.*workOrder.*工单.*turnId/);
    assert.match(prefix, /审批.*网页端确认/);
    assert.match(prefix, /后台只说.*查好后我会主动告诉你/);
    assert.doesNotMatch(prefix, /稍后再问|还没收到结果/);
  }
});

test('both front desk prompts keep remote diagnostic categories and writes behind their respective gates', () => {
  for (const compact of [true, false]) {
    const prompt = buildVoiceTurnPrompt('查日志', { compact, readonlyFrontDesk: true });
    assert.match(prompt, /scope="readonly".*readonlyCategory/);
    for (const category of ['log_inspection', 'host_service_diagnostics', 'device_asr_diagnostics', 'work_order_pr_status']) {
      assert.ok(prompt.includes(category), category);
    }
    assert.match(prompt, /Owner 声纹.*待你拍板.*批准/);
    assert.match(prompt, /改代码.*重启.*scope="action".*待你拍板/);
  }
});

test('voice prompt includes time-bounded labels for multi-speaker turns and never labels mixed speech as one person', () => {
  const prompt = buildVoiceTurnPrompt('Hi there. Hello.', { speakerMatch: {
    multiSpeaker: true, speakerName: 'Dad', segments: [
      { startMs: 100, endMs: 2100, matched: true, speakerName: 'Dad', score: 0.64 },
      { startMs: 2400, endMs: 3900, matched: true, speakerName: 'Kid', score: 0.59 },
    ],
  } });
  assert.match(prompt, /Dad\(0\.1s-2\.1s, 0\.64\).*Kid\(2\.4s-3\.9s, 0\.59\)/);
  assert.match(prompt, /Hi there\. Hello\./);
  assert.doesNotMatch(prompt, /用户语音（说话人|主说话人/);
  assert.doesNotMatch(buildVoiceTurnPrompt('Hi.', { speakerName: 'Dad', speakerMatch: { reason: 'mixed_speakers' } }), /说话人：Dad/);
  assert.doesNotMatch(buildVoiceTurnPrompt('Hi.', { speakerMatch: { speakerName: 'Dad' }, hasEarlierAudio: true }), /说话人：Dad/);
});

function makeMockDevice(id = 'dev-1', { lastSeenAt = new Date().toISOString() } = {}) {
  const sentJson = [];
  return {
    id,
    lastSeenAt,
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    mcpSupported: true,
    sentJson,
    conn: {
      readyState: 'open',
      sendJson: (msg) => sentJson.push(msg),
      sendBinary: () => {},
    },
  };
}

function connectMockDevice({ port, deviceId }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    const emitter = new EventEmitter();
    const textMessages = [];
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);

    const parseFrames = () => {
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
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload, { masked: true }));
        }
      }
    };

    socket.on('connect', () => {
      socket.write([
        `GET /ws?deviceId=${encodeURIComponent(deviceId)} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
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
          textMessages,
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
          close() { socket.destroy(); },
        });
        parseFrames();
        return;
      }
      parseFrames();
    });
    socket.on('error', reject);
  });
}

test('spokenFilter strips internal opaque IDs and standalone git SHAs while preserving normal numbers and words', () => {
  const input = [
    '已提交审批（dec_abc12345），会话 s_82d4a60b71c28d9b 和工单 wo_98765432 都已更新。',
    '关联动作 hac_123456、批准 apr_abcdef、跟进 fu_654321、轮次 t_998877、消息 m_112233。',
    '最新提交 `624a4070` 与完整哈希 a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 已合并。',
    '日期 20261230 和普通数字 1234567 以及英文 defaced 应保持原样。',
  ].join('\n');

  const res = extractSpokenSentences(input, { maxChars: 600, maxSentences: 10 });
  for (const forbidden of [
    'dec_abc12345', 's_82d4a60b71c28d9b', 'wo_98765432',
    'hac_123456', 'apr_abcdef', 'fu_654321', 't_998877', 'm_112233',
    '624a4070', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', '（）',
  ]) {
    assert.equal(res.text.includes(forbidden), false, `should strip ${forbidden}: ${res.text}`);
  }
  assert.match(res.text, /已提交审批/);
  assert.match(res.text, /20261230/);
  assert.match(res.text, /1234567/);
  assert.match(res.text, /defaced/);
});

test('spokenFilter defaults to 320 chars / 5 sentences and honors explicit overrides', () => {
  assert.equal(DEFAULT_SPOKEN_MAX_CHARS, 320);
  assert.equal(DEFAULT_SPOKEN_MAX_SENTENCES, 5);

  const sixSentences = '第一句。第二句。第三句。第四句。第五句。第六句。';
  const defRes = extractSpokenSentences(sixSentences);
  assert.equal(defRes.truncated, true);
  assert.equal(defRes.sentences.length, 6); // 5 sentences + detail hint
  assert.equal(defRes.sentences.at(-1), DETAIL_HINT);
  assert.equal(defRes.text.includes('第六句'), false);

  const overrideRes = extractSpokenSentences(sixSentences, { maxSentences: 6, maxChars: 500 });
  assert.equal(overrideRes.truncated, false);
  assert.equal(overrideRes.sentences.length, 6);
  assert.match(overrideRes.text, /第六句/);

  const longParagraph = `${'今天系统运行非常稳定，各项核心指标都在正常范围内。'.repeat(20)}`;
  const charLimited = extractSpokenSentences(longParagraph);
  assert.equal(charLimited.truncated, true);
  assert.ok(charLimited.text.length <= 320, `expected <= 320 chars, got ${charLimited.text.length}`);
  assert.ok(charLimited.text.endsWith(DETAIL_HINT));
});

test('createStreamingSpeaker appends DETAIL_HINT cleanly once when truncated by sentence or char budget', async () => {
  const synthCalls = [];
  const device = makeMockDevice('dev-trunc');
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        synthCalls.push(text);
        return { audio: Buffer.from('OggS') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
    maxSentences: 2,
    maxChars: 320,
  });

  speaker.pushDelta({ delta: '第一句话长度足够不会合并到下一句里去。', textEpoch: 0, textEnd: 19 });
  await new Promise((r) => setTimeout(r, 15));
  speaker.pushDelta({ delta: '第二句话长度确实已经超过二十四个字符的流式合并阈值了。', textEpoch: 0, textEnd: 45 });
  await new Promise((r) => setTimeout(r, 15));
  speaker.pushDelta({ delta: '第三句话超出句子上限应当触发截断提示。', textEpoch: 0, textEnd: 63 });
  const res = await speaker.finish('第一句话长度足够不会合并到下一句里去。第二句话长度确实已经超过二十四个字符的流式合并阈值了。第三句话超出句子上限应当触发截断提示。第四句话也被截断。');
  assert.equal(res.streamed, true);
  assert.equal(synthCalls.filter((s) => s === DETAIL_HINT).length, 1, `expected exactly one DETAIL_HINT, got ${JSON.stringify(synthCalls)}`);
  assert.equal(synthCalls.at(-1), DETAIL_HINT);
  assert.equal(synthCalls.some((s) => s.includes('第三句话')), false);
});

test('createStreamingSpeaker guards against first-sentence early-split duplicate replay in finish()', async () => {
  assert.equal(
    stripAlreadySpokenPrefix('我刚才帮你检查了一下全部服务，接下来还要看日志。', ['我刚才帮你检查了一下全部服务，']),
    '接下来还要看日志。',
  );
  assert.equal(
    stripAlreadySpokenPrefix('我刚才帮你检查了一下全部服务，', ['我刚才帮你检查了一下全部服务，']),
    '',
  );

  const synthCalls = [];
  const device = makeMockDevice('dev-dedup');
  const speaker = createStreamingSpeaker({
    device,
    speechProvider: {
      configured: true,
      async synthesize(text) {
        synthCalls.push(text);
        return { audio: Buffer.from('OggS') };
      },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    downlinkPacing: false,
  });

  // Early split fires on first clause; then a duplicate prefix arrives in pending/final transition
  speaker.pushDelta({ delta: '我刚才帮你检查了一下全部服务，', textEpoch: 0, textEnd: 15 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(synthCalls, ['我刚才帮你检查了一下全部服务，']);

  // Simulate duplicate re-emission of the first clause followed by the remainder
  speaker.pushDelta({ delta: '我刚才帮你检查了一下全部服务，目前都正常。', textEpoch: 0, textEnd: 36 });
  const res = await speaker.finish('我刚才帮你检查了一下全部服务，目前都正常。');
  assert.equal(res.streamed, true);
  assert.deepEqual(synthCalls, ['我刚才帮你检查了一下全部服务，', '目前都正常。']);
});

test('speed and pitch pass through createStreamingSpeaker, runStreamingTurnReply, and speakToDevice', async () => {
  const receivedOpts = [];
  const speechProvider = {
    configured: true,
    getSpeed: () => 1.25,
    getPitch: () => 2,
    async synthesize(text, opts) {
      receivedOpts.push({ text, opts });
      return { audio: Buffer.from('OggS') };
    },
  };
  const audioCodec = { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } };

  // 1. createStreamingSpeaker inherits configured provider speed/pitch
  const dev1 = makeMockDevice('dev-sp1');
  const speaker = createStreamingSpeaker({ device: dev1, speechProvider, audioCodec, downlinkPacing: false });
  speaker.pushDelta({ delta: '语速音调测试。', textEpoch: 0, textEnd: 7 });
  await speaker.finish('语速音调测试。');
  assert.equal(receivedOpts.at(-1).opts.rate, '+25%');
  assert.equal(receivedOpts.at(-1).opts.speed, 1.25);
  assert.equal(receivedOpts.at(-1).opts.pitch, 2);

  // 2. runStreamingTurnReply forwards explicit speed/pitch overrides
  const dev2 = makeMockDevice('dev-sp2');
  await runStreamingTurnReply({
    hubClient: {
      async subscribeTurnDeltas(_sid, _tid, { onDelta }) {
        onDelta({ delta: '流式覆盖测试。', textEpoch: 0, textEnd: 7 });
        return { close() {} };
      },
      async waitForTurnReply() {
        return { status: 'completed', content: '流式覆盖测试。', message: {} };
      },
    },
    sessionId: 's_1',
    turnId: 't_1',
    device: dev2,
    stage: { updateSubtitle() {} },
    sessionRouter: { getActiveSession: () => null },
    speakToDevice: async (d, text, opts) => speakToDevice(d, text, { ...opts, speechProvider, audioCodec, downlinkPacing: false }),
    speechProvider,
    audioCodec,
    speed: 0.9,
    pitch: -3,
    downlinkPacing: false,
  });
  assert.equal(receivedOpts.at(-1).opts.rate, '-10%');
  assert.equal(receivedOpts.at(-1).opts.speed, 0.9);
  assert.equal(receivedOpts.at(-1).opts.pitch, -3);

  // 3. speakToDevice passes speed & pitch (explicit or from speechProvider)
  const dev3 = makeMockDevice('dev-sp3');
  await speakToDevice(dev3, '直接播报测试。', { speechProvider, audioCodec, downlinkPacing: false, speed: 1.5, pitch: 4 });
  assert.equal(receivedOpts.at(-1).opts.rate, '+50%');
  assert.equal(receivedOpts.at(-1).opts.speed, 1.5);
  assert.equal(receivedOpts.at(-1).opts.pitch, 4);
});

test('thinkingCue is silent by default and never speaks for handoff_to_chief or request_human_decision', () => {
  const dev = makeMockDevice('dev-cue');
  const defaultCtrl = createThinkingCueController({});
  const handleDefault = defaultCtrl.startTurnCue({ device: dev });
  assert.equal(handleDefault.triggerToolCue({ phase: 'start', name: 'web_search' }), false);

  const optedInCtrl = createThinkingCueController({ toolCueEnabled: true });
  const handleOptIn = optedInCtrl.startTurnCue({ device: dev });
  assert.equal(classifyToolCueCategory({ name: 'handoff_to_chief' }), 'silent');
  assert.equal(classifyToolCueCategory({ name: 'request_human_decision' }), 'silent');
  assert.equal(handleOptIn.triggerToolCue({ phase: 'start', name: 'handoff_to_chief' }), false);
  assert.equal(handleOptIn.triggerToolCue({ phase: 'start', name: 'request_human_decision' }), false);
  assert.equal(handleOptIn.fired(), false);
  handleOptIn.cancel();
});

test('controlSpeak: AudioFocus ALERT preemption, 5s dedup, and primary-device routing', async (t) => {
  assert.equal(DEFAULT_CONTROL_SPEAK_DEDUP_MS, 5000);

  // Unit: selectPrimarySpeakTarget picks most-recently-active open device when deviceId is omitted
  const dOld = makeMockDevice('dev-old', { lastSeenAt: '2026-12-30T01:00:00.000Z' });
  const dNew = makeMockDevice('dev-new', { lastSeenAt: '2026-12-30T02:00:00.000Z' });
  const dClosed = makeMockDevice('dev-closed', { lastSeenAt: '2026-12-30T03:00:00.000Z' });
  dClosed.conn.readyState = 'closed';
  const devMap = new Map([['dev-old', dOld], ['dev-new', dNew], ['dev-closed', dClosed]]);
  assert.deepEqual(selectPrimarySpeakTarget(devMap).map((d) => d.id), ['dev-new']);
  assert.deepEqual(selectPrimarySpeakTarget(devMap, 'dev-old').map((d) => d.id), ['dev-old']);
  assert.deepEqual(selectPrimarySpeakTarget(devMap, 'dev-closed'), []);

  // Unit: AudioFocus ALERT preempts CONTENT and resumes CONTENT on release + 5s dedup window
  const focusEvents = [];
  const audioFocus = createAudioFocusManager();
  const contentHandle = audioFocus.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'werewolf',
    onFocusChange: (focus) => focusEvents.push(focus),
  });
  assert.equal(contentHandle.getFocus(), 'foreground');

  let clock = 10_000;
  const coordinator = createControlSpeakCoordinator({
    audioFocus,
    AUDIO_CHANNELS,
    dedupWindowMs: 5000,
    nowImpl: () => clock,
  });

  let executed = 0;
  const first = await coordinator.runControlSpeak({
    text: '系统提醒：测试完成',
    targetKey: 'dev-new',
    execute: async () => {
      executed += 1;
      assert.equal(audioFocus.getForeground()?.channel, AUDIO_CHANNELS.ALERT);
      assert.equal(contentHandle.getFocus(), 'background');
      return { ok: true, deviceCount: 1 };
    },
  });
  assert.equal(first.ok, true);
  assert.equal(executed, 1);
  assert.equal(contentHandle.getFocus(), 'foreground', 'CONTENT must resume after ALERT completes');
  assert.deepEqual(focusEvents, ['foreground', 'background', 'foreground']);

  // Identical text within 5s window is deduplicated
  clock += 2000;
  const dup = await coordinator.runControlSpeak({
    text: '系统提醒：测试完成',
    targetKey: 'dev-new',
    execute: async () => { executed += 1; return { ok: true }; },
  });
  assert.deepEqual(dup, { ok: true, deduplicated: true });
  assert.equal(executed, 1);

  // After 5s window expires, identical text speaks again
  clock += 3500;
  const afterWindow = await coordinator.runControlSpeak({
    text: '系统提醒：测试完成',
    targetKey: 'dev-new',
    execute: async () => { executed += 1; return { ok: true }; },
  });
  assert.equal(afterWindow.ok, true);
  assert.equal(afterWindow.deduplicated, undefined);
  assert.equal(executed, 2);
  contentHandle.release('done');

  // Gateway HTTP integration: POST /control/speak routes to primary device & deduplicates within 5s
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    defaultSessionId: 's_ctrl_speak',
    speechProvider: {
      configured: true,
      async synthesize() { return { audio: Buffer.from('OggS') }; },
    },
    audioCodec: { async encodeAudioToOpus() { return [Buffer.from([0x18, 0x01])]; } },
    streamingAsr: false,
    lanPresenceProbe: false,
    onnxVoiceprint: false,
    downlinkPacing: false,
    logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  });
  const addr = await gateway.start();
  t.after(async () => { await gateway.stop(); });

  const devA = await connectMockDevice({ port: addr.port, deviceId: 'sc-primary-a' });
  t.after(() => devA.close());
  devA.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await devA.waitForJson((m) => m.type === 'hello');

  await new Promise((r) => setTimeout(r, 20));
  const devB = await connectMockDevice({ port: addr.port, deviceId: 'sc-primary-b' });
  t.after(() => devB.close());
  devB.sendJson({ type: 'hello', version: 2, audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
  await devB.waitForJson((m) => m.type === 'hello');

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const res1 = await fetch(`${baseUrl}/control/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '主设备播报测试。' }),
  });
  const body1 = await res1.json();
  assert.equal(body1.ok, true);
  assert.equal(body1.deviceCount, 1);
  assert.equal(body1.deviceId, 'sc-primary-b');
  assert.ok(devB.textMessages.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text.includes('主设备播报测试')));
  assert.equal(devA.textMessages.some((m) => m.type === 'tts' && m.state === 'sentence_start'), false);

  const res2 = await fetch(`${baseUrl}/control/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '主设备播报测试。' }),
  });
  const body2 = await res2.json();
  assert.deepEqual(body2, { ok: true, deduplicated: true });
});
