import assert from 'node:assert/strict';
import test from 'node:test';
import { createUplinkListenController } from '../src/continuationWatch.mjs';
import { createGatewayAsrTurnHandler } from '../src/gatewayAsrTurn.mjs';
import { createListenModeController, createTurnTraceStore } from '../src/turnTrace.mjs';
import { createThinkingCueController } from '../src/thinkingCue.mjs';
import { createHubClient } from '../src/hubClient.mjs';

function fixture(t, { count = 0, delayedDispatch = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100_000 });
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
  const uplink = createUplinkListenController({
    captureCameraOnListen: false, lastDiagnostics, stage, sessionRouter, getHardwareCtrl: () => hardwareCtrl,
    streamingAsr: {
      isAvailable: () => true,
      startSession: () => ({ pushChunk: (c) => pushed.push(c), abort() {} }),
    },
    audioFrontend: { createVadSession: () => null, preprocessChunkPcm16: (pcm) => pcm },
  });
  const handler = createGatewayAsrTurnHandler({
    ...uplink, hubClient, sessionRouter, stage, hardwareCtrl, lastDiagnostics, turnTrace, listenMode,
    telemetry: { turns: 0 }, logger: {}, werewolf: { isActive: () => false },
    getDevicePipelineMode: () => 'agent', getAsrProvider: () => 'volcengine',
    resolveTargetSession: async () => ({ ok: true, sessionId: 's1' }),
    visionBuffer: { sampleFrames: () => [] }, clearStaleWerewolfUi() {}, releaseDialogFocus() {}, schedulePostTurn() {},
    thinkingCue: createThinkingCueController({ slowProgressCueMs: 5000 }),
    stopVoiceTurn: (sid, tid, reason) => stops.push([sid, tid, reason]), speakToDevice: async () => {},
  });
  t.after(() => {
    device.activeTurnAbort?.abort();
    uplink.stopDeviceVad(device);
    uplink.stopContinuationWatch(device);
  });
  return {
    device, stops, prompts, subtitles, bubbles, pushed, turnTrace, listenMode, dispatch,
    say: (text) => handler(device, { vadReason: 'silence', text }),
    tool: (event) => tool(event),
    async speakAgain() {
      for (let i = 0; i < 3; i++) uplink.pushUplinkAudio(device, Buffer.alloc(1920, 5));
      await new Promise(setImmediate);
    },
  };
}

for (const [scenario, elapsed, count] of [
  ['six-second boundary', 6000, 0], ['past deadline', 6001, 0], ['tool', 500, 0],
  ['merge limit', 500, 3], ['slow handoff', 90_000, 0], ['pending dispatch', 24_000, 0],
]) {
  test(`pre-TTS interruption: ${scenario}`, async (t) => {
    const f = fixture(t, { count, delayedDispatch: scenario === 'pending dispatch' });
    const oldTurn = f.say('请查一下旧问题');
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
    t.mock.timers.tick(10_000);
    assert.equal(f.subtitles.length, updates);
    await f.say('再查一下新问题');
    assert.equal(f.prompts[1].includes('旧问题'), merge);
    assert.match(f.prompts[1], /新问题/);
  });
}

test('explicit controls and wake calls take precedence over a fresh saved prefix', async (t) => {
  const f = fixture(t);
  for (const [text, reason] of [
    ['停下来', 'stop_speaking'], ['闭嘴', 'quiet_lock'], ['算了，别查了', 'stop_speaking'],
    ['小智不要播了', 'music'], ['小智停一下', 'media'], ['下一首', 'media'], ['先别插嘴', 'listen_mode'], ['音量调到50', 'set_volume'],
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
