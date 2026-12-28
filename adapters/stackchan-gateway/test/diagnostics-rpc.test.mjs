import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogRingBuffer, redactLogText } from '../src/logRing.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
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

test('gateway.getDiagnostics and hubDeviceSync expose heartbeat diagnostics and execute get_diagnostics RPC', async () => {
  const gw = createStackChanGateway({ lanPresenceProbe: false });
  const diag = gw.getDiagnostics({ logLimit: 10, asrLimit: 5 });
  assert.equal(diag.ok, true);
  assert.ok(diag.audioFrontend);
  assert.ok(Array.isArray(diag.recentLogs));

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
              commands: [{ commandId: 'cmd_diag_99', action: 'get_diagnostics', payload: { logLimit: 10, asrLimit: 5 } }],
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

  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/logRing.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/e2eTelemetry.mjs'));
});

test('e2eTelemetry store summarizes P50/P90 series, byModel, byTtsProvider, and exposes /control/telemetry/e2e', async () => {
  const { createE2eTelemetryStore, recordGatewayE2eTurn } = await import('../src/e2eTelemetry.mjs');
  const store = createE2eTelemetryStore({ maxEntries: 20 });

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
    turnMetrics: { agentTtftMs: 920, agentTotalMs: 2100, ttsFirstMs: 340, ttsTotalMs: 1100, firstAudioAt: 7900, streamed: false, spokenSentences: 1, sentPackets: 12, toolCalls: 2, model: 'claude-sonnet' },
    nowImpl: () => 8900,
  });

  const summary = store.getSummary();
  assert.equal(summary.total, 2);
  assert.equal(summary.ok, 2);
  assert.equal(summary.streamedCount, 1);
  assert.equal(summary.toolTurnCount, 1);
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

  const gw = createStackChanGateway({ lanPresenceProbe: false, e2eTelemetry: store, controlToken: 'ctrl-tok' });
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
  } finally {
    await gw.stop();
  }
});
