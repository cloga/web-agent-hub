'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};

const { buildSessionCookie, sha256Hex, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const {
  TURN_RETENTION_MS,
  EVENT_RETENTION_MS,
  MAX_EVENT_BATCH,
  sanitizeTurnTelemetryRecord,
  sanitizeClientTelemetryEvents,
  buildTurnRecordFromMessage,
  recordCloudTurnTelemetry,
  buildTelemetrySummary,
  formatTelemetryExport,
} = require('../src/lib/turnTelemetryLedger');
const {
  handlePostTelemetryTurn,
  handlePostTelemetryEvents,
  handleGetTelemetrySummary,
  handleGetTelemetryExport,
} = require('../src/functions/telemetryLedger');

const NOW_MS = Date.parse('2026-12-24T02:00:00Z');

test('tool timing is preserved in direct and message-derived ledger entries without coercing missing samples', () => {
  const row = { tool: 'list_devices', calls: 2, failures: 1, totalMs: 60, maxMs: 50, avgMs: 30 };
  const toolSummary = { calls: 2, failures: 1, topTools: [{ ...row, args: 'PRIVATE' }] };
  assert.deepEqual(sanitizeTurnTelemetryRecord({ toolSummary }).toolSummary.topTools, [row]);
  assert.deepEqual(buildTurnRecordFromMessage({ body: { turnTelemetry: { toolSummary } } }).toolSummary.topTools, [row]);
  const derived = buildTurnRecordFromMessage({ message: { reasoningMeta: { toolBreakdown: [
    { tool: row.tool, calls: 2, failures: { timeout: 1 }, latency: { totalMs: 60, maxMs: 50 } },
  ] } } });
  assert.deepEqual(derived.toolSummary.topTools, [row]);
  const clean = sanitizeTurnTelemetryRecord({ toolSummary: { topTools: [
    { ...row, totalMs: '  ', maxMs: true, avgMs: -1 }, { tool: 'view', calls: 1, maxMs: 0, totalMs: 1e10 },
  ] } });
  assert.deepEqual(clean.toolSummary.topTools, [{ tool: row.tool, calls: 2, failures: 1 },
    { tool: 'view', calls: 1, failures: 0, maxMs: 0, totalMs: 86_400_000 }]);
});

function baseEnv(extra = {}) {
  return {
    HUB_SESSION_SECRET: 'turn-telemetry-fixture-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'reader', role: 'member', allowedHosts: ['host-a'] },
    ]),
    ...extra,
  };
}

function makeMemberReq({ url = 'http://localhost/api/telemetry/summary', memberId = '', body = undefined, headers = {}, env = baseEnv() } = {}) {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  process.env.HUB_SESSION_SECRET = env.HUB_SESSION_SECRET;
  try {
    const cookieHeader = memberId
      ? { cookie: buildSessionCookie(signSessionToken(memberId)).split(';')[0] }
      : {};
    return {
      url,
      headers: { ...cookieHeader, ...headers },
      async json() {
        if (body instanceof Error) throw body;
        return body;
      },
    };
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
  }
}

function createMockAzureStore() {
  const rows = new Map();
  let version = 0;
  const keyOf = (pk, rk) => `${pk}\u0000${rk}`;
  const table = {
    async upsertEntity(entity) {
      rows.set(keyOf(entity.partitionKey, entity.rowKey), { ...structuredClone(entity), etag: String(++version) });
    },
    async deleteEntity(pk, rk) {
      rows.delete(keyOf(pk, rk));
    },
    listEntities({ queryOptions } = {}) {
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(String(queryOptions?.filter || ''));
      const targetPk = pkMatch ? pkMatch[1] : null;
      const list = [...rows.values()].filter((r) => !targetPk || r.partitionKey === targetPk);
      return {
        async *[Symbol.asyncIterator]() {
          for (const row of list) yield structuredClone(row);
        },
      };
    },
  };
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.sessionsTable = table;
  return store;
}

test('model routing uses applied effort across message, cloud and beacon paths without reviving rejected requests', async () => {
  const { buildMessageReasoningMeta } = require('../src/lib/superMasterReasoning');
  const { routingStats } = require('../src/lib/quickSummaryStats');
  const { buildTurnTelemetryPayload } = await import('../../adapters/shared/bridge/telemetry.mjs');
  const applied = { configuredEffort: 'low', requestedEffort: 'none' };
  const rejected = { requestedEffort: 'high', effortFallback: true };
  const meta = buildMessageReasoningMeta({ turnTelemetry: applied });
  assert.equal(meta.effectiveEffort, 'low');
  assert.equal(buildMessageReasoningMeta({ turnTelemetry: rejected }).effectiveEffort, 'auto');
  const record = (turnTelemetry, reasoningMeta) => buildTurnRecordFromMessage({
    session: { sessionId: 's_effort', reasoningEffort: 'high' },
    body: { turnId: 't_effort', turnTelemetry }, message: { reasoningMeta },
  });
  const beacon = (turnTelemetry) => buildTurnTelemetryPayload({ turnTelemetry, reasoningEffort: 'none' });
  const turns = [record(applied), record({}, meta), record({}, applied), beacon(applied),
    record(rejected), beacon(rejected), record({ requestedEffort: 'medium' }), record({}),
    { configuredEffort: 'minimal' }, { reasoningEffort: 'invalid' }];
  assert.deepEqual(routingStats(turns, 24).reasoning,
    { low: 4, auto: 2, medium: 1, high: 1, minimal: 1, unknown: 1 });
  assert.equal(routingStats(turns, 24).fallback.effort, 2);
  assert.equal(record({ ...applied, effortFallback: true }).reasoningEffort, 'low');
  assert.equal(record({ ...applied, effectiveEffort: 'medium' }).reasoningEffort, 'medium');
});

test('sanitizeTurnTelemetryRecord strips prompts/replies/toolArgs/unknown fields and redacts secrets', () => {
  const clean = sanitizeTurnTelemetryRecord({
    traceId: 'tr_abc123',
    sessionId: 's_1',
    turnId: 't_1',
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    adapterVersion: '0.2.90',
    storageMode: 'relay',
    modelRequested: 'gpt-5',
    modelObserved: 'gpt-5-2026',
    reasoningEffort: 'high',
    agentMode: 'agent',
    finishReason: 'failed',
    errorKind: ['Bearer super-secret-token', 'api_key=abc123', 'alice@example.com', 'https://host.test/p' + '?si' + 'g=xyz'].join(' '),
    prompt: 'SECRET USER PROMPT MUST NOT PERSIST',
    reply: 'SECRET ASSISTANT REPLY MUST NOT PERSIST',
    content: 'SECRET CONTENT',
    toolArgs: { command: 'cat /etc/passwd' },
    unknownField: 'should-be-dropped',
    latencyBreakdown: { ttftMs: 420.4, totalMs: 2500, toolWaitMs: 900, unknownMs: 99 },
    tokenUsage: { inputTokens: 1000, cachedInputTokens: 1500, outputTokens: 250, contextLimit: 2000 },
    toolSummary: {
      calls: 4,
      failures: 1,
      failureKinds: { timeout: 1, invalid: -5 },
      loopDetections: 1,
      traceIncomplete: true,
      topTools: [
        { tool: 'read_file', calls: 3, failures: 0 },
        { tool: 'sk_live_secret_tool', calls: 1, failures: 1 },
      ],
    },
    promptConfigHash: 'a1b2c3d4e5f60708',
  }, NOW_MS);

  assert.equal(clean.adapterType, 'copilot-sdk');
  assert.equal(clean.storageMode, 'relay');
  assert.equal('prompt' in clean, false);
  assert.equal('reply' in clean, false);
  assert.equal('content' in clean, false);
  assert.equal('toolArgs' in clean, false);
  assert.equal('unknownField' in clean, false);
  const serialized = JSON.stringify(clean);
  assert.equal(serialized.includes('SECRET USER PROMPT'), false);
  assert.equal(serialized.includes('SECRET ASSISTANT REPLY'), false);
  assert.equal(serialized.includes('super-secret-token'), false);
  assert.equal(serialized.includes('alice@example.com'), false);
  assert.equal(serialized.includes('sig=xyz'), false);
  assert.equal(serialized.includes('sk_live_secret_tool'), false);
  assert.equal(clean.tokenUsage.cachedInputTokens, 1000);
  assert.equal(clean.tokenUsage.contextPct, 50);
  assert.equal(clean.toolSummary.topTools.length, 1);
  assert.equal(clean.toolSummary.topTools[0].tool, 'read_file');
});

test('sanitizeClientTelemetryEvents enforces batch cap, allowlisted types, and primitive sanitized meta', () => {
  const batch = Array.from({ length: MAX_EVENT_BATCH + 10 }, (_, i) => ({
    eventId: `ev_${i}`,
    type: i % 2 === 0 ? 'turn.stop_clicked' : 'approval.decided',
    turnId: `t_${i}`,
    meta: {
      waitMs: 1200,
      rejected: true,
      decision: 'rejected',
      prompt: 'MUST DROP',
      nested: { a: 1 },
      note: 'Bearer tok123 user@test.com',
    },
  }));
  batch[0].type = 'not.allowed.event';

  const sanitized = sanitizeClientTelemetryEvents(batch, NOW_MS);
  assert.equal(sanitized.length, MAX_EVENT_BATCH - 1);
  assert.equal(sanitized[0].type, 'approval.decided');
  assert.equal('prompt' in sanitized[0].meta, false);
  assert.equal('nested' in sanitized[0].meta, false);
  assert.equal(sanitized[0].meta.waitMs, 1200);
  assert.equal(sanitized[0].meta.rejected, true);
  assert.equal(sanitized[0].meta.note.includes('tok123'), false);
  assert.equal(sanitized[0].meta.note.includes('user@test.com'), false);
});

for (const [name, createStore] of [
  ['MemoryStore', () => new MemoryStore()],
  ['AzureStorageStore', () => createMockAzureStore()],
]) {
  test(`telemetry store parity [${name}]: append/list/filter and retention pruning`, async () => {
    const store = createStore();
    const oldTurnMs = NOW_MS - TURN_RETENTION_MS - 60000;
    const recentTurnMs = NOW_MS - 3600000;
    await store.appendTelemetryTurn({
      traceId: 'tr_old', sessionId: 's1', turnId: 't0', hostId: 'h1', adapterType: 'dsh', finishReason: 'completed',
      recordedAt: new Date(oldTurnMs).toISOString(),
    }, oldTurnMs);
    await store.appendTelemetryTurn({
      traceId: 'tr_1', sessionId: 's1', turnId: 't1', hostId: 'h1', adapterType: 'dsh', finishReason: 'completed',
      escalationMeta: { triggered: true, mode: 'automatic', fromModel: 'fast', toModel: 'strong', costTier: 'elevated',
        classifierMs: 0.012, reasons: ['architecture', 'private text'], rawUserUtterance: 'private text' },
      recordedAt: new Date(recentTurnMs).toISOString(),
    }, NOW_MS);
    await store.appendTelemetryTurn({
      traceId: 'tr_2', sessionId: 's2', turnId: 't2', hostId: 'h2', adapterType: 'copilot-sdk', finishReason: 'failed',
      recordedAt: new Date(NOW_MS - 60000).toISOString(),
    }, NOW_MS);

    const allTurns = await store.listTelemetryTurns({ windowHours: 24, now: NOW_MS });
    assert.deepEqual(allTurns.map((t) => t.traceId), ['tr_2', 'tr_1']);

    const filteredTurns = await store.listTelemetryTurns({ windowHours: 24, hostId: 'h1', adapterType: 'dsh', sessionId: 's1', now: NOW_MS });
    assert.deepEqual(filteredTurns.map((t) => t.traceId), ['tr_1']);
    assert.deepEqual(filteredTurns[0].escalationMeta.reasons, ['architecture']);
    assert.equal(filteredTurns[0].escalationMeta.classifierMs, 0.012);
    assert.doesNotMatch(JSON.stringify(filteredTurns), /private text|rawUserUtterance/);

    const oldEventMs = NOW_MS - EVENT_RETENTION_MS - 60000;
    await store.appendTelemetryEvents([{ eventId: 'ev_old', type: 'turn.stop_clicked', turnId: 't0', recordedAt: new Date(oldEventMs).toISOString() }], oldEventMs);
    await store.appendTelemetryEvents([
      { eventId: 'ev_1', type: 'turn.stop_clicked', turnId: 't1', recordedAt: new Date(NOW_MS - 120000).toISOString() },
      { eventId: 'ev_2', type: 'turn.steered', turnId: 't2', recordedAt: new Date(NOW_MS - 60000).toISOString() },
    ], NOW_MS);

    const allEvents = await store.listTelemetryEvents({ windowHours: 24, now: NOW_MS });
    assert.deepEqual(allEvents.map((e) => e.eventId), ['ev_2', 'ev_1']);

    const stopEvents = await store.listTelemetryEvents({ windowHours: 24, type: 'turn.stop_clicked', turnId: 't1', now: NOW_MS });
    assert.deepEqual(stopEvents.map((e) => e.eventId), ['ev_1']);
  });
}

test('buildTelemetrySummary computes latency percentiles, token cacheHitRate, friction, and failureClusters', () => {
  const turns = [
    sanitizeTurnTelemetryRecord({
      traceId: 'tr_1', turnId: 't1', adapterType: 'dsh', storageMode: 'cloud', modelObserved: 'gpt-5',
      finishReason: 'completed',
      latencyBreakdown: { ttftMs: 400, totalMs: 2000, toolWaitMs: 500, approvalWaitMs: 100, generationMs: 1000 },
      tokenUsage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200, reasoningTokens: 50, contextPct: 25 },
      toolSummary: { calls: 3, failures: 0, loopDetections: 0, traceIncomplete: false },
      compactionCount: 1,
    }, NOW_MS),
    sanitizeTurnTelemetryRecord({
      traceId: 'tr_2', turnId: 't2', adapterType: 'copilot-sdk', storageMode: 'relay', modelObserved: 'claude-sonnet',
      finishReason: 'failed', errorKind: 'rate_limit',
      latencyBreakdown: { ttftMs: 1200, totalMs: 6000, toolWaitMs: 2500, approvalWaitMs: 300, generationMs: 2000 },
      tokenUsage: { inputTokens: 3000, cachedInputTokens: 600, outputTokens: 100, reasoningTokens: 20, contextPct: 75 },
      toolSummary: { calls: 5, failures: 2, failureKinds: { rate_limit: 2 }, loopDetections: 1, traceIncomplete: true },
    }, NOW_MS),
  ];
  const events = sanitizeClientTelemetryEvents([
    { eventId: 'e1', type: 'turn.stop_clicked', turnId: 't2' },
    { eventId: 'e2', type: 'approval.decided', turnId: 't1', meta: { decision: 'approved', waitMs: 500 } },
    { eventId: 'e3', type: 'approval.decided', turnId: 't2', meta: { decision: 'rejected', waitMs: 1500 } },
    { eventId: 'e4', type: 'reply.copied', turnId: 't1' },
    { eventId: 'e5', type: 'client.error', turnId: 't2' },
  ], NOW_MS);

  const summary = buildTelemetrySummary(turns, events, { windowHours: 24, now: NOW_MS });
  assert.equal(summary.turns.total, 2);
  assert.equal(summary.turns.completionRate, 0.5);
  assert.equal(summary.turns.latency.ttftP50Ms, 400);
  assert.equal(summary.turns.latency.ttftP95Ms, 1200);
  assert.equal(summary.turns.latency.avgTtftMs, 800);
  assert.equal(summary.turns.tokens.inputTokens, 4000);
  assert.equal(summary.turns.tokens.cachedInputTokens, 1000);
  assert.equal(summary.turns.tokens.cacheHitRate, 0.25);
  assert.equal(summary.turns.tokens.avgContextPct, 50);
  assert.equal(summary.turns.tokens.compactionCount, 1);
  assert.equal(summary.turns.tools.totalCalls, 8);
  assert.equal(summary.turns.tools.totalFailures, 2);
  assert.equal(summary.turns.tools.loopDetections, 1);
  assert.equal(summary.turns.tools.traceIncompleteTurns, 1);
  assert.equal(summary.friction.stopClicked, 1);
  assert.equal(summary.friction.stopRate, 0.5);
  assert.equal(summary.friction.approvalDecided, 2);
  assert.equal(summary.friction.approvalRejected, 1);
  assert.equal(summary.friction.approvalRejectRate, 0.5);
  assert.equal(summary.friction.avgApprovalWaitMs, 1000);
  assert.equal(summary.friction.replyCopied, 1);
  assert.equal(summary.friction.clientErrors, 1);
  assert.equal(summary.failureClusters.length, 1);
  assert.equal(summary.failureClusters[0].signature, 'copilot-sdk|claude-sonnet|failed|rate_limit');
  assert.deepEqual(summary.failureClusters[0].sampleTraceIds, ['tr_2']);
});

test('formatTelemetryExport outputs valid JSONL and OTLP resourceSpans with gen_ai attributes', () => {
  const turns = [sanitizeTurnTelemetryRecord({
    traceId: 'tr_otel_1', sessionId: 's_otel', turnId: 't_otel', hostId: 'h1', adapterType: 'dsh',
    storageMode: 'cloud', modelRequested: 'gpt-5', modelObserved: 'gpt-5-2026', finishReason: 'completed',
    latencyBreakdown: { ttftMs: 300, totalMs: 1500 },
    tokenUsage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 120 },
  }, NOW_MS)];
  const events = sanitizeClientTelemetryEvents([
    { eventId: 'ev_otel_1', type: 'reply.copied', traceId: 'tr_otel_1', turnId: 't_otel' },
  ], NOW_MS);

  const jsonl = formatTelemetryExport(turns, events, 'jsonl');
  const parsedLines = jsonl.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(parsedLines.length, 2);
  assert.equal(parsedLines[0].kind, 'turn');
  assert.equal(parsedLines[1].kind, 'event');

  const otel = formatTelemetryExport(turns, events, 'otel');
  assert.equal(Array.isArray(otel.resourceSpans), true);
  const span = otel.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.name, 'invoke_agent');
  const attrs = Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue ?? a.value.intValue]));
  assert.equal(attrs['gen_ai.conversation.id'], 's_otel');
  assert.equal(attrs['gen_ai.operation.name'], 'invoke_agent');
  assert.equal(attrs['gen_ai.request.model'], 'gpt-5');
  assert.equal(attrs['gen_ai.response.model'], 'gpt-5-2026');
  assert.equal(attrs['gen_ai.usage.input_tokens'], '500');
  assert.equal(attrs['gen_ai.usage.output_tokens'], '120');
  assert.equal(attrs['gen_ai.usage.cache_read.input_tokens'], '200');
  assert.equal(attrs['hub.adapter.type'], 'dsh');
  assert.equal(attrs['hub.storage.mode'], 'cloud');
  assert.equal(attrs['hub.finish.reason'], 'completed');
  assert.equal(span.events.length, 1);
  assert.equal(span.events[0].name, 'gen_ai.evaluation.result');
});

test('HTTP handlers enforce host/member/owner auth, validation, and export content types', async () => {
  const store = new MemoryStore();
  const env = baseEnv();
  const rawHostToken = 'host-secret-token-123';
  await store.saveAgentNode({
    agentId: 'host-a',
    displayName: 'Host A',
    adapterType: 'dsh',
    tokenHash: `sha256:${sha256Hex(rawHostToken)}`,
  });

  // Unauthenticated rejected
  const unauthTurn = await handlePostTelemetryTurn(makeMemberReq({ body: {}, env }), { store, env, now: NOW_MS });
  assert.equal(unauthTurn.status, 401);

  // Host-authenticated POST /api/telemetry/turn
  const hostTurn = await handlePostTelemetryTurn(makeMemberReq({
    url: 'http://localhost/api/telemetry/turn',
    headers: { 'x-hub-host-id': 'host-a', authorization: `Bearer ${rawHostToken}` },
    body: {
      traceId: 'tr_host_1',
      sessionId: 's_host',
      turnId: 't_host_1',
      hostId: 'spoofed-host',
      adapterType: 'dsh',
      storageMode: 'relay',
      finishReason: 'completed',
      prompt: 'NEVER SAVE',
    },
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(hostTurn.status, 200);
  assert.equal(hostTurn.jsonBody.traceId, 'tr_host_1');

  const storedTurns = await store.listTelemetryTurns({ windowHours: 24, now: NOW_MS });
  assert.equal(storedTurns.length, 1);
  assert.equal(storedTurns[0].hostId, 'host-a');

  // Member-authenticated POST /api/telemetry/events
  const evUnauth = await handlePostTelemetryEvents(makeMemberReq({ body: { events: [] }, env }), { store, env, now: NOW_MS });
  assert.equal(evUnauth.status, 401);

  const evOk = await handlePostTelemetryEvents(makeMemberReq({
    url: 'http://localhost/api/telemetry/events',
    memberId: 'reader',
    body: { events: [{ type: 'turn.stop_clicked', traceId: 'tr_host_1', hostId: 'host-a', adapterType: 'dsh' }] },
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(evOk.status, 200);
  assert.equal(evOk.jsonBody.accepted, 1);

  // GET /api/telemetry/summary validation & response
  const badSummary = await handleGetTelemetrySummary(makeMemberReq({
    url: 'http://localhost/api/telemetry/summary?windowHours=999',
    memberId: 'reader',
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(badSummary.status, 400);

  const okSummary = await handleGetTelemetrySummary(makeMemberReq({
    url: 'http://localhost/api/telemetry/summary?windowHours=24&hostId=host-a&adapterType=dsh',
    memberId: 'reader',
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(okSummary.status, 200);
  assert.equal(okSummary.jsonBody.turns.total, 1);
  assert.equal(okSummary.jsonBody.friction.stopClicked, 1);

  // GET /api/telemetry/export requires owner
  const nonOwnerExport = await handleGetTelemetryExport(makeMemberReq({
    url: 'http://localhost/api/telemetry/export?format=jsonl',
    memberId: 'reader',
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(nonOwnerExport.status, 403);

  const jsonlExport = await handleGetTelemetryExport(makeMemberReq({
    url: 'http://localhost/api/telemetry/export?format=jsonl&windowHours=24',
    memberId: 'owner',
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(jsonlExport.status, 200);
  assert.match(jsonlExport.headers['Content-Type'], /application\/x-ndjson/);
  assert.equal(jsonlExport.body.trim().split('\n').length, 2);

  const otelExport = await handleGetTelemetryExport(makeMemberReq({
    url: 'http://localhost/api/telemetry/export?format=otel&windowHours=24',
    memberId: 'owner',
    env,
  }), { store, env, now: NOW_MS });
  assert.equal(otelExport.status, 200);
  assert.match(otelExport.headers['Content-Type'], /application\/json/);
  assert.equal(otelExport.jsonBody.resourceSpans[0].scopeSpans[0].spans.length, 1);
});

test('recordCloudTurnTelemetry records sanitized cloud turn metadata without persisting message content', async () => {
  const store = new MemoryStore();
  const saved = await recordCloudTurnTelemetry(store, {
    body: {
      turnId: 't_cloud_99',
      requestedModel: 'gpt-5',
      effectiveModel: 'gpt-5-2026',
      content: 'CONFIDENTIAL ASSISTANT MESSAGE',
      turnTelemetry: { ttftMs: 550, toolCalls: 2, toolFailures: 1, errorKind: 'timeout' },
    },
    entry: { role: 'assistant', status: 'failed', content: 'CONFIDENTIAL ASSISTANT MESSAGE' },
    message: { turnId: 't_cloud_99', status: 'failed', createdAt: new Date(NOW_MS).toISOString() },
    session: { sessionId: 's_cloud', hostId: 'host-c', agentType: 'copilot-cli' },
    hostId: 'host-c',
    durationMs: 4200,
    failurePhase: 'mid_turn',
    now: NOW_MS,
  });

  assert.equal(saved.storageMode, 'cloud');
  assert.equal(saved.adapterType, 'copilot-sdk');
  assert.equal(saved.finishReason, 'failed');
  assert.equal(saved.latencyBreakdown.totalMs, 4200);
  assert.equal(JSON.stringify(saved).includes('CONFIDENTIAL ASSISTANT MESSAGE'), false);

  const fromRecord = buildTurnRecordFromMessage({ body: { turnId: 't_2', timedOut: true }, session: { sessionId: 's2' }, now: NOW_MS });
  assert.equal(fromRecord.finishReason, 'timed_out');
});

test('buildTurnRecordFromMessage and buildTelemetrySummary preserve granular timeout errorKind clusters', () => {
  const toolStall = buildTurnRecordFromMessage({
    body: { turnId: 't_tool_stall', timedOut: true, errorKind: 'TURN_TOOL_STALL_TIMEOUT', requestedModel: 'gpt-5' },
    session: { sessionId: 's_1', hostId: 'h1', agentType: 'dsh' },
    failurePhase: 'mid_turn',
    now: NOW_MS,
  });
  const idleTimeout = buildTurnRecordFromMessage({
    body: { turnId: 't_idle', timedOut: true, errorCode: 'TURN_IDLE_TIMEOUT', requestedModel: 'gpt-5' },
    session: { sessionId: 's_1', hostId: 'h1', agentType: 'dsh' },
    failurePhase: 'mid_turn',
    now: NOW_MS,
  });
  const genericTimeout = buildTurnRecordFromMessage({
    body: { turnId: 't_generic', timedOut: true, requestedModel: 'gpt-5' },
    session: { sessionId: 's_1', hostId: 'h1', agentType: 'dsh' },
    failurePhase: 'mid_turn',
    now: NOW_MS,
  });

  assert.equal(toolStall.finishReason, 'timed_out');
  assert.equal(toolStall.errorKind, 'TURN_TOOL_STALL_TIMEOUT');
  assert.equal(idleTimeout.errorKind, 'TURN_IDLE_TIMEOUT');
  assert.equal(genericTimeout.errorKind, 'timeout');

  const summary = buildTelemetrySummary([toolStall, idleTimeout, genericTimeout], [], { windowHours: 24, now: NOW_MS });
  const signatures = summary.failureClusters.map((c) => c.signature).sort();
  assert.deepEqual(signatures, [
    'dsh|gpt-5|timed_out|TURN_IDLE_TIMEOUT',
    'dsh|gpt-5|timed_out|TURN_TOOL_STALL_TIMEOUT',
    'dsh|gpt-5|timed_out|timeout',
  ]);
});

test('turn telemetry ledger records, aggregates, and exports session journalBytes without extra overhead', () => {
  const mb = 1024 * 1024;
  const small = buildTurnRecordFromMessage({
    body: { turnId: 't_j1', journalBytes: 12 * mb, turnTelemetry: { ttftMs: 400 } },
    session: { sessionId: 's_j1', hostId: 'h1', agentType: 'copilot-cli' },
    now: NOW_MS,
  });
  const fromSession = buildTurnRecordFromMessage({
    body: { turnId: 't_j2', turnTelemetry: { ttftMs: 1200 } },
    session: { sessionId: 's_j2', hostId: 'h1', agentType: 'copilot-cli', journalBytes: 270 * mb },
    now: NOW_MS,
  });
  const missing = sanitizeTurnTelemetryRecord({ turnId: 't_j3', journalBytes: -5 }, NOW_MS);

  assert.equal(small.journalBytes, 12 * mb);
  assert.equal(fromSession.journalBytes, 270 * mb);
  assert.equal(missing.journalBytes, null);

  const summary = buildTelemetrySummary([small, fromSession, missing], [], { windowHours: 24, now: NOW_MS });
  assert.equal(summary.turns.journal.samples, 2);
  assert.equal(summary.turns.journal.avgBytes, 141 * mb);
  assert.equal(summary.turns.journal.p95Bytes, 270 * mb);
  assert.equal(summary.turns.journal.maxBytes, 270 * mb);
  assert.equal(summary.turns.journal.over250MbTurns, 1);

  const otel = formatTelemetryExport([fromSession], [], 'otel');
  const attrs = otel.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const jbAttr = attrs.find((a) => a.key === 'hub.session.journal_bytes');
  assert.deepEqual(jbAttr, { key: 'hub.session.journal_bytes', value: { intValue: String(270 * mb) } });
});
