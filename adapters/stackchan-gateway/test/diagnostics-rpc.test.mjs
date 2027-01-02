import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogRingBuffer, redactLogText } from '../src/logRing.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { buildConnectorDiagnosticsSnapshot } from '../src/hubConnectorCommands.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { createTurnTraceStore } from '../src/turnTrace.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

test('logRing redacts secrets and keeps bounded recent entries', () => {
  const clean = redactLogText('POST /xiaozhi/ota?token=supersecret123 Authorization: Bearer abcdef123456 {"apiKey":"sk-9999"}');
  assert.ok(!clean.includes('supersecret123'));
  assert.ok(!clean.includes('abcdef123456'));
  assert.ok(!clean.includes('sk-9999'));
  assert.ok(clean.includes('[REDACTED]'));

  const ring = createLogRingBuffer({ maxEntries: 10, baseLogger: { info() {}, warn() {}, error() {}, log() {} } });
  for (let i = 0; i < 15; i += 1) ring.logger.warn(`msg-${i}`);
  const recent = ring.getRecent(5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0].message, 'msg-10');
  assert.equal(recent[4].message, 'msg-14');
});

test('standby keeps auto listening on the same WebSocket, skips chatter, and wakes with observable transitions', async (t) => {
  const frames = [], spoken = [], prompts = [];
  const turnTrace = createTurnTraceStore();
  const deviceId = 'standby-fixture';
  const gateway = createStackChanGateway({
    env: {}, host: '127.0.0.1', port: 0, defaultSessionId: 'standby', sessionStateFile: '',
    streamingAsr: false, lanPresenceProbe: false, onnxVoiceprint: false, downlinkPacing: false,
    captureCameraOnListen: false, thinkingCue: false, asrTelemetryFile: 'off', asrDebugCapture: false,
    turnTrace,
    speechProvider: {
      configured: true, getProvider: () => 'azure', getTtsProvider: () => 'azure',
      synthesize: async (text) => { spoken.push(text); return { audio: null }; },
    },
    hubClient: {
      configured: true,
      async sendTurn(_id, { prompt }) { prompts.push(prompt); return { turnId: 'wake-turn' }; },
      waitForTurnReply: async () => ({ status: 'completed', content: '[SILENT]' }),
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const { port } = await gateway.start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?deviceId=${deviceId}`);
  t.after(async () => { ws.close(); await gateway.stop(); });
  await once(ws, 'open');
  ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
  const send = (frame) => ws.send(JSON.stringify(frame));
  const device = () => gateway.getStatus().connectedDevices.find((d) => d.deviceId === deviceId);
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail(label);
  };
  send({ type: 'hello', version: 2 });
  await waitFor(() => frames.some(({ type }) => type === 'hello'), 'device hello');
  send({ type: 'listen', state: 'start', mode: 'auto' });
  await waitFor(() => device()?.listening, 'initial mic listening');

  const turn = async (text, decision, reason) => {
    const start = turnTrace.getSummary().total;
    send({ type: 'listen', state: 'stop', text });
    await waitFor(() => turnTrace.getRecent().slice(0, turnTrace.getSummary().total - start)
      .some((entry) => entry.decision === decision && entry.decisionReason === reason), text);
  };
  await turn('小智，进入待机', 'layer1_cmd', 'standby');
  assert.deepEqual(spoken, ['好的，我先进入待机，有事叫你好小智就行。']);
  assert.equal(device().listening, true);
  assert.equal(device().listenState.standby, true);
  assert.equal(device().listenState.quietUntilWake, true);
  assert.equal(gateway.getStatus().stage.subtitle.author, 'StackChan (待机)');
  assert.equal(gateway.getStatus().stage.subtitle.text, '待机中 · 叫你好小智唤醒');
  const before = device().uplinkFrames;
  ws.send(new Uint8Array([0x78, 0x11]));
  await waitFor(() => device()?.uplinkFrames === before + 1, 'audio received while in standby');
  await turn('小智，进入待机', 'layer1_cmd', 'standby');
  await turn('今天晚饭吃什么好', 'passive_skip', 'passive_listen_mode');
  assert.equal(device().listening, true);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.ok(!frames.some(({ type }) => type === 'goodbye'));
  assert.equal(prompts.length, 0);
  assert.equal(spoken.length, 2);
  assert.match(gateway.getStatus().stage.subtitle.text, /^待机中 · 叫你好小智唤醒/);
  assert.equal(gateway.getStatus().listenMode.transitionsTotal, 1, 'repeating standby does not bounce through active');

  await turn('你好小智，今天下雨吗', 'silent', 'agent_silent_tag');
  assert.equal(prompts.length, 1);
  assert.equal(device().listenState.mode, 'active');
  assert.equal(device().listenState.standby, false);
  const status = gateway.getStatus();
  const summary = gateway.getDiagnostics({ sections: 'summary' }).listenMode;
  assert.deepEqual(summary, status.listenMode);
  assert.equal(summary.standbyEntries, 1);
  assert.equal(summary.activeEntries, 1);
  assert.equal(summary.recentTransitions.at(-1).reason, 'wake_word');
  const remote = buildConnectorDiagnosticsSnapshot(status).listenMode;
  assert.deepEqual(remote.recentTransitions.map(({ from, to, standby, reason }) => [from, to, standby, reason]), [
    ['ambient', 'passive', true, 'voice_standby'], ['passive', 'active', false, 'wake_word'],
  ]);
  assert.ok(!JSON.stringify(remote).includes(deviceId));

  await turn('先别插嘴', 'layer1_cmd', 'passive');
  assert.equal(device().listening, true);
  assert.equal(device().listenState.standby, false);
  await turn('退出待机', 'layer1_cmd', 'active');
  assert.equal(device().listenState.mode, 'active');
  assert.equal(ws.readyState, WebSocket.OPEN);
});

test('gateway.getDiagnostics and hubDeviceSync expose heartbeat diagnostics and execute get_diagnostics RPC', async () => {
  const { createE2eTelemetryStore } = await import('../src/e2eTelemetry.mjs');
  const store = createE2eTelemetryStore();
  const gw = createStackChanGateway({ lanPresenceProbe: false, e2eTelemetry: store });
  const diag = gw.getDiagnostics({ logLimit: 10, asrLimit: 5 });
  assert.equal(diag.ok, true);
  assert.ok(diag.audioFrontend);
  assert.ok(Array.isArray(diag.recentLogs));
  assert.deepEqual(Object.keys(gw.getDiagnostics({ sections: ['logs'] })), ['ok', 'recentLogs']);
  assert.deepEqual(Object.keys(gw.getDiagnostics({ sections: ['all'] })), Object.keys(diag));
  for (let i = 0; i < 35; i++) store.record({ ok: true, totalMs: i });
  assert.equal(gw.getDiagnostics().e2eTelemetry.recent.length, 8);
  assert.equal(gw.getDiagnostics({ asrLimit: true }).e2eTelemetry.recent.length, 8);
  assert.equal(gw.getDiagnostics({ sections: ['e2e'], asrLimit: 30 }).e2eTelemetry.recent.length, 30);

  const postedBodies = [];
  let beatCount = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-123',
    deviceId: 'stackchan-dell-7400',
    gateway: gw,
    fetchImpl: async (_url, init) => {
      beatCount += 1;
      postedBodies.push(JSON.parse(init.body));
      if (beatCount === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              commands: [{ commandId: 'cmd_diag_99', action: 'get_diagnostics', payload: { sections: ['audio', 'e2e'], logLimit: 10, asrLimit: 5 } }],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });

  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(postedBodies.length >= 2);
  assert.ok(postedBodies[0].diagnostics.audioFrontend);
  assert.equal(postedBodies[1].commandResults[0].commandId, 'cmd_diag_99');
  assert.equal(postedBodies[1].commandResults[0].ok, true);
  assert.ok(postedBodies[1].commandResults[0].diagnostics.audioFrontend);
  assert.ok(postedBodies[0].diagnostics.e2eTelemetry);
  assert.ok(postedBodies[1].commandResults[0].diagnostics.e2eTelemetry);
  assert.equal(postedBodies[1].commandResults[0].diagnostics.e2eTelemetry.recent.length, 5);
  assert.equal(postedBodies[1].commandResults[0].diagnostics.e2eTelemetry.summary.recent, undefined);
  assert.equal(postedBodies[1].commandResults[0].diagnostics.recentLogs, undefined);

  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/logRing.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/e2eTelemetry.mjs'));
});

test('measured zero ranks above missing durations in voice comparisons', async () => {
  const { compareE2eTelemetryWindows } = await import('../src/e2eTelemetry.mjs');
  const { after } = compareE2eTelemetryWindows([], [{ toolBreakdown: [
    { tool: 'unmeasured', calls: 4 }, { tool: 'measured', calls: 1, totalMs: 0 },
  ] }]);
  assert.deepEqual(after.byTool.map((item) => item.tool), ['measured', 'unmeasured']);
});

test('voice telemetry preserves timing without tool content and compares windows by tool and turn', async () => {
  const { createE2eTelemetryStore, recordGatewayE2eTurn, compareE2eTelemetryWindows } = await import('../src/e2eTelemetry.mjs');
  const store = createE2eTelemetryStore();
  const privateText = 'sensitive content';
  const { record, lastTurn } = recordGatewayE2eTurn(store, {
    turnStartedAt: 1000, turnMetrics: { firstAudioAt: 1300 }, transcript: privateText,
    reply: { content: privateText, message: { reasoningMeta: { toolCalls: 3, toolBreakdown: [
      { tool: 'weather_get', calls: 2, failures: { timeout: 1 }, latency: { totalMs: 500, maxMs: 400 }, args: privateText },
      { name: 'list_devices', calls: 1, totalMs: 100, output: privateText },
      { tool: privateText, calls: 2 }, { tool: 'ghp_unsafe', calls: 1 },
    ] } } }, error: new Error(privateText),
  });
  assert.equal(lastTurn.toolWaitMs, 600);
  assert.equal(record.slowestTool, 'weather_get');
  assert.equal(record.slowestToolMs, 400);
  assert.equal(record.toolBreakdown.length, 2);
  assert.deepEqual(lastTurn.toolBreakdown, record.toolBreakdown);
  store.record({ ok: true, ttfaMs: 100, toolCalls: 0 });
  const summary = store.getSummary();
  assert.equal(summary.toolTurnRatio, 0.5);
  assert.equal(summary.avgToolCalls, 1.5);
  assert.equal(summary.series.toolWaitMs.p90, 600);
  assert.equal(summary.toolFailureRate, 1 / 3);
  assert.deepEqual(summary.byTool[0], { tool: 'weather_get', calls: 2, failures: 1, totalMs: 500, maxMs: 400, avgMs: 250 });
  const { delta } = compareE2eTelemetryWindows(store.getRecent(), [
    { ok: true, ttfaMs: 90, toolBreakdown: [{ tool: 'weather_get', calls: 1, totalMs: 50 }] },
  ]);
  assert.equal(delta.ttfaP50Ms, -10);
  assert.equal(delta.ttfaP90Ms, -210);
  assert.equal(delta.avgToolCalls, -0.5);
  assert.equal(delta.toolTurnRatio, 0.5);
  assert.equal(delta.failureRate, -0.5);
  assert.equal(delta.byTool[0].totalMs, -450);
  assert.doesNotMatch(JSON.stringify({ summary, delta, lastTurn }), /sensitive content|ghp_unsafe/);
  assert.equal(compareE2eTelemetryWindows([], []).delta.ttfaP90Ms, null);
});

test('e2eTelemetry store summarizes P50/P90 series, byModel, byTtsProvider, and exposes /control/telemetry/e2e', async () => {
  const { createE2eTelemetryStore, recordGatewayE2eTurn } = await import('../src/e2eTelemetry.mjs');
  const store = createE2eTelemetryStore({ maxEntries: 20 });
  const logs = [];

  const turn1 = recordGatewayE2eTurn(store, {
    turnStartedAt: 1000,
    sttMs: 220,
    wavLen: 32044,
    transcript: '今天北京天气怎么样',
    asrTurnSummary: { asrProvider: 'volcengine', asrModel: 'seed-asr-2.0', asrUsedStreaming: true, asrFallback: false, asrTtftMs: 90, asrE2fMs: 180 },
    lastDiagnostics: { lastVadMethod: 'silero', lastDenoiseMs: 14 },
    computeBinding: { model: 'gpt-5-mini', reasoningEffort: 'low', toolPolicy: 'readonly' },
    speechProvider: { getLastTtsProvider: () => 'volcengine', getVoice: () => 'zh_female_uranus' },
    reply: { content: '今天北京晴天，最高二十二度。', message: { turnTelemetry: { effectiveModel: 'gpt-5-mini', toolCalls: 0 } } },
    completed: true,
    turnMetrics: { agentTtftMs: 310, agentTotalMs: 680, ttsFirstMs: 190, ttsTotalMs: 920, firstAudioAt: 1740, streamed: true, spokenSentences: 2, sentPackets: 18, toolCalls: 0, model: 'gpt-5-mini' },
    nowImpl: () => 2560,
  });
  assert.equal(turn1.lastTurn.ttfaMs, 740);
  assert.equal(turn1.lastTurn.totalMs, 1560);
  assert.equal(turn1.lastTurn.agentTtftMs, 310);
  assert.equal(turn1.lastTurn.ttsFirstMs, 190);
  assert.equal(turn1.lastTurn.model, 'gpt-5-mini');
  assert.equal('transcript' in turn1.record, false);
  assert.equal('content' in turn1.record, false);

  recordGatewayE2eTurn(store, {
    turnStartedAt: 5000,
    sttMs: 410,
    wavLen: 48044,
    transcript: '帮我看一下邮件',
    asrTurnSummary: { asrProvider: 'azure', asrModel: 'azure', asrUsedStreaming: false, asrFallback: false },
    lastDiagnostics: { lastVadMethod: 'silero', lastDenoiseMs: 22 },
    computeBinding: { model: 'claude-sonnet', toolPolicy: 'full_with_approval' },
    speechProvider: { getLastTtsProvider: () => 'azure', getVoice: () => 'zh-CN-XiaoxiaoNeural' },
    reply: { content: '你有两封未读邮件。' },
    completed: true,
    turnMetrics: {
      agentTtftMs: 920, agentTotalMs: 2100, ttsFirstMs: 340, ttsTotalMs: 1100, firstAudioAt: 7900,
      streamed: false, spokenSentences: 1, sentPackets: 12, toolCalls: 2, model: 'claude-sonnet',
      preTtsWaitMs: 2440, fallbackSynthWaitMs: 340, streamSuppressed: true, streamSuppressedByTool: true,
      streamSuppressCount: 2, streamToolSuppressCount: 1, streamSuppressReason: 'tool', sentenceFirstWaitMs: [340], ttsSentenceFirstMaxMs: 340,
    },
    logger: { info: (line) => logs.push(line) },
    nowImpl: () => 8900,
  });

  const summary = store.getSummary();
  assert.equal(summary.total, 2);
  assert.equal(summary.ok, 2);
  assert.equal(summary.streamedCount, 1);
  assert.equal(summary.toolTurnCount, 1);
  assert.equal(summary.streamSuppressedByToolCount, 1);
  assert.equal(summary.streamSuppressCount, 2);
  assert.equal(summary.streamToolSuppressCount, 1);
  assert.deepEqual(summary.pauseBreakdown, { gen_wait_tool: 1 });
  assert.equal(summary.series.preTtsWaitMs.p90, 2440);
  assert.equal(summary.lastTurn.pauseDiagnosis, 'gen_wait_tool');
  assert.match(logs[0], /playback diag: cause=gen_wait_tool streamed=false preTtsWaitMs=2440 .*suppressedByTool=true/);
  assert.equal(summary.series.sttMs.p50, 220);
  assert.equal(summary.series.sttMs.p90, 410);
  assert.equal(summary.series.ttfaMs.p50, 740);
  assert.equal(summary.series.ttfaMs.p90, 2900);
  assert.equal(summary.byModel['gpt-5-mini'].total, 1);
  assert.equal(summary.byModel['claude-sonnet'].total, 1);
  assert.equal(summary.byTtsProvider.volcengine.streamedCount, 1);
  assert.equal(summary.byTtsProvider.azure.streamedCount, 0);
  assert.equal(summary.recent.length, 2);

  // Verify real Hub persisted message fields (effectiveModel / reasoningMeta / toolCallCount) work when computeBinding.model is empty
  const hubSchemaTurn = recordGatewayE2eTurn(store, {
    turnStartedAt: 10000,
    sttMs: 180,
    wavLen: 16044,
    transcript: '查一下日程',
    reply: {
      content: '今天下午三点有会。',
      message: {
        effectiveModel: '',
        toolCallCount: 3,
        reasoningMeta: { responseEvidence: { model: 'gemini-4-neon' }, ttftMs: 290 },
      },
    },
    completed: true,
    turnMetrics: { agentTotalMs: 850, ttsFirstMs: 160, firstAudioAt: 11100, streamed: false, spokenSentences: 1 },
    nowImpl: () => 11600,
  });
  assert.equal(hubSchemaTurn.record.model, 'gemini-4-neon');
  assert.equal(hubSchemaTurn.record.toolCalls, 3);
  assert.equal(hubSchemaTurn.record.agentTtftMs, 290);

  const gw = createStackChanGateway({ port: 0, lanPresenceProbe: false, e2eTelemetry: store, controlToken: 'ctrl-tok' });
  const addr = await gw.start();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/control/telemetry/e2e?limit=1`, {
      headers: { Authorization: 'Bearer ctrl-tok' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.summary.total, 3);
    assert.equal(body.recent.length, 1);
    assert.equal(body.recent[0].model, 'gemini-4-neon');
    assert.equal(body.summary.recent[1].pauseDiagnosis, 'gen_wait_tool');
    assert.equal(gw.getDiagnostics().e2eTelemetry.recent[1].fallbackSynthWaitMs, 340);
    assert.equal(gw.getStatus().e2eTelemetry.recent[1].ttsSentenceFirstMaxMs, 340);
  } finally {
    await gw.stop();
  }
});

test('e2eTelemetry persists JSONL, reloads across restarts skipping malformed lines, compacts bounded log, and defaults in loadConfigFromEnv (#1197)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createE2eTelemetryStore } = await import('../src/e2eTelemetry.mjs');
  const { loadConfigFromEnv } = await import('../src/index.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-e2e-persist-'));
  try {
    const logPath = path.join(tmpDir, 'e2e.jsonl');
    const warnings = [];
    const logger = { warn: (m) => warnings.push(String(m)) };

    // 1. Record 3 turns and verify reload in a brand-new store instance (simulating gateway hot-update/restart)
    const store1 = createE2eTelemetryStore({ maxEntries: 10, logFile: logPath, logger });
    store1.record({ ts: '2026-12-29T01:00:00.000Z', ok: true, model: 'deepseek-flash', speedPreset: 'fast', ttsProvider: 'volcengine', sttMs: 300, agentTtftMs: 380, ttsFirstMs: 170, ttfaMs: 920, totalMs: 2100, streamed: true });
    store1.record({ ts: '2026-12-29T01:01:00.000Z', ok: true, model: 'deepseek-flash', speedPreset: 'fast', ttsProvider: 'volcengine', sttMs: 320, agentTtftMs: 410, ttsFirstMs: 180, ttfaMs: 980, totalMs: 2300, streamed: true });
    // Inject a corrupted partial JSONL line + non-object JSON line as if crashed mid-write
    fs.appendFileSync(logPath, '{truncated-json\n"just-a-string"\n', 'utf8');
    store1.record({
      ts: '2026-12-29T01:02:00.000Z', ok: true, model: 'gemini-4-neon', speedPreset: 'deep', ttsProvider: 'azure',
      sttMs: 400, agentTtftMs: 900, ttsFirstMs: 260, ttfaMs: 1650, totalMs: 3900, streamed: false,
      preTtsWaitMs: 1200, sentPackets: 20, sentenceFirstWaitMs: [260, 'not a timing', ...Array(16).fill(130)],
      rawReply: 'must not persist',
    });

    const store2 = createE2eTelemetryStore({ maxEntries: 10, logFile: logPath, logger });
    const sum2 = store2.getSummary();
    assert.equal(sum2.total, 3);
    assert.equal(sum2.ok, 3);
    assert.equal(sum2.byModel['deepseek-flash'].total, 2);
    assert.equal(sum2.byModel['gemini-4-neon'].total, 1);
    assert.equal(sum2.byPreset.fast.total, 2);
    assert.equal(sum2.byPreset.deep.total, 1);
    assert.equal(sum2.recent.length, 3);
    assert.equal(sum2.recent[0].model, 'gemini-4-neon');
    assert.equal(sum2.lastTurn.pauseDiagnosis, 'gen_wait_llm');
    assert.equal(sum2.lastTurn.sentenceFirstWaitMs.length, 11);
    assert.equal(fs.readFileSync(logPath, 'utf8').includes('must not persist'), false);
    assert.ok(warnings.some((w) => w.includes('skipped 2 malformed')));

    // 2. Unterminated partial JSONL line at EOF (mid-write crash) must NOT glue/corrupt the first post-restart turn
    const crashPath = path.join(tmpDir, 'crash.jsonl');
    fs.writeFileSync(
      crashPath,
      `${JSON.stringify({ ts: '2026-12-29T01:10:00.000Z', ok: true, model: 'turn-1', ttsProvider: 'volcengine', sttMs: 200, ttfaMs: 700, totalMs: 1500 })}\n{"ts":"2026-12-29T01:11`,
      'utf8',
    );
    const crashStore1 = createE2eTelemetryStore({ maxEntries: 10, logFile: crashPath, logger });
    assert.equal(crashStore1.getSummary().total, 1);
    crashStore1.record({ ts: '2026-12-29T01:12:00.000Z', ok: true, model: 'turn-2', ttsProvider: 'volcengine', sttMs: 210, ttfaMs: 720, totalMs: 1600 });
    const crashStore2 = createE2eTelemetryStore({ maxEntries: 10, logFile: crashPath, logger });
    assert.equal(crashStore2.getSummary().total, 2, 'post-crash turn-2 must survive next reload without gluing onto partial line');
    assert.deepEqual(crashStore2.getSummary().recent.map((r) => r.model), ['turn-2', 'turn-1']);

    // 3. Compaction triggers cleanly once file grows past compactThreshold (cap=10 -> threshold=60) and leaves 0 orphan .tmp files
    for (let i = 0; i < 65; i += 1) {
      store2.record({
        ts: new Date(Date.parse('2026-12-29T02:00:00.000Z') + i * 1000).toISOString(),
        ok: true,
        model: 'deepseek-flash',
        ttsProvider: 'volcengine',
        sttMs: 250 + i,
        ttfaMs: 800 + i,
        totalMs: 1800 + i,
      });
    }
    const compactedLines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.ok(compactedLines.length <= 20, `expected compacted JSONL <= 20 lines, got ${compactedLines.length}`);
    assert.equal(fs.readdirSync(tmpDir).some((f) => f.includes('.tmp.')), false, 'no orphan .tmp files after compaction');
    const store3 = createE2eTelemetryStore({ maxEntries: 10, logFile: logPath, logger });
    assert.equal(store3.getSummary().total, 10, 'reloaded store keeps latest cap=10 turns');

    // 4. loadConfigFromEnv defaults e2eTelemetryFile and supports opt-out ('off'/'false') & custom path
    const defCfg = loadConfigFromEnv({});
    assert.ok(defCfg.e2eTelemetryFile.endsWith(path.join('.web-agent-hub', 'stackchan-e2e-telemetry.jsonl')));
    assert.equal(loadConfigFromEnv({ STACKCHAN_E2E_TELEMETRY_FILE: 'off' }).e2eTelemetryFile, '');
    assert.equal(loadConfigFromEnv({ STACKCHAN_E2E_TELEMETRY_FILE: 'false' }).e2eTelemetryFile, '');
    assert.equal(loadConfigFromEnv({ STACKCHAN_E2E_TELEMETRY_FILE: logPath }).e2eTelemetryFile, logPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
