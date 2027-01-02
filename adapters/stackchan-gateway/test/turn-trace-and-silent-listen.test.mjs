import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isPotentialControlPrefix,
  parseAgentReplyDirective,
  formatSilentStatusSummary,
  isExplicitWakeOrDirectCall,
  isUserRequestingPassive,
  createListenModeController,
  createTurnTraceStore,
  rmsToDbfs,
} from '../src/turnTrace.mjs';
import { buildVoiceTurnPrompt, runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createHardwareController } from '../src/deviceSpeaker.mjs';
import { createUplinkListenController } from '../src/continuationWatch.mjs';
import { computeSemanticSilenceMs, createAutoListenVad } from '../src/vad.mjs';

test('ASR periods do not yield the floor; duration, nonempty clauses and explicit handoffs set patience', () => {
  const ms = computeSemanticSilenceMs;
  for (const text of ['现在几点了？', '大声点', '小声点。', '好的。', '谢谢', '换一首。', '停一下', '没问题。']) {
    assert.equal(ms(text), 700, text);
  }
  assert.equal(ms('窗外下雨了。'), 1100);
  for (const tail of ['现在', '目前', '我觉得', '角度', '方面', '情况', '问题', '之后', '原则', '层面', '首先', '第三', '反过来']) {
    assert.equal(ms(`${tail}。`), 2100, tail);
    assert.equal(ms(`我们再讨论一下${tail}。`, { speechDurationMs: 15_000 }), 3300, tail);
  }
  assert.equal(ms('', { speechDurationMs: 3199 }), 1100);
  assert.equal(ms('', { speechDurationMs: 3200 }), 2100);
  assert.equal(ms('雨停了。', { speechDurationMs: 9999 }), 2100);
  assert.equal(ms('', { speechDurationMs: 10_000 }), 2700);
  assert.equal(ms('云'.repeat(18)), 2100);
  assert.equal(ms('云'.repeat(45)), 2700);
  assert.equal(ms('下雨了，最好带上雨衣'), 2100);
  assert.equal(ms('起风。下雨。打雷。放晴。'), 2700);
  for (const tail of ['，云', '、新路线', '；沿着小路走', '，从这个角度', '，然后呢', '，但是', '的', '的颜']) {
    assert.equal(ms(`我们刚才讨论过的计划${tail}。`, { speechDurationMs: 12_000 }), 3300, tail);
  }
  for (const end of ['你觉得呢？', '怎么看？', '对不对？', '帮我查一下。', '帮我总结一下']) {
    assert.equal(ms(`刚才讨论了两条路线，${end}`, { speechDurationMs: 25_000 }), 1100, end);
  }
});

test('monologue survives a two-second breath, then hands off once after a closing question', async () => {
  const device = { audioChunks: [], audioFormat: 'opus', audioFrameDurationMs: 60 };
  let partial = '院子里的花都开了。';
  const ends = [];
  const vad = createAutoListenVad({
    device, initialSpeechDetected: true, initialSpeechDurationMs: 12_000,
    audioCodec: { decodeOpusToPcm16: async () => speechFrame(500) },
    getPartialTranscript: () => partial,
    onSpeechEnd: (reason, meta) => ends.push([reason, meta.silenceThresholdMs]),
  });
  const feed = async (count, frame) => {
    device.audioChunks.push(...Array(count).fill(frame));
    vad.onFrame();
    await new Promise(setImmediate);
  };
  const dtx = Buffer.from([0xf8, 0, 1]);
  vad.start();
  await feed(34, dtx);
  assert.deepEqual(ends, []);
  await feed(5, Buffer.alloc(32, 1));
  partial += '你觉得呢？';
  await feed(20, dtx);
  assert.deepEqual(ends, [['silence', 1100]]);
});

test('late partial extends inactivity past the monologue silence tier without restarting the full timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let partial = '';
  let end;
  const vad = createAutoListenVad({
    device: { audioChunks: [] }, initialSpeechDetected: true, initialSpeechDurationMs: 20_000,
    getPartialTranscript: () => partial, onSpeechEnd: (reason, meta) => { end = [reason, meta.silenceThresholdMs]; },
  });
  vad.start();
  t.mock.timers.tick(2000);
  partial = '新路线绕过公园，北门。';
  t.mock.timers.tick(1000);
  t.mock.timers.tick(599);
  assert.equal(end, undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(end, ['inactivity', 3300]);
});

function speechFrame(rms) {
  const pcm = Buffer.alloc(1920);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 4 ? rms : -rms, i);
  return pcm;
}

test('continuation gates separate neural speech, energy-only audio and explicit deployment overrides', async () => {
  for (const [neural, rms, frames, expected, vad] of [
    [true, 85, 9, 'below_rms'],
    [true, 180, 3, 'speech_detected'],
    [true, 260, 3, 'speech_detected'],
    [false, 260, 6, 'below_rms'],
    [false, 320, 3, 'speech_detected'],
    [true, 260, 6, 'below_rms', { continuationRmsThreshold: 310 }],
    [true, 320, 3, 'pending_speech', { continuationMinSpeechFrames: 6 }],
    [true, 320, 6, 'speech_detected', { continuationMinSpeechFrames: 6 }],
  ]) {
    const device = { mode: 'auto', audioFormat: 'pcm', conn: { readyState: 'open' } };
    const lastDiagnostics = {};
    const uplink = createUplinkListenController({
      vad, lastDiagnostics,
      audioFrontend: {
        createVadSession: () => neural ? { acceptPcm16: () => ({ isSpeech: true }) } : null,
        preprocessChunkPcm16: (pcm) => pcm,
      },
    });
    let carried = [];
    uplink.startContinuationWatch(device, { onContinued: (chunks) => { carried = chunks; } });
    for (let i = 0; i < frames; i++) uplink.pushUplinkAudio(device, speechFrame(rms));
    await new Promise(setImmediate);
    assert.equal(lastDiagnostics.lastContinuationReason, expected);
    assert.equal(lastDiagnostics.lastContinuationRms, rms);
    assert.equal(carried.length, expected === 'speech_detected' ? frames : 0);
    uplink.stopContinuationWatch(device);
  }
});

test('pre-TTS rescue during a 30s streaming final recognizes only the onset and joins the partial exactly once', async () => {
  const telemetry = { continuations: 0 };
  const pushed = [];
  const lastDiagnostics = {};
  const pending = Promise.withResolvers();
  const device = {
    id: 'long-turn', mode: 'auto', listening: true, conn: { readyState: 'open' },
    audioFormat: 'pcm', audioFrameDurationMs: 60, audioChunks: Array(500).fill(speechFrame(500)),
    lastPartialTranscript: '前半段。我们要比较不同颜色的。',
    asrSession: { backend: 'volcengine', finish: () => pending.promise, abort: () => pending.resolve({ ok: false, reason: 'aborted' }) },
  };
  let partial;
  const uplink = createUplinkListenController({
    captureCameraOnListen: false, lastDiagnostics,
    stage: { updateSubtitle() {} }, sessionRouter: { getActiveSession: () => null },
    streamingAsr: {
      isAvailable: () => true,
      startSession: (_, { onPartial }) => {
        partial = onPartial;
        return { pushChunk: (c) => pushed.push(c) };
      },
    },
    audioFrontend: {
      createVadSession: () => ({ acceptPcm16: () => ({ isSpeech: true }) }),
      preprocessChunkPcm16: (pcm) => pcm,
    },
  });
  const handler = createGatewayAsrTurnHandler({
    ...uplink, telemetry, lastDiagnostics, logger: { info() {} },
    getDevicePipelineMode: () => 'agent', getAsrProvider: () => 'volcengine',
    hardwareCtrl: { setFeedbackState() {} }, werewolf: { isActive: () => false }, stopVoiceTurn() {},
  });
  const finishing = handler(device, { vadReason: 'silence' });
  for (let i = 0; i < 3; i++) uplink.pushUplinkAudio(device, speechFrame(200));
  await new Promise(setImmediate);
  assert.equal(telemetry.continuations, 1);
  await finishing;
  assert.equal(lastDiagnostics.lastContinuationReason, 'merged_text');
  assert.equal(device.listening, true);
  assert.equal(pushed.length, 3);
  assert.deepEqual(pushed, device.audioChunks);
  partial('花朵');
  partial('花朵和树叶。');
  assert.equal(device.lastPartialTranscript, '前半段。我们要比较不同颜色的花朵和树叶。');
  uplink.stopDeviceVad(device);
});

test('isPotentialControlPrefix and parseAgentReplyDirective handle [SILENT], [PASSIVE], and normal replies', () => {
  assert.equal(isPotentialControlPrefix(''), true);
  assert.equal(isPotentialControlPrefix('['), true);
  assert.equal(isPotentialControlPrefix('[SIL'), true);
  assert.equal(isPotentialControlPrefix('[SILENT]'), true);
  assert.equal(isPotentialControlPrefix('[PAS'), true);
  assert.equal(isPotentialControlPrefix('[PASSIVE] 好'), true);
  assert.equal(isPotentialControlPrefix('好的，没问题'), false);
  assert.equal(isPotentialControlPrefix('[测试] 这是一条普通回复'), false);

  assert.deepEqual(parseAgentReplyDirective('[SILENT]'), {
    silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: '',
  });
  assert.deepEqual(parseAgentReplyDirective('[SILENT] 原因：旁人闲聊未呼唤我'), {
    silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: '旁人闲聊未呼唤我',
  });
  assert.deepEqual(parseAgentReplyDirective('[SILENT]（旁人点菜）'), {
    silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: '旁人点菜',
  });
  assert.deepEqual(parseAgentReplyDirective('[SILENT] - background chatter'), {
    silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: 'background chatter',
  });
  assert.deepEqual(parseAgentReplyDirective('  [no_reply]。 '), {
    silent: true, enterPassive: false, spokenText: '', directive: 'silent', silentReason: '',
  });
  assert.deepEqual(parseAgentReplyDirective('[PASSIVE] [SILENT]（旁听）'), {
    silent: true, enterPassive: true, spokenText: '', directive: 'passive_silent', silentReason: '旁听',
  });
  assert.deepEqual(parseAgentReplyDirective('[PASSIVE]'), {
    silent: true, enterPassive: true, spokenText: '', directive: 'passive_silent', silentReason: '',
  });
  assert.deepEqual(parseAgentReplyDirective('[PASSIVE] 好，我先不插嘴，叫我再聊。'), {
    silent: false, enterPassive: true, spokenText: '好，我先不插嘴，叫我再聊。', directive: 'passive_ack', silentReason: '',
  });
  assert.deepEqual(parseAgentReplyDirective('今天晴天，适合出门。'), {
    silent: false, enterPassive: false, spokenText: '今天晴天，适合出门。', directive: '', silentReason: '',
  });
});

test('only explicit quiet requests authorize passive directives, not mentions or commands', () => {
  for (const text of ['安静', '别插嘴', '不要插嘴', '别说话', '别出声', '别搭话', '旁听', '只听不说', '先吃饭', '先别聊',
    '别打扰', '先忙', '小智，先休息一下吧', 'stop talking', 'Be quiet!', 'quiet mode', "don't interrupt", 'listen only']) {
    assert.equal(isUserRequestingPassive(text), true, text);
  }
  for (const text of ['我这你学会了吗？', '音量调到100', '关灯', '播放安静的音乐', '不要安静', '退出旁听',
    '怎么开启旁听模式', '安静是什么意思？', 'please explain quiet mode', 'play Be Quiet by the band']) {
    assert.equal(isUserRequestingPassive(text), false, text);
  }
});

test('createListenModeController manages ambient, active window, passive skip, and wake-word resume', () => {
  let now = 1_000_000;
  const ctrl = createListenModeController({ activeWindowMs: 30_000, nowImpl: () => now });

  assert.equal(ctrl.getState('dev-1').mode, 'ambient');
  assert.equal(ctrl.shouldSkipAgentInPassive('dev-1', '一键买单叠加四张券'), false);

  ctrl.markReplied('dev-1');
  assert.equal(ctrl.getState('dev-1').mode, 'active');

  ctrl.exitActive('dev-1');
  assert.equal(ctrl.getState('dev-1').mode, 'ambient');

  ctrl.markReplied('dev-1');
  assert.equal(ctrl.getState('dev-1').mode, 'active');

  now += 35_000;
  assert.equal(ctrl.getState('dev-1').mode, 'ambient');

  ctrl.enterQuietLock('dev-1', 'quiet_lock');
  assert.equal(ctrl.getState('dev-1').mode, 'passive');
  assert.equal(ctrl.getState('dev-1').quietUntilWake, true);
  assert.equal(ctrl.shouldSkipAgentInPassive('dev-1', '这顿米线味道不错'), true);
  assert.equal(ctrl.getState('dev-1').mode, 'passive');

  assert.equal(isExplicitWakeOrDirectCall('小智，帮我查下天气'), true);
  assert.equal(ctrl.shouldSkipAgentInPassive('dev-1', '小智，帮我查下天气'), false);
  assert.equal(ctrl.getState('dev-1').mode, 'active');
  assert.equal(ctrl.getState('dev-1').quietUntilWake, false);
});

test('listen-mode history counts actual transitions including standby edges, expires once, and stays bounded', () => {
  let now = 1000;
  const ctrl = createListenModeController({ nowImpl: () => now, activeWindowMs: 100 });
  ctrl.enterActive('a');
  ctrl.markReplied('a');
  now += 100;
  assert.equal(ctrl.getSummary().ambientExpiries, 1);
  assert.equal(ctrl.getState('a').mode, 'ambient');
  ctrl.enterPassive('a');
  ctrl.enterStandby('a');
  const event = { at: now, deviceId: 'a', from: 'passive', to: 'passive', standby: true, reason: 'voice_standby' };
  now++;
  ctrl.enterStandby('a');
  assert.deepEqual(ctrl.getState('a'), {
    mode: 'passive', remainingActiveMs: 0, passiveReason: 'voice_standby', quietUntilWake: true, standby: true,
    updatedAt: now, lastTransition: event,
  });
  assert.equal(ctrl.shouldSkipAgentInPassive('a', '怎么退出待机模式'), true);
  assert.equal(ctrl.shouldSkipAgentInPassive('a', '退出待机吧！'), false);
  assert.equal(ctrl.getState('a').standby, false);
  const { recentTransitions, ...summary } = ctrl.getSummary();
  assert.deepEqual(summary, {
    transitionsTotal: 5, standbyEntries: 1, activeEntries: 2, ambientExpiries: 1,
    byMode: { active: 2, ambient: 1, passive: 2 }, devices: 1,
  });
  assert.deepEqual(recentTransitions.at(-2), event);
  assert.equal(recentTransitions.at(-1).reason, 'wake_word');
  for (let i = 0; i < 13; i++) {
    ctrl.enterStandby('b');
    ctrl.enterActive('b');
  }
  ctrl.clearDevice('b');
  const bounded = ctrl.getSummary();
  assert.equal(bounded.devices, 1);
  assert.equal(bounded.transitionsTotal, 31);
  assert.equal(bounded.recentTransitions.length, 20);
  assert.ok(bounded.recentTransitions.every(({ deviceId }) => deviceId === 'b'));
});

test('createTurnTraceStore persists local 0600 JSONL with unlimited retention by default and summarizes by decision', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-turn-trace-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'stackchan-turn-trace.jsonl');
  const store = createTurnTraceStore({ logFile });

  store.record({
    turnId: 't-1',
    sessionId: 's-1',
    deviceId: 'd-1',
    listenState: 'ambient',
    audio: { durationMs: 3200, vadMethod: 'silero-onnx', peakRms: 0.1 },
    speaker: { name: '主人', score: 0.72, minScore: 0.68, gatePolicy: 'tag' },
    asr: { transcript: '回头得跟王雨辰妈妈聊聊', reason: 'ok' },
    decision: 'silent',
    decisionReason: 'agent_silent_tag',
    agent: { dispatched: true, reply: '[SILENT]', spoken: '', toolCalls: 0 },
  });
  store.record({
    deviceId: 'd-1',
    listenState: 'passive',
    asr: { transcript: '我要个芒果汁' },
    decision: 'passive_skip',
    decisionReason: 'passive_listen_mode',
  });
  await store.flush();

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].decision, 'silent');
  assert.equal(lines[0].audio.peakRmsDb, rmsToDbfs(0.1));
  assert.equal(lines[0].asr.transcript, '回头得跟王雨辰妈妈聊聊');
  assert.equal(lines[1].decision, 'passive_skip');

  const summary = store.getSummary();
  assert.equal(summary.total, 2);
  assert.equal(summary.byDecision.silent, 1);
  assert.equal(summary.byDecision.passive_skip, 1);
});

test('buildVoiceTurnPrompt injects ambient silent protocol only when ambientSilent=true', () => {
  const legacy = buildVoiceTurnPrompt('你好');
  assert.doesNotMatch(legacy, /\[SILENT\]/);

  const ambient = buildVoiceTurnPrompt('一键买单吧', {
    ambientSilent: true,
    listenState: 'ambient',
    peakRmsDb: -22.5,
    speakerName: '主人',
  });
  assert.match(ambient, /\[SILENT\]/);
  assert.match(ambient, /\[PASSIVE\]/);
  assert.match(ambient, /开放环境旁听/);
  assert.match(ambient, /-22\.5 dBFS/);
  assert.match(ambient, /说话人：主人/);
});

test('Layer 1 listen_mode voice commands switch passive and active modes', async () => {
  const passiveCmd = parseLayer1VoiceCommand('先别插嘴');
  assert.equal(passiveCmd.matched, true);
  assert.equal(passiveCmd.command, 'listen_mode');
  assert.equal(passiveCmd.action, 'passive');

  const activeCmd = parseLayer1VoiceCommand('继续聊');
  assert.equal(activeCmd.matched, true);
  assert.equal(activeCmd.command, 'listen_mode');
  assert.equal(activeCmd.action, 'active');

  const listenMode = createListenModeController();
  const spoken = [];
  const speakStub = async (_dev, text) => { spoken.push(text); };

  assert.equal(await executeLayer1VoiceCommand(passiveCmd, { device: { id: 'd1' }, listenMode, speakToDevice: speakStub }), true);
  assert.equal(listenMode.getState('d1').mode, 'passive');
  assert.match(spoken[0], /旁听/);

  assert.equal(await executeLayer1VoiceCommand(activeCmd, { device: { id: 'd1' }, listenMode, speakToDevice: speakStub }), true);
  assert.equal(listenMode.getState('d1').mode, 'active');
  assert.match(spoken[1], /回来了/);
});

test('runStreamingTurnReply holds control prefix deltas and suppresses TTS/subtitle on [SILENT]', async () => {
  const subtitles = [];
  const fallbackSpoken = [];
  let deltaHandler = null;

  const hubClient = {
    subscribeTurnDeltas: async (_sid, _tid, { onDelta }) => {
      deltaHandler = onDelta;
      return { close() {} };
    },
    waitForTurnReply: async () => {
      deltaHandler?.({ delta: '[', textEpoch: 0 });
      deltaHandler?.({ delta: 'SIL', textEpoch: 0 });
      deltaHandler?.({ delta: 'ENT]', textEpoch: 0 });
      return { status: 'completed', content: '[SILENT]' };
    },
  };

  const silentOut = await runStreamingTurnReply({
    hubClient,
    sessionId: 's1',
    turnId: 't1',
    device: { id: 'd1', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } },
    signal: new AbortController().signal,
    stage: { updateSubtitle: (ev) => subtitles.push(ev) },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }) },
    speakToDevice: async (_d, text) => { fallbackSpoken.push(text); return { sentPackets: 1 }; },
    speechProvider: { textToSpeech: async () => { throw new Error('TTS must not be called for [SILENT]'); } },
    audioCodec: {},
    volume: 80,
    downlinkPacing: false,
    downlinkPrebufferFrames: 0,
    hardwareCtrl: {},
    lastDiagnostics: {},
    logger: { info() {}, warn() {}, error() {} },
  });

  assert.equal(silentOut.completed, true);
  assert.equal(silentOut.silent, true);
  assert.equal(silentOut.enterPassive, false);
  assert.equal(subtitles.length, 0);
  assert.equal(fallbackSpoken.length, 0);

  // Now verify [PASSIVE] ack strips tag and sets enterPassive=true
  hubClient.waitForTurnReply = async () => ({ status: 'completed', content: '[PASSIVE] 好，先不插嘴。' });
  const passiveOut = await runStreamingTurnReply({
    hubClient,
    sessionId: 's1',
    turnId: 't2',
    device: { id: 'd1', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } },
    signal: new AbortController().signal,
    stage: { updateSubtitle: (ev) => subtitles.push(ev) },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }) },
    speakToDevice: async (_d, text) => { fallbackSpoken.push(text); return { sentPackets: 1 }; },
    speechProvider: { textToSpeech: async () => Buffer.alloc(0) },
    audioCodec: {},
    volume: 80,
    downlinkPacing: false,
    downlinkPrebufferFrames: 0,
    hardwareCtrl: {},
    lastDiagnostics: {},
    logger: { info() {}, warn() {}, error() {} },
  });

  assert.equal(passiveOut.completed, true);
  assert.equal(passiveOut.silent, false);
  assert.equal(passiveOut.enterPassive, true);
  assert.equal(passiveOut.spokenText, '好，先不插嘴。');
  assert.equal(subtitles[0].text, '好，先不插嘴。');
  assert.equal(fallbackSpoken[0], '好，先不插嘴。');
});

test('loadConfigFromEnv enables default stackchan-turn-trace.jsonl, supports opt-out, and bundle registers turnTrace.mjs', () => {
  const defCfg = loadConfigFromEnv({});
  assert.match(defCfg.turnTraceFile, /stackchan-turn-trace\.jsonl$/);
  assert.equal(loadConfigFromEnv({ STACKCHAN_TURN_TRACE_FILE: 'off' }).turnTraceFile, '');
  assert.equal(GATEWAY_BUNDLE_FILES.includes('src/turnTrace.mjs'), true);
});

test('createGatewayAsrTurnHandler resumes auto listening and resets manual idle state after [SILENT]', async () => {
  const runCase = async (mode) => {
    const feedbackStates = [];
    let resumedAuto = 0;
    const turnTrace = createTurnTraceStore();
    const listenMode = createListenModeController();
    const handler = createGatewayAsrTurnHandler({
      captureCameraOnListen: false, maxKeyframesPerTurn: 0, voicePromptHint: true, deepModel: '',
      downlinkPacing: false, downlinkPrebufferFrames: 0,
      supportsStackChanFrames: () => true, stopDeviceVad: () => {}, abortDeviceAsr: () => {},
      createDeferredAsrSession: () => null, releaseDialogFocus: () => {},
      resumeAutoListening: () => { resumedAuto += 1; },
      startContinuationWatch: () => {}, stopContinuationWatch: () => {}, resetContinuationState: () => {},
      computePreSttMergePlan: () => ({ savedPrefix: '' }), resumeContinuationListening: () => {},
      schedulePostTurn: () => {},
      getDevicePipelineMode: () => 'chat', getSpeechProvider: () => 'volcengine', getAsrProvider: () => 'volcengine',
      getSpeechVoice: () => '', setSpeechProvider: () => {}, getSpeedPreset: () => 'fast', setSpeedPreset: () => {},
      getVolume: () => 80, setVolume: () => {},
      speechProvider: { textToSpeech: async () => { throw new Error('must not speak on [SILENT]'); } },
      audioCodec: {}, audioFrontend: {}, asrTelemetry: null, e2eTelemetry: null, recordGatewayE2eTurn: null,
      thinkingCue: null, networkAlert: null, speakerProfiles: null, speakerGaze: null, listenMode, turnTrace,
      hardwareCtrl: {
        setFeedbackState: (_d, st) => feedbackStates.push(st),
        stopPulse: () => {},
        getVolume: () => 80,
      },
      stage: { updateSubtitle: () => {} },
      sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }), getComputeBinding: () => ({ hostId: 'h1' }) },
      hubClient: {
        sendTurn: async () => ({ turnId: 't-silent' }),
        subscribeTurnDeltas: async () => ({ close() {} }),
        waitForTurnReply: async () => ({ status: 'completed', content: '[SILENT]' }),
      },
      werewolf: { isActive: () => false }, unbindWerewolf: () => {}, homework: null,
      clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
      audioFocus: { release: () => {} }, visionBuffer: { sampleFrames: () => [] },
      resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
      speakToDevice: async () => { throw new Error('must not fallback-speak on [SILENT]'); },
      recordFiltered: () => {}, lastDiagnostics: {},
      telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
      logger: { info() {}, warn() {}, error() {} },
    });
    const device = { id: 'dev-1', mode, listening: true, audioChunks: [], audioBytes: 0, conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
    const stopMsg = mode === 'auto'
      ? { vadReason: 'silence', text: '回头得跟王雨辰妈妈聊聊' }
      : { type: 'listen', state: 'stop', text: '回头得跟王雨辰妈妈聊聊' };
    await handler(device, stopMsg);
    return { feedbackStates, resumedAuto, recentTrace: turnTrace.getRecent(1)[0] };
  };

  const autoRes = await runCase('auto');
  assert.equal(autoRes.resumedAuto, 1);
  assert.equal(autoRes.recentTrace?.decision, 'silent');

  const manualRes = await runCase('manual');
  assert.equal(manualRes.resumedAuto, 0);
  assert.equal(manualRes.feedbackStates[manualRes.feedbackStates.length - 1], 'idle');
  assert.equal(manualRes.recentTrace?.decision, 'silent');
});

test('createGatewayAsrTurnHandler prepares voiceprint audio during streaming ASR and caps long utterances to 45s', async () => {
  const events = [];
  let denoisedBytes = 0;
  let highpassBytes = 0;
  let identifiedBytes = 0;
  let decodedOpusPackets = 0;
  let truncated;

  const handler = createGatewayAsrTurnHandler({
    captureCameraOnListen: false, maxKeyframesPerTurn: 0, voicePromptHint: true, deepModel: '',
    downlinkPacing: false, downlinkPrebufferFrames: 0,
    supportsStackChanFrames: () => true, stopDeviceVad: () => {}, abortDeviceAsr: () => {},
    createDeferredAsrSession: () => null, releaseDialogFocus: () => {},
    resumeAutoListening: () => {}, startContinuationWatch: () => {}, stopContinuationWatch: () => {},
    resetContinuationState: () => {}, computePreSttMergePlan: () => ({ savedPrefix: '' }),
    resumeContinuationListening: () => {}, schedulePostTurn: () => {},
    getDevicePipelineMode: () => 'chat', getSpeechProvider: () => 'volcengine', getAsrProvider: () => 'volcengine',
    getSpeechVoice: () => '', setSpeechProvider: () => {}, getSpeedPreset: () => 'fast', setSpeedPreset: () => {},
    getVolume: () => 80, setVolume: () => {},
    speechProvider: { textToSpeech: async () => Buffer.alloc(0) },
    audioCodec: {
      decodeOpusToPcm16: async (packets) => {
        events.push('decode_start');
        decodedOpusPackets = packets.length;
        await new Promise((r) => setTimeout(r, 30));
        events.push('decode_end');
        return Buffer.alloc(packets.length * 1920);
      },
    },
    audioFrontend: {
      preprocessChunkPcm16: (pcm) => {
        events.push('highpass');
        highpassBytes = pcm.length;
        return pcm;
      },
      processUtterancePcm16: (pcm) => {
        events.push('denoise');
        denoisedBytes = pcm.length;
        return { pcm, latencyMs: 12 };
      },
    },
    asrTelemetry: null, e2eTelemetry: null, recordGatewayE2eTurn: null,
    thinkingCue: null, networkAlert: null,
    speakerProfiles: {
      getInfo: () => ({ gatePolicy: 'tag', profileCount: 1, minScore: 0.68 }),
      getGatePolicy: () => 'tag',
      identify: async (wav, options) => {
        events.push('identify');
        truncated = options.truncated;
        identifiedBytes = wav.length;
        return { matched: true, shouldDrop: false, speakerName: '主人', score: 0.81, minScore: 0.68, gatePolicy: 'tag' };
      },
    },
    speakerGaze: null, listenMode: createListenModeController(), turnTrace: createTurnTraceStore(),
    hardwareCtrl: { setFeedbackState: () => {}, stopPulse: () => {}, getVolume: () => 80 },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }), getComputeBinding: () => ({ hostId: 'h1' }) },
    hubClient: {
      sendTurn: async () => ({ turnId: 't-vp' }),
      subscribeTurnDeltas: async () => ({ close() {} }),
      waitForTurnReply: async () => ({ status: 'completed', content: '[SILENT]' }),
    },
    werewolf: { isActive: () => false }, unbindWerewolf: () => {}, homework: null,
    clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
    audioFocus: { release: () => {} }, visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    speakToDevice: async () => ({ sentPackets: 0 }),
    recordFiltered: () => {}, lastDiagnostics: {},
    telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
    logger: { info() {}, warn() {}, error() {} },
  });

  const rawChunks = Array.from({ length: 751 }, () => Buffer.from([0x01, 0x02, 0x03]));
  const device = {
    id: 'dev-vp', mode: 'auto', listening: true, audioFormat: 'opus', audioSampleRate: 16000, audioChannels: 1, audioFrameDurationMs: 60,
    audioChunks: rawChunks, audioBytes: rawChunks.length * 3,
    asrSession: {
      backend: 'volcengine',
      finish: async () => {
        events.push('asr_finish_start');
        await new Promise((r) => setTimeout(r, 20));
        events.push('asr_finish_end');
        return { ok: true, text: '你好小智', provider: 'volcengine-ws', metrics: { audioBytes: 480000 } };
      },
      abort: () => {},
    },
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  };

  await handler(device, { vadReason: 'silence' });
  assert.equal(decodedOpusPackets, 750);
  assert.equal(denoisedBytes, 0, 'long >12s streaming turn must use high-pass rather than slow offline neural denoise');
  assert.equal(highpassBytes, 750 * 1920);
  assert.equal(identifiedBytes, 750 * 1920 + 44);
  assert.equal(truncated, true);
  assert.ok(events.indexOf('asr_finish_start') < events.indexOf('decode_end'), 'asrSession.finish must start before local decode/highpass completes');
});

test('silent & passive visual cues show distinct LED states, zero-audio screen bubble, and stage subtitle', async () => {
  const sent = [];
  const dev = {
    id: 'dev-cue',
    mode: 'auto',
    mcpSupported: true,
    conn: { readyState: 'open', sendJson: (msg) => sent.push(msg), sendBinary() {} },
  };
  const hw = createHardwareController({ devices: new Map([['dev-cue', dev]]) });

  assert.equal(hw.setFeedbackState(dev, 'silent'), true);
  assert.equal(hw.showScreenBubble(dev, '旁听中 · 未插嘴'), true);
  const ledCall = sent.find((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_led_color');
  assert.deepEqual(ledCall?.payload?.params?.arguments, { red: 28, green: 52, blue: 92 });
  const bubbleMsg = sent.find((m) => m.type === 'tts' && m.state === 'sentence_start');
  assert.equal(bubbleMsg?.text, '旁听中 · 未插嘴');
  assert.equal(sent.some((m) => m.type === 'tts' && (m.state === 'start' || m.state === 'stop')), false);

  sent.length = 0;
  assert.equal(hw.setFeedbackState(dev, 'passive'), true);
  const passiveLed = sent.find((m) => m.type === 'mcp' && m.payload?.params?.name === 'self.robot.set_led_color');
  assert.deepEqual(passiveLed?.payload?.params?.arguments, { red: 56, green: 28, blue: 92 });

  // Verify quiet_lock command emits passive LED state, screen bubble, and stage subtitle with zero TTS
  const resumedOpts = [];
  const bubbles = [];
  const subtitles = [];
  const listenMode = createListenModeController();
  const quietCmd = parseLayer1VoiceCommand('闭嘴');
  assert.equal(quietCmd.action, 'quiet_lock');
  await executeLayer1VoiceCommand(quietCmd, {
    device: dev,
    listenMode,
    hardwareCtrl: {
      stopPulse() {},
      showScreenBubble: (_d, text) => bubbles.push(text),
      setFeedbackState() {},
    },
    resumeAutoListening: (_d, opts) => resumedOpts.push(opts),
    stage: { updateSubtitle: (ev) => subtitles.push(ev) },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }) },
    speakToDevice: async () => { throw new Error('quiet_lock must never speak TTS'); },
  });
  assert.deepEqual(resumedOpts, [{ feedbackState: 'passive' }]);
  assert.match(bubbles[0], /已静音旁听/);
  assert.match(subtitles[0]?.text || '', /已静音旁听/);

  // Verify formatSilentStatusSummary formats transparent bubbles and context tags for LLM & local gate drops
  const llmSummary = formatSilentStatusSummary({
    kind: 'agent_silent',
    reason: 'agent_silent_tag',
    silentReason: '旁人闲聊未呼唤我',
    listenState: 'ambient',
    speakerName: '',
    speakerScore: 0.14,
  });
  assert.equal(llmSummary.bubble, '未插嘴 · 旁人闲聊未呼唤我');
  assert.match(llmSummary.detail, /开放旁听/);
  assert.match(llmSummary.detail, /陌生人\(0\.14\)/);
  assert.match(llmSummary.detail, /LLM静默/);

  const gateSummary = formatSilentStatusSummary({
    kind: 'ambient_drop',
    reason: 'restaurant_commerce',
    listenState: 'ambient',
    speakerName: '主人',
  });
  assert.equal(gateSummary.bubble, '本地跳过 · 点菜/买单');
  assert.match(gateSummary.detail, /声纹:主人/);
  assert.match(gateSummary.detail, /本地门控/);
  assert.equal(formatSilentStatusSummary({ kind: 'ambient_drop', reason: 'family_third_person', listenState: 'ambient' }).bubble, '本地跳过 · 家人/旁人闲聊');
  assert.equal(formatSilentStatusSummary({ kind: 'ambient_drop', reason: 'filler_interjection', listenState: 'ambient' }).bubble, '本地跳过 · 短语气词');
});

test('createListenModeController fires onActiveExpire timer when active window elapses and cancels on clear/passive', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const expired = [];
  const ctrl = createListenModeController({
    activeWindowMs: 60,
    onActiveExpire: (devId) => expired.push(devId),
  });
  ctrl.enterActive('dev-exp');
  assert.equal(ctrl.getState('dev-exp').mode, 'active');

  t.mock.timers.tick(59);
  assert.deepEqual(expired, []);
  assert.equal(ctrl.getState('dev-exp').mode, 'active');

  t.mock.timers.tick(1);
  assert.deepEqual(expired, ['dev-exp']);
  assert.equal(ctrl.getState('dev-exp').mode, 'ambient');

  // Entering passive before expiry cancels pending timer
  ctrl.enterActive('dev-cancel');
  ctrl.enterPassive('dev-cancel', 'quiet_lock');
  ctrl.enterActive('dev-standby-cancel');
  ctrl.enterStandby('dev-standby-cancel');
  t.mock.timers.tick(120);
  assert.deepEqual(expired, ['dev-exp']);
  assert.equal(ctrl.getState('dev-standby-cancel').standby, true);

  // Clearing device before expiry cancels pending timer
  ctrl.enterActive('dev-clear');
  ctrl.clearDevice('dev-clear');
  t.mock.timers.tick(120);
  assert.deepEqual(expired, ['dev-exp']);
});

test('Werewolf exit/interrupt Layer-1 commands preempt isHumanTurn and auto-unbind on repeated 401/403/404', async () => {
  // 1. Natural & wake-word prefixed exit commands match Layer-1 stop
  assert.equal(parseLayer1VoiceCommand('小智，退出狼人杀', { werewolfActive: true }).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('不玩狼人杀', { werewolfActive: true }).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('不玩了', { werewolfActive: true }).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('别玩了', { werewolfActive: true }).action, 'stop');
  assert.equal(parseLayer1VoiceCommand('不玩了', { werewolfActive: false }).matched, false);

  // 2. gatewayAsrTurnHandler lets Layer-1 exit preempt werewolf.handleVoiceInput even when isHumanTurn=true
  let unbound = 0;
  let wwHandleCalls = 0;
  let gameCompanionActive = true;
  const handler = createGatewayAsrTurnHandler({
    captureCameraOnListen: false, maxKeyframesPerTurn: 0, voicePromptHint: true, deepModel: '',
    downlinkPacing: false, downlinkPrebufferFrames: 0,
    supportsStackChanFrames: () => true, stopDeviceVad: () => {}, abortDeviceAsr: () => {},
    createDeferredAsrSession: () => null, releaseDialogFocus: () => {},
    resumeAutoListening: () => {}, startContinuationWatch: () => {}, stopContinuationWatch: () => {},
    resetContinuationState: () => {}, computePreSttMergePlan: () => ({ savedPrefix: '' }),
    resumeContinuationListening: () => {}, schedulePostTurn: () => {},
    getDevicePipelineMode: () => 'chat', getSpeechProvider: () => 'volcengine', getAsrProvider: () => 'volcengine',
    getSpeechVoice: () => '', setSpeechProvider: () => {}, getSpeedPreset: () => 'fast', setSpeedPreset: () => {},
    getVolume: () => 80, setVolume: () => {},
    speechProvider: { textToSpeech: async () => Buffer.alloc(0) },
    audioCodec: {}, audioFrontend: {}, asrTelemetry: null, e2eTelemetry: null, recordGatewayE2eTurn: null,
    thinkingCue: null, networkAlert: null, speakerProfiles: null, speakerGaze: null,
    listenMode: createListenModeController(), turnTrace: createTurnTraceStore(),
    hardwareCtrl: { setFeedbackState: () => {}, stopPulse: () => {}, getVolume: () => 80 },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }), getComputeBinding: () => ({ hostId: 'h1' }) },
    hubClient: {},
    werewolf: {
      isActive: () => true,
      getState: () => ({ active: true, isHumanTurn: true }),
      handleVoiceInput: async () => { wwHandleCalls += 1; return { ok: true }; },
    },
    unbindWerewolf: () => { unbound += 1; },
    gameCompanion: { isActive: () => gameCompanionActive, stop: () => { gameCompanionActive = false; return true; } },
    homework: null, clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
    audioFocus: { release: () => {} }, visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    speakToDevice: async () => ({ sentPackets: 1 }),
    recordFiltered: () => {}, lastDiagnostics: {},
    telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
    logger: { info() {}, warn() {}, error() {} },
  });
  const dev = { id: 'dev-ww', mode: 'auto', listening: true, audioChunks: [], audioBytes: 0, conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  await handler(dev, { vadReason: 'silence', text: '不玩了' });
  assert.equal(unbound, 1, 'Layer-1 werewolf stop must unbind even during isHumanTurn');
  assert.equal(gameCompanionActive, true, 'the short exit belongs to Werewolf when both games are active');
  await handler(dev, { vadReason: 'silence', text: '退出陪玩' });
  assert.equal(gameCompanionActive, false, 'a specific privacy stop still reaches the companion during Werewolf');
  assert.equal(wwHandleCalls, 0, 'werewolf.handleVoiceInput must not swallow Layer-1 exit command');

  // 3. werewolfBridge auto-unbinds after 3 consecutive 401/403/404 fatal API errors and invokes onAutoUnbind
  const { createWerewolfController } = await import('../src/werewolfBridge.mjs');
  let getCalls = 0;
  const autoUnbindReasons = [];
  const ctrl = createWerewolfController({
    werewolfClient: {
      getGame: async () => {
        getCalls += 1;
        if (getCalls === 1) return { id: 'gm_test_1', phase: 'day_discussion', round: 1, isHumanTurn: false, players: [], messages: [] };
        throw new Error('Werewolf API GET /api/games/gm_test_1 failed (401): Unauthorized');
      },
      stepGame: async () => ({ stepped: false }),
    },
    speak: async () => {},
    onAutoUnbind: (reason) => autoUnbindReasons.push(reason),
    pollIntervalMs: 60_000,
    logger: { info() {}, warn() {}, error() {} },
  });
  await ctrl.bindGame('gm_test_1', { autoStep: false, seedExisting: true });
  assert.equal(ctrl.isActive(), true);
  await ctrl.tick();
  await ctrl.tick();
  assert.equal(ctrl.isActive(), true);
  await ctrl.tick();
  assert.equal(ctrl.isActive(), false, 'must auto-unbind after 3 consecutive 401 errors');
  assert.deepEqual(autoUnbindReasons, ['fatal_api_error']);
});
