import assert from 'node:assert/strict';
import test from 'node:test';
import { createUplinkListenController } from '../src/continuationWatch.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createListenModeController, createTurnTraceStore } from '../src/turnTrace.mjs';
import { createThinkingCueController } from '../src/thinkingCue.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { BACKGROUND_HANDOFF_PHRASE, createBackgroundTurnWatcher } from '../src/backgroundTurnWatcher.mjs';
import { recordGatewayE2eTurn } from '../src/e2eTelemetry.mjs';
import { createPendingTurnRecovery } from '../src/pendingTurnRecovery.mjs';
import { waitForVoiceTurnReply } from '../src/streamingTurnWait.mjs';

test('one tool avoids the gateway heavy-tools branch at the 45s deadline', async () => {
  async function replay(names) {
    const { reply } = await waitForVoiceTurnReply({
      voiceBgHandoffMs: 45000, agentDispatchAt: Date.now() - 45001, speaker: { notifyTool() {} },
      hubClient: {
        async subscribeTurnDeltas(_, __, { onTool }) {
          names.forEach((name, i) => onTool({ name, phase: 'finish', totalCount: i + 1, activeCount: 0 }));
        },
        async waitForTurnReply() { return { status: 'completed' }; },
      },
    });
    return reply.status;
  }
  assert.equal(await replay(['list_devices', 'device_get_diagnostics', 'get_host_telemetry']), 'background_handoff');
  assert.equal(await replay(['get_quick_summary']), 'completed');
});

function fixture(t, { count = 0, delayedDispatch = false, voicePromptHint = true, voiceBgHandoffMs, interruptNotice = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100_000 });
  const device = {
    id: 'waiting', mode: 'auto', listening: true, audioFormat: 'pcm', audioFrameDurationMs: 60,
    audioChunks: [], continuationCount: count, conn: { readyState: 'open', sendJson() {} },
  };
  const stops = [], prompts = [], subtitles = [], bubbles = [], pushed = [];
  const stage = { updateSubtitle: ({ text }) => subtitles.push(text) };
  const sessionRouter = { getActiveSession: () => ({ sessionId: 's1' }) };
  const hardwareCtrl = {
    setFeedbackState() {}, stopPulse() {}, getVolume: () => 50,
    showScreenBubble: (_dev, text) => bubbles.push(text),
  };
  const dispatch = Promise.withResolvers();
  let tool;
  const hubClient = {
    sendTurn(_sid, { prompt }) {
      prompts.push(prompt);
      return delayedDispatch && prompts.length === 1 ? dispatch.promise : { turnId: `t${prompts.length}` };
    },
    subscribeTurnDeltas(_sid, _tid, { onTool }) { tool = onTool; return { close() {} }; },
    waitForTurnReply(_sid, tid, { signal }) {
      if (tid !== 't1') return { status: 'completed', content: '[SILENT]' };
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true }));
    },
  };
  const lastDiagnostics = {}, turnTrace = createTurnTraceStore(), listenMode = createListenModeController();
  const telemetry = { turns: 0 }, spoken = [], releases = [];
  const resumed = [];
  const recovery = interruptNotice && createPendingTurnRecovery({
    getSessionId: () => sessionRouter.getActiveSession().sessionId, onResume: () => resumed.push(true),
  });
  if (recovery) {
    t.after(recovery.close);
    recovery.savePending({ device, deviceId: device.id, sessionId: sessionRouter.getActiveSession().sessionId,
      transcript: 'OLD_QUERY', gatesPassed: true, abortReason: 'voice_barge_in' });
  }
  const watcher = createBackgroundTurnWatcher({
    hubClient, listenMode, devices: new Map([[device.id, device]]), logger: {},
    speak: ({ text }) => { spoken.push(text); return { ok: true, sentPackets: 1 }; },
  });
  t.after(() => watcher.stop());
  const uplink = createUplinkListenController({
    captureCameraOnListen: false, lastDiagnostics, stage, sessionRouter, getHardwareCtrl: () => hardwareCtrl,
    streamingAsr: {
      isAvailable: () => true,
      startSession: () => ({ pushChunk: (c) => pushed.push(c), abort() {} }),
    },
    audioFrontend: { createVadSession: () => null, preprocessChunkPcm16: (pcm) => pcm },
  });
  const handler = createGatewayAsrTurnHandler({
    ...uplink, hubClient, sessionRouter, stage, hardwareCtrl, lastDiagnostics, turnTrace, listenMode, voicePromptHint,
    telemetry, recordGatewayE2eTurn, backgroundTurnWatcher: watcher, voiceBgHandoffMs, pendingTurnRecovery: recovery || null,
    logger: {}, werewolf: { isActive: () => false },
    getDevicePipelineMode: () => 'agent', getAsrProvider: () => 'volcengine',
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    visionBuffer: { sampleFrames: () => [] }, clearStaleWerewolfUi() {}, releaseDialogFocus: (_, reason) => releases.push(reason), schedulePostTurn() {},
    thinkingCue: createThinkingCueController({ slowProgressCueMs: 5000 }),
    stopVoiceTurn: (sid, tid, reason) => stops.push([sid, tid, reason]),
    speakToDevice: async (_, text) => {
      spoken.push(text);
      if (text !== BACKGROUND_HANDOFF_PHRASE) return;
      assert.equal(device.activeTurnId, '');
      if (interruptNotice) device.activeTurnAbort.abort({ code: 'voice_barge_in' });
    },
  });
  t.after(() => {
    device.activeTurnAbort?.abort();
    uplink.stopDeviceVad(device);
    uplink.stopContinuationWatch(device);
  });
  return {
    device, stops, prompts, subtitles, bubbles, pushed, turnTrace, listenMode, dispatch, hubClient, watcher, spoken, releases, telemetry, resumed,
    say: (text, vadReason = 'silence') => handler(device, { vadReason, text }),
    tool: (event) => tool(event),
    async speakAgain() {
      for (let i = 0; i < 3; i++) uplink.pushUplinkAudio(device, Buffer.alloc(1920, 5));
      await new Promise(setImmediate);
    },
  };
}

for (const [scenario, tool, threshold, deadline] of [
  ['one running tool', { phase: 'start', totalCount: 1, activeCount: 1 }, undefined, 25_000],
  ['two finished tools', { phase: 'finish', totalCount: 2, activeCount: 0 }, undefined, 25_000],
  ['no deltas', null, undefined, 45_000],
  ['no deltas with a later threshold', null, 35_000, 55_000],
]) {
  test(`background handoff at ${deadline}ms: ${scenario}`, async (t) => {
    const f = fixture(t, { voiceBgHandoffMs: threshold });
    f.hubClient.listMessages = async () => [{ role: 'assistant', turnId: 't1', status: 'completed', content: 'RESULT' }];
    const turn = f.say('QUERY');
    await new Promise(setImmediate);
    if (tool) f.tool({ name: 'search', ...tool });
    t.mock.timers.tick(deadline - 1);
    await new Promise(setImmediate);
    assert.deepEqual(f.spoken, []);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.deepEqual(f.spoken, [BACKGROUND_HANDOFF_PHRASE]);
    await turn;
    assert.equal(f.telemetry.lastTurn.handoffReason, tool ? 'heavy_tools' : 'timeout');
    assert.deepEqual(f.stops, []);
    await f.watcher.tick();
    await f.watcher.tick();
    assert.equal(f.spoken.length, 2);
    assert.match(f.spoken[1], /RESULT/);
  });
}

test('heavy tools release foreground without stopping the Hub turn; quiet completion waits for idle', async (t) => {
  const f = fixture(t, { voiceBgHandoffMs: 25 });
  const messages = [];
  f.hubClient.listMessages = async () => messages;
  const turn = f.say('QUERY');
  await new Promise(setImmediate);
  const controller = f.device.activeTurnAbort;
  f.tool({ phase: 'start', totalCount: 3, activeCount: 1, name: 'search' });
  t.mock.timers.tick(24);
  await new Promise(setImmediate);
  assert.equal(f.device.activeTurnAbort, controller);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.deepEqual(f.spoken, [BACKGROUND_HANDOFF_PHRASE]);
  await turn;
  assert.equal(controller.signal.aborted, false);
  assert.deepEqual(f.stops, []);
  assert.equal(f.device.activeTurnAbort, null);
  assert.equal(f.device.activeTurnId, '');
  assert.deepEqual(f.releases, ['turn_end']);
  assert.equal(f.telemetry.lastTurn.backgrounded, true);
  assert.equal(f.telemetry.lastTurn.handoffReason, 'heavy_tools');
  const [tracked] = f.watcher.getStatus().items;
  assert.equal(tracked.turnId, 't1');
  f.device.listening = true;
  await f.say('NEXT_QUERY');
  assert.equal(f.prompts.length, 2);
  f.listenMode.enterPassive(f.device.id, 'quiet_lock', { quietUntilWake: true });
  messages.push({ turnId: tracked.turnId, role: 'assistant', status: 'completed', content: 'RESULT' });
  await f.watcher.tick();
  assert.equal(f.spoken.length, 1);
  f.listenMode.enterActive(f.device.id);
  await f.watcher.tick();
  f.watcher.track(tracked);
  await f.watcher.tick();
  assert.equal(f.spoken.length, 2);
  assert.match(f.spoken[1], /RESULT/);
  assert.equal(f.watcher.getStatus().pendingCount, 0);
  assert.deepEqual(f.stops, []);
});

test('a barge-in during the notice cannot resurrect an older pending reply or stop the background turn', async (t) => {
  const f = fixture(t, { voiceBgHandoffMs: 10, interruptNotice: true });
  f.hubClient.listMessages = async () => [];
  const turn = f.say('QUERY');
  await new Promise(setImmediate);
  f.tool({ phase: 'start', totalCount: 3 });
  t.mock.timers.tick(10);
  await turn;
  t.mock.timers.tick(1500);
  assert.deepEqual(f.spoken, [BACKGROUND_HANDOFF_PHRASE]);
  assert.equal(f.watcher.getStatus().pendingCount, 1);
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.resumed, []);
});

test('explicit synchronous wait keeps heavy tools in the foreground until user cancellation', async (t) => {
  const f = fixture(t, { voiceBgHandoffMs: 10 });
  f.hubClient.listMessages = async () => [];
  const pending = f.say('QUERY waitForReply=true');
  await new Promise(setImmediate);
  f.tool({ phase: 'start', totalCount: 3, activeCount: 1 });
  t.mock.timers.tick(45_001);
  await new Promise(setImmediate);
  assert.ok(f.device.activeTurnAbort);
  f.device.activeTurnAbort.abort();
  await pending;
  assert.deepEqual(f.spoken, []);
  assert.equal(f.watcher.getStatus().pendingCount, 0);
});

for (const [scenario, elapsed, count] of [
  ['six-second boundary', 6000, 0], ['past deadline', 6001, 0], ['tool', 500, 0],
  ['merge limit', 500, 3], ['slow handoff', 90_000, 0], ['pending dispatch', 24_000, 0],
]) {
  test(`pre-TTS interruption: ${scenario}`, async (t) => {
    const f = fixture(t, { count, delayedDispatch: scenario === 'pending dispatch' });
    const oldTurn = f.say(scenario === 'slow handoff' ? '请查一下旧问题，同步等待' : '请查一下旧问题');
    await new Promise(setImmediate);
    if (scenario === 'tool' || scenario === 'slow handoff') {
      f.tool({ phase: 'start', name: 'handoff_to_chief', totalCount: 1 });
    } else if (scenario === 'six-second boundary') {
      f.tool({ label: '正在思考…', totalCount: 0, activeCount: 0 });
    }
    t.mock.timers.tick(elapsed);
    if (scenario === 'slow handoff') {
      assert.match(f.subtitles.at(-1), /转交 Chief.*90s.*打断/);
      assert.match(f.bubbles.at(-1), /打断/);
    }
    await f.speakAgain();
    assert.equal(f.device.listening, true);
    assert.equal(f.pushed.length, 3);
    f.dispatch.resolve({ turnId: 't1' });
    await oldTurn;
    const merge = scenario === 'six-second boundary';
    const reason = merge ? 'continuation_merge' : 'thinking_barge_in';
    assert.deepEqual(f.stops, [['s1', 't1', reason]]);
    const [trace] = f.turnTrace.getRecent();
    assert.equal(trace.decisionReason, reason);
    assert.equal(trace.decision, merge ? 'continuation_merged' : 'aborted');
    assert.equal(f.device.continuationCount, merge ? 1 : 0);
    assert.equal(Boolean(f.device.continuationPrefix), merge);
    const updates = f.subtitles.length;
    t.mock.timers.tick(merge ? 6000 : 10_000);
    assert.equal(f.subtitles.length, updates);
    await f.say('再查一下新问题');
    assert.equal(f.prompts[1].includes('旧问题'), merge);
    assert.match(f.prompts[1], /新问题/);
  });
}

test('neural wait watch rejects RMS 150 even with a positive classifier', async (t) => {
  const device = { mode: 'auto', audioFormat: 'pcm', conn: { readyState: 'open' } };
  const diagnostics = {};
  const uplink = createUplinkListenController({
    lastDiagnostics: diagnostics,
    audioFrontend: {
      createVadSession: () => ({ acceptPcm16: () => ({ isSpeech: true }) }),
      preprocessChunkPcm16: (pcm) => pcm,
    },
  });
  const watch = uplink.startContinuationWatch(device);
  t.after(() => uplink.stopContinuationWatch(device));
  for (let i = 0; i < 3; i++) uplink.pushUplinkAudio(device, Buffer.alloc(1920, Buffer.from([150, 0])));
  await new Promise(setImmediate);
  assert.equal(diagnostics.lastContinuationRmsThreshold, 180);
  assert.equal(diagnostics.lastContinuationReason, 'below_rms');
  assert.equal(watch.active, true);
});

for (const [scenario, suffix, elapsed, expected] of [
  ['empty', '', 12_000, 'PREFIX'], ['noise', '...', 21_000, 'PREFIX'],
  ['inactivity', '', 29_000, 'PREFIX'], ['failed probe', '', 10_000, null],
  ['bare wake', 'StackChan!', 10_000, 'PREFIX'], ['bare ASR alias', '小芝。', 500, 'PREFIX'],
  ['wake with request', 'StackChan, NEW_QUERY', 500, 'StackChan, NEW_QUERY'],
  ['overdue', 'NEW_QUERY', 6001, 'NEW_QUERY'], ['within deadline', 'SUFFIX', 6000, 'PREFIX SUFFIX'],
]) {
  test(`continuation capture resolves exactly once: ${scenario}`, async (t) => {
    const f = fixture(t, { voicePromptHint: false });
    const first = f.say('PREFIX');
    await new Promise(setImmediate);
    await f.speakAgain();
    await first;
    assert.deepEqual(f.stops, [['s1', 't1', 'continuation_merge']]);
    assert.equal(f.device.continuationPrefixDispatched, true);
    t.mock.timers.tick(elapsed);
    let probes = 0;
    f.device.conn.probeAlive = async () => { probes++; return scenario !== 'failed probe'; };
    f.device.asrSession.finish = async () => suffix ? { ok: true, text: suffix } : { ok: false, reason: 'no_final_phrase' };
    const inactivity = scenario === 'inactivity' || scenario === 'failed probe';
    await f.say('', inactivity ? 'inactivity' : 'silence');
    assert.equal(probes, Number(inactivity));
    assert.deepEqual(f.prompts, expected ? ['PREFIX', expected] : ['PREFIX']);
    assert.equal(f.device.continuationPrefix, '');
    assert.equal(f.device.continuationPrefixDispatched, false);
  });
}

for (const [scenario, text, merge] of [
  ['complete long request', 'REQUEST_SEGMENT_'.repeat(3) + 'COMPLETE?', false],
  ['explicit handoff', 'REQUEST_SEGMENT_'.repeat(2) + String.fromCodePoint(0x8bf7, 0x4f60, 0x5206, 0x6790, 0x4e00, 0x4e0b), false],
  ['incomplete long request', 'REQUEST_SEGMENT_'.repeat(3) + '，', true],
]) {
  test(`wait watch respects VAD completeness: ${scenario}`, async (t) => {
    const f = fixture(t);
    const first = f.say(text);
    await new Promise(setImmediate);
    await f.speakAgain();
    await first;
    assert.deepEqual(f.stops, [['s1', 't1', merge ? 'continuation_merge' : 'thinking_barge_in']]);
    assert.equal(f.device.continuationPrefix, merge ? text : '');
    assert.equal(f.pushed.length, 3);
  });
}

test('explicit controls and wake calls take precedence over a fresh saved prefix', async (t) => {
  const f = fixture(t);
  for (const [text, reason] of [
    ['停下来', 'stop_speaking'], ['闭嘴', 'quiet_lock'], ['算了，别查了', 'stop_speaking'],
    ['小智不要播了', 'music'], ['小智停一下', 'media'], ['下一首', 'media'], ['先别插嘴', 'passive'],
    ['进入待机', 'standby'], ['音量调到50', 'set_volume'],
  ]) {
    f.device.continuationPrefix = '这是一段很长的旧问题，不能拼到新口令里';
    f.device.continuationPrefixAt = Date.now();
    await f.say(text);
    const [trace] = f.turnTrace.getRecent();
    assert.equal(trace.decisionReason, reason, text);
    assert.equal(trace.asr.transcript, text);
    assert.equal(trace.asr.mergedPrefix, '');
  }
  assert.equal(f.prompts.length, 0);
});

test('at the merge cap a spoken quiet command reaches ASR and locks locally without a new Hub request', async (t) => {
  const f = fixture(t, { count: 3 });
  const waiting = f.say('之前的长问题');
  await new Promise(setImmediate);
  f.tool({ phase: 'start', name: 'handoff_to_chief' });
  t.mock.timers.tick(90_000);
  await f.speakAgain();
  assert.equal(f.device.listening, true);
  await waiting;
  f.device.asrSession.finish = async () => ({ ok: true, text: '闭嘴', provider: 'volcengine-ws' });
  await f.say('');
  assert.equal(f.prompts.length, 1);
  assert.equal(f.listenMode.getState('waiting').quietUntilWake, true);
  assert.deepEqual(f.turnTrace.getRecent().map((trace) => trace.decisionReason), ['quiet_lock', 'thinking_barge_in']);
});

test('thinking barge-in and disconnect never become session-wide HTTP cancellations', async () => {
  const bodies = [];
  const client = createHubClient({
    hubUrl: 'https://hub.example.test',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    },
  });
  for (const reason of ['thinking_barge_in', 'device_disconnected', 'continuation_merge']) {
    await assert.rejects(client.stopTurn('s1', { reason }), /valid turnId/);
    await client.stopTurn('s1', { reason, turnId: 't1' });
    assert.deepEqual(bodies.at(-1), { turnId: 't1', reason: reason === 'continuation_merge' ? reason : 'voice_barge_in' });
  }
  assert.equal(bodies.length, 3);
});
