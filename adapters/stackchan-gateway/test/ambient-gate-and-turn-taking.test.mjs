import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAmbientUtterance, createAmbientGate } from '../src/ambientGate.mjs';
import { createListenModeController, createTurnTraceStore, parseAgentReplyDirective } from '../src/turnTrace.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { runStreamingTurnReply } from '../src/streamingSpeaker.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function buildTurnHarness({
  mode = 'auto',
  listenMode = createListenModeController(),
  ambientGate = createAmbientGate(),
  turnTrace = createTurnTraceStore(),
  hubReply = { status: 'completed', content: '好的。' },
  onSendTurn = null,
  onSpeak = null,
  onPauseContent = null,
  onStopPulse = null,
} = {}) {
  const feedbackStates = [];
  const filtered = [];
  let resumedAuto = 0;
  let llmCalls = 0;
  let ttsCalls = 0;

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
    speechProvider: { textToSpeech: async () => { ttsCalls += 1; return Buffer.alloc(0); } },
    audioCodec: {}, audioFrontend: {}, asrTelemetry: null, e2eTelemetry: null, recordGatewayE2eTurn: null,
    thinkingCue: null, networkAlert: null, speakerProfiles: null, speakerGaze: null,
    listenMode, ambientGate, turnTrace,
    hardwareCtrl: {
      setFeedbackState: (_d, st) => feedbackStates.push(st),
      stopPulse: () => { onStopPulse?.(); },
      getVolume: () => 80,
    },
    stage: { updateSubtitle: () => {} },
    sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }), getComputeBinding: () => ({ hostId: 'h1' }) },
    hubClient: {
      sendTurn: async (sid, opts) => {
        llmCalls += 1;
        onSendTurn?.(sid, opts);
        return { turnId: `t-${llmCalls}` };
      },
      subscribeTurnDeltas: async () => ({ close() {} }),
      waitForTurnReply: async () => (typeof hubReply === 'function' ? hubReply() : hubReply),
    },
    werewolf: { isActive: () => false }, unbindWerewolf: () => {}, homework: null,
    clearWerewolfUi: () => {}, clearStaleWerewolfUi: () => {},
    audioFocus: {
      release: () => {},
      pauseContent: () => { onPauseContent?.(); return { ok: false, reason: 'no_content' }; },
    },
    visionBuffer: { sampleFrames: () => [] },
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    speakToDevice: async (_d, text) => { ttsCalls += 1; onSpeak?.(text); return { sentPackets: 1 }; },
    stopVoiceTurn: async () => {},
    recordFiltered: (ev) => filtered.push(ev),
    lastDiagnostics: {},
    telemetry: { turns: 0, sttErrors: 0, ttsErrors: 0, overlaps: 0, disconnects: 0, noiseFiltered: 0, continuations: 0, lastTurn: null },
    logger: { info() {}, warn() {}, error() {} },
  });

  const device = { id: 'dev-1', mode, listening: true, audioChunks: [], audioBytes: 0, conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const sendUtterance = async (text) => {
    device.listening = true;
    const stopMsg = mode === 'auto'
      ? { vadReason: 'silence', text }
      : { type: 'listen', state: 'stop', text };
    await handler(device, stopMsg);
  };

  return {
    device, listenMode, ambientGate, turnTrace, sendUtterance,
    getStats: () => ({ feedbackStates, filtered, resumedAuto, llmCalls, ttsCalls }),
  };
}

test('GATEWAY_BUNDLE_FILES registers src/ambientGate.mjs', () => {
  assert.equal(GATEWAY_BUNDLE_FILES.includes('src/ambientGate.mjs'), true);
});

test('verbal shut-up commands enter hard silent lock (quietUntilWake) with ZERO TTS and ZERO LLM, and unlock on wake word or resume command', async () => {
  for (const phrase of ['闭嘴', '别说话了', '先别说话', '不要说话', '安静点']) {
    const parsed = parseLayer1VoiceCommand(phrase);
    assert.equal(parsed.matched, true, `expected match for "${phrase}"`);
    assert.equal(parsed.command, 'listen_mode');
    assert.equal(parsed.action, 'quiet_lock');
  }

  let paused = 0;
  let pulsesStopped = 0;
  const spoken = [];
  const harness = buildTurnHarness({
    mode: 'auto',
    onPauseContent: () => { paused += 1; },
    onStopPulse: () => { pulsesStopped += 1; },
    onSpeak: (t) => spoken.push(t),
  });

  // 1. User says "闭嘴" -> zero TTS, zero LLM, passive with quietUntilWake=true, resumes silent listening
  await harness.sendUtterance('闭嘴');
  assert.equal(harness.listenMode.getState('dev-1').mode, 'passive');
  assert.equal(harness.listenMode.getState('dev-1').quietUntilWake, true);
  assert.equal(harness.getStats().llmCalls, 0);
  assert.equal(harness.getStats().ttsCalls, 0);
  assert.equal(spoken.length, 0);
  assert.equal(paused, 1);
  assert.ok(pulsesStopped >= 1);
  assert.equal(harness.getStats().resumedAuto, 1);
  assert.equal(harness.ambientGate.getSummary().quietLockTriggered, 1);

  // 2. Subsequent non-wake chatter is skipped silently with zero LLM & zero TTS
  await harness.sendUtterance('今天晚饭吃什么好呢');
  assert.equal(harness.listenMode.getState('dev-1').mode, 'passive');
  assert.equal(harness.getStats().llmCalls, 0);
  assert.equal(harness.getStats().ttsCalls, 0);
  assert.equal(harness.ambientGate.getAmbientContext('dev-1').length, 1);

  // 3. Explicit wake word unlocks quietUntilWake and dispatches to LLM
  await harness.sendUtterance('小智，今天天气怎么样');
  assert.equal(harness.listenMode.getState('dev-1').mode, 'active');
  assert.equal(harness.listenMode.getState('dev-1').quietUntilWake, false);
  assert.equal(harness.getStats().llmCalls, 1);

  // 4. Lock again with "先别说话", then unlock via explicit resume command "继续聊"
  await harness.sendUtterance('先别说话');
  assert.equal(harness.listenMode.getState('dev-1').mode, 'passive');
  assert.equal(harness.listenMode.getState('dev-1').quietUntilWake, true);
  assert.equal(harness.getStats().llmCalls, 1);

  const resumeCmd = parseLayer1VoiceCommand('继续聊');
  assert.equal(resumeCmd.action, 'active');
  const resumedSpoken = [];
  await executeLayer1VoiceCommand(resumeCmd, {
    device: harness.device,
    listenMode: harness.listenMode,
    speakToDevice: async (_d, text) => { resumedSpoken.push(text); },
  });
  assert.equal(harness.listenMode.getState('dev-1').mode, 'active');
  assert.equal(harness.listenMode.getState('dev-1').quietUntilWake, false);
  assert.match(resumedSpoken[0], /回来了/);
});

test('ambientGate fast-drops high-confidence open-environment chatter in <5ms and preserves direct assistant questions', () => {
  const dropSamples = [
    ['服务员，来一份微辣的米线不要香菜', 'restaurant_commerce'],
    ['一键买单叠加四张团购券', 'restaurant_commerce'],
    ['喂，听得到吗？我还在开车先挂了', 'phone_call'],
    ['喂喂喂？', 'phone_call'],
    ['老公，你把纸巾递给我一下', 'family_third_person'],
    ['媳妇，这个菜咸不咸', 'family_third_person'],
    ['回头跟王雨辰妈妈聊聊', 'family_third_person'],
    ['嗯', 'filler_interjection'],
    ['哦', 'filler_interjection'],
    ['好吧', 'filler_interjection'],
    ['哈哈哈', 'filler_interjection'],
  ];

  const gate = createAmbientGate();
  // Warm up V8/RegExp compilation once before checking per-call <5ms latency budget under parallel CI load
  classifyAmbientUtterance('服务员买单');
  let totalLatencyMs = 0;
  for (const [text, expectedCategory] of dropSamples) {
    const res = gate.evaluate({ deviceId: 'dev-1', transcript: text, listenState: 'ambient' });
    assert.equal(res.action, 'DROP', `expected DROP for "${text}"`);
    assert.equal(res.category, expectedCategory, `expected category ${expectedCategory} for "${text}"`);
    totalLatencyMs += res.latencyMs;
  }
  const avgLatencyMs = totalLatencyMs / dropSamples.length;
  assert.ok(avgLatencyMs < 5, `expected average <5ms latency, got ${avgLatencyMs.toFixed(3)}ms`);

  // Safety: never drop explicit wake word, active window, or direct assistant queries
  assert.equal(gate.evaluate({ deviceId: 'dev-1', transcript: '小智，服务员买单怎么用英文说', listenState: 'ambient' }).action, 'PASS');
  assert.equal(gate.evaluate({ deviceId: 'dev-1', transcript: '好吧', listenState: 'active' }).action, 'PASS');
  assert.equal(gate.evaluate({ deviceId: 'dev-1', transcript: '帮我查一下明天天气怎么样', listenState: 'ambient' }).action, 'PASS');
  assert.equal(gate.evaluate({ deviceId: 'dev-1', transcript: '量子力学的基本原理是什么', listenState: 'ambient' }).action, 'PASS');
  assert.equal(classifyAmbientUtterance('帮我查一下团购券怎么核销').action, 'PASS');
});

test('ambientGate DEFERs short incomplete fragments, merges within window, expires stale fragments, and bounds rolling buffer to 12', async () => {
  let now = 10_000;
  const gate = createAmbientGate({ maxBufferPerDevice: 12, deferWindowMs: 3_500, nowImpl: () => now });

  // Incomplete fragment -> DEFER
  const d1 = gate.evaluate({ deviceId: 'dev-1', transcript: '那个', listenState: 'ambient' });
  assert.equal(d1.action, 'DEFER');
  assert.equal(d1.category, 'incomplete_fragment');

  // Next utterance within 3.5s merges with deferred fragment
  now += 1_200;
  const merged = gate.evaluate({ deviceId: 'dev-1', transcript: '北京明天会下雨吗', listenState: 'ambient' });
  assert.equal(merged.action, 'PASS');
  assert.equal(merged.reason, 'deferred_merged');
  assert.equal(merged.mergedPrefix, '那个');
  assert.match(merged.effectiveTranscript, /那个.*北京明天会下雨吗/);

  // Stale deferred fragment expires after deferWindowMs and is archived in rolling buffer
  now += 1_000;
  assert.equal(gate.evaluate({ deviceId: 'dev-1', transcript: '我想', listenState: 'ambient' }).action, 'DEFER');
  now += 5_000;
  const afterExpire = gate.evaluate({ deviceId: 'dev-1', transcript: '现在几点了', listenState: 'ambient' });
  assert.equal(afterExpire.action, 'PASS');
  assert.equal(afterExpire.mergedPrefix, '');
  assert.equal(afterExpire.effectiveTranscript, '现在几点了');
  assert.equal(gate.getSummary().deferredExpired, 1);

  // Rolling buffer is strictly bounded to 12 per device
  for (let i = 1; i <= 15; i += 1) {
    gate.evaluate({ deviceId: 'dev-1', transcript: `服务员加菜第${i}次`, listenState: 'ambient' });
  }
  const buf = gate.getAmbientContext('dev-1');
  assert.equal(buf.length, 12);
  assert.match(buf[0].transcript, /第4次/);
  assert.match(buf[11].transcript, /第15次/);

  const summary = gate.getSummary();
  assert.equal(summary.dropped, 15);
  assert.equal(summary.deferred, 2);
  assert.equal(summary.deferredMerged, 1);
  assert.equal(summary.byCategory.restaurant_commerce, 15);
});

test('gatewayAsrTurnHandler integrates ambientGate DROP/DEFER with zero LLM calls and merges deferred fragment into LLM prompt', async () => {
  let now = 20_000;
  const sentPrompts = [];
  const ambientGate = createAmbientGate({ nowImpl: () => now });
  const harness = buildTurnHarness({
    mode: 'auto',
    ambientGate,
    onSendTurn: (_sid, opts) => sentPrompts.push(opts.prompt),
  });

  // Restaurant chatter fast-dropped -> 0 LLM calls
  await harness.sendUtterance('服务员，一键买单叠加四张团购券');
  assert.equal(harness.getStats().llmCalls, 0);
  assert.equal(harness.getStats().resumedAuto, 1);

  // Incomplete fragment deferred -> 0 LLM calls
  await harness.sendUtterance('那个');
  assert.equal(harness.getStats().llmCalls, 0);
  assert.equal(harness.getStats().resumedAuto, 2);

  // Follow-up within window merges and fires 1 LLM call
  now += 1_000;
  await harness.sendUtterance('今天北京天气怎么样');
  assert.equal(harness.getStats().llmCalls, 1);
  assert.match(sentPrompts[0], /那个.*今天北京天气怎么样/);
});

test('active-window side-chatter immediately closes out active mode back to ambient on [SILENT]', async () => {
  const listenMode = createListenModeController({ activeWindowMs: 60_000 });
  const ambientGate = createAmbientGate();
  listenMode.enterActive('dev-1');
  assert.equal(listenMode.getState('dev-1').mode, 'active');

  const harness = buildTurnHarness({
    mode: 'auto',
    listenMode,
    ambientGate,
    hubReply: { status: 'completed', content: '[SILENT]（旁人点菜）' },
  });

  await harness.sendUtterance('你们先吃不用等我');
  assert.equal(harness.getStats().llmCalls, 1);
  assert.equal(harness.getStats().ttsCalls, 0);
  assert.equal(listenMode.getState('dev-1').mode, 'ambient');
  assert.equal(ambientGate.getSummary().agentSilentAfterPass, 1);
  assert.equal(ambientGate.getAmbientContext('dev-1').length, 1);
});

test('tolerant [SILENT] directive with parenthetical or dash commentary never leaks to TTS or subtitles', async () => {
  for (const raw of [
    '[SILENT]（旁人点菜）',
    '[SILENT] (not addressed to robot)',
    '[SILENT] - background chatter',
    '[NO_REPLY]：旁人聊天',
    '[IGNORE] — side conversation',
  ]) {
    const parsed = parseAgentReplyDirective(raw);
    assert.equal(parsed.silent, true, `expected silent=true for "${raw}"`);
    assert.equal(parsed.spokenText, '');

    const subtitles = [];
    const fallbackSpoken = [];
    let deltaHandler = null;
    const out = await runStreamingTurnReply({
      hubClient: {
        subscribeTurnDeltas: async (_sid, _tid, { onDelta }) => {
          deltaHandler = onDelta;
          return { close() {} };
        },
        waitForTurnReply: async () => {
          deltaHandler?.({ delta: raw.slice(0, 8), textEpoch: 0 });
          deltaHandler?.({ delta: raw.slice(8), textEpoch: 0 });
          return { status: 'completed', content: raw };
        },
      },
      sessionId: 's1',
      turnId: 't-tolerant',
      device: { id: 'd1', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } },
      signal: new AbortController().signal,
      stage: { updateSubtitle: (ev) => subtitles.push(ev) },
      sessionRouter: { getActiveSession: () => ({ sessionId: 's1' }) },
      speakToDevice: async (_d, text) => { fallbackSpoken.push(text); return { sentPackets: 1 }; },
      speechProvider: { textToSpeech: async () => { throw new Error('TTS must never be called for tolerant [SILENT]'); } },
      audioCodec: {},
      volume: 80,
      downlinkPacing: false,
      downlinkPrebufferFrames: 0,
      hardwareCtrl: {},
      lastDiagnostics: {},
      logger: { info() {}, warn() {}, error() {} },
    });

    assert.equal(out.completed, true);
    assert.equal(out.silent, true);
    assert.equal(subtitles.length, 0);
    assert.equal(fallbackSpoken.length, 0);
  }
});
