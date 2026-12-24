'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};

const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { handleAppendMessage } = require('../src/functions/sessions');
const { handleToolTelemetry } = require('../src/functions/toolTelemetry');
const { buildMessageReasoningMeta, summarizeReasoningTelemetry } = require('../src/lib/superMasterReasoning');
const { FAILURE_KINDS, LATENCY_BOUNDS_MS, MAX_REPORT_BYTES } = require('../src/lib/toolTelemetry');
const { indexedTable } = require('./helpers/indexed-table');

const telemetry = {
  toolCalls: 2, toolFailures: 2, actionableToolFailures: 0, failureKinds: { not_found: 2, PRIVATE: 19 },
  toolBreakdown: [{ tool: 'read', calls: 2, failures: { not_found: 2, PRIVATE: 99 },
    latency: { buckets: [1, 0, 0, 1], totalMs: 440, maxMs: 400 }, args: 'PRIVATE_ARGS' },
  { tool: 'ghp_PRIVATE', calls: 1 }],
};
const timeAgo = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
const request = (query = '', memberId) => ({
  url: `http://localhost/api/tool-telemetry${query}`,
  headers: memberId ? { cookie: buildSessionCookie(signSessionToken(memberId)).split(';')[0] } : {},
});

function configure(t) {
  const env = {
    HUB_SESSION_SECRET: 'tool-telemetry-fixture-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'reader', role: 'member', allowedHosts: ['a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ a: 'fixture-a-token' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
}

test('runtime and SWA agree on the wire schema; reasoning checks use actionable failures and preserve legacy counts', async () => {
  const { TOOL_FAILURE_KINDS, TOOL_LATENCY_BOUNDS_MS } = await import('../../adapters/shared/tool-telemetry.mjs');
  assert.deepEqual(FAILURE_KINDS, TOOL_FAILURE_KINDS);
  assert.deepEqual(LATENCY_BOUNDS_MS, TOOL_LATENCY_BOUNDS_MS);
  const meta = buildMessageReasoningMeta({ turnTelemetry: { ...telemetry, effectiveEffort: 'low' } });
  assert.equal(meta.toolFailures, 2);
  assert.equal(meta.toolCalls, 2);
  assert.deepEqual(meta.failureKinds, { not_found: 2 });
  assert.equal(meta.actionableToolFailures, 0);
  assert.equal(meta.toolBreakdownTruncated, true);
  assert.doesNotMatch(JSON.stringify(meta), /PRIVATE/);
  const summarize = (reasoningMeta) => summarizeReasoningTelemetry([{ role: 'assistant', reasoningMeta }]);
  assert.equal(summarize(meta).underProvisionedCount, 0);
  assert.equal(summarize({ responseEvidence: { source: 'primary-assistant-response', effort: 'low' }, toolFailures: 2 }).underProvisionedCount, 1);
});

test('host append through metrics read preserves text-turn metadata and enforces host, room and hidden workspace ACLs', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  t.mock.method(store, 'listMessagePage', () => assert.fail('Metrics must not load message bodies.'));
  configure(t);
  await store.saveAgentNode({ agentId: 'a', allowedMembers: ['reader'], hiddenWorkspaces: { reader: ['secret'] } });
  await store.createSession({ sessionId: 'public', memberId: 'owner', hostId: 'a', workspaceId: 'repo' });
  await store.createSession({ sessionId: 'private', memberId: 'owner', hostId: 'a', workspaceId: 'secret' });
  await store.createSession({ sessionId: 'room', memberId: 'owner', kind: 'room', participants: ['a', 'b'] });
  const append = await handleAppendMessage({
    params: { sessionId: 'public' }, headers: { authorization: 'Bearer fixture-a-token', 'x-hub-host-id': 'a' },
    json: async () => ({ turnId: 'turn1', role: 'assistant', content: 'Normal text plus tools', turnTelemetry: telemetry }),
  });
  assert.equal(append.status, 201);
  assert.equal(append.jsonBody.message.reasoningMeta.toolBreakdown[0].calls, 2);
  const timeout = buildMessageReasoningMeta({ turnTelemetry: {
    toolFailures: 1, actionableToolFailures: 1, failureKinds: { timeout: 1 },
    toolBreakdown: [{ tool: 'fetch', calls: 1, failures: { timeout: 1 },
      latency: { buckets: [0, 0, 0, 0, 0, 0, 1], totalMs: 3200, maxMs: 3200 } }],
  } });
  for (const [id, host, age, hidden] of [
    ['public', 'a', 30, false], ['public', 'a', 1, true], ['public', 'b', 1, false],
    ['public', 'a', 169, false], ['private', 'a', 1, false], ['room', 'b', 1, false],
  ]) {
    await store.appendMessage(id, { role: 'assistant', senderHostId: host, content: 'PRIVATE_CONTENT',
      createdAt: timeAgo(age), hidden, reasoningMeta: timeout });
  }
  assert.equal((await handleToolTelemetry(request())).status, 401);
  for (const query of ['?sessionId=private', '?sessionId=room', '?hostId=b']) {
    assert.equal((await handleToolTelemetry(request(query, 'reader'))).status, 403);
  }
  assert.equal((await handleToolTelemetry(request('?windowHours=169', 'reader'))).status, 400);
  const today = await handleToolTelemetry(request('', 'reader'));
  assert.equal(today.status, 200);
  assert.equal(today.headers['Cache-Control'], 'no-store');
  assert.equal(today.jsonBody.windowHours, 24);
  assert.equal(today.jsonBody.totals.calls, 2);
  assert.equal(today.jsonBody.totals.notFoundFailures, 2);
  assert.equal(today.jsonBody.totals.avgMs, 220);
  assert.equal(today.jsonBody.totals.p95Ms, 400);
  assert.equal(today.jsonBody.totals.maxMs, 400);
  assert.deepEqual(today.jsonBody.topFailing, []);
  const week = (await handleToolTelemetry(request('?windowHours=168&sessionId=public&hostId=a', 'reader'))).jsonBody;
  assert.equal(week.totals.calls, 3);
  assert.equal(week.totals.actionableFailureRate, 0.3333);
  assert.equal(week.totals.failureKindRates.not_found, 0.6667);
  assert.equal(week.topFailing[0].tool, 'fetch');
  assert.equal(week.topSlow[0].tool, 'fetch');
  assert.doesNotMatch(JSON.stringify(week), /PRIVATE|Normal text|public/);
  const owner = await handleToolTelemetry(request('?hostId=b', 'owner'));
  assert.equal(owner.jsonBody.totals.actionableFailures, 1, 'room attribution uses the authenticated sending host');
});

test('Azure scans only the bounded projection even when the assistant body spills to Blob', async (t) => {
  const sessions = new MemoryStore();
  await sessions.createSession({ sessionId: 'page', memberId: 'owner', hostId: 'a' });
  const { table, metrics } = indexedTable({ serverPageSize: 17 });
  let uploaded = 0;
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: sessions.getSession.bind(sessions),
    mutateSession: sessions.mutateSession.bind(sessions),
    messagesTable: table,
    blobContainer: { getBlockBlobClient: () => ({ uploadData: async () => { uploaded++; } }) },
  });
  const content = require('node:crypto').randomBytes(450000).toString('base64');
  await azure.appendMessage('page', { role: 'assistant', senderHostId: 'a', content,
    reasoningMeta: buildMessageReasoningMeta({ turnTelemetry: telemetry }) });
  assert.equal(uploaded, 1);
  for (let i = 0; i < 80; i++) await azure.appendMessage('page', { role: 'user', content: 'UNPROJECTED' });
  await azure.appendMessage('page', { role: 'assistant', senderHostId: 'a',
    reasoningMeta: buildMessageReasoningMeta({ turnTelemetry: telemetry }) });
  t.mock.method(azure, '_ensureInit', () => assert.fail('GET must not initialize storage.'));
  t.mock.method(azure, '_downloadJsonBlob', () => assert.fail('GET must not download blobs.'));
  metrics.reads.length = metrics.queries.length = metrics.rows = metrics.bytes = 0;
  const start = performance.now();
  const rows = await azure.listToolTelemetryMessages('page', 41);
  assert.equal(rows.length, 41);
  assert.equal(metrics.queries.length, 1);
  assert.equal(metrics.reads.length, 0);
  assert.equal(metrics.rows, 41);
  assert.doesNotMatch(JSON.stringify(rows), /UNPROJECTED|payload|PRIVATE/);
  assert.equal(rows.filter((row) => row.toolTelemetryHost === 'a').length, 1);
  const full = await azure.listToolTelemetryMessages('page', 100);
  assert.equal(full.filter((row) => row.toolTelemetryHost === 'a').length, 2, 'Blob-backed message keeps its safe table projection');
  assert.ok(metrics.bytes < 8 * 1024);
  t.diagnostic(`41-row projected tail: ${(performance.now() - start).toFixed(2)} ms on the in-memory Table double; zero Blob downloads`);
});

test('high-cardinality endpoint output remains under 32 KiB and reports the bounded scan', async (t) => {
  configure(t);
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  await store.createSession({ sessionId: 'many', memberId: 'owner', hostId: 'a' });
  for (let i = 0; i < 45; i++) {
    await store.appendMessage('many', { role: 'assistant', senderHostId: 'a', reasoningMeta: { toolBreakdown:
      Array.from({ length: 10 }, (_, j) => ({ tool: `tool_${i}_${j}_${'a'.repeat(48)}`, calls: 7,
        failures: Object.fromEntries(FAILURE_KINDS.map((kind) => [kind, 1])),
        latency: { buckets: [1], totalMs: 50, maxMs: 50 } })) } });
  }
  const result = await handleToolTelemetry(request('', 'owner'));
  assert.equal(result.status, 200);
  assert.equal(result.jsonBody.scannedMessages, 40);
  assert.equal(result.jsonBody.truncated, true);
  assert.ok(result.jsonBody.omittedTools > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(result.jsonBody)) <= MAX_REPORT_BYTES);
});

test('subagentToolBreakdown sanitizes without root tools, projects through Memory and Azure stores, and summarizes separately (#762)', async () => {
  const { sanitizeToolExecutionTelemetry, summarizeToolTelemetry } = require('../src/lib/toolTelemetry');
  const subagentOnly = sanitizeToolExecutionTelemetry({
    subagentToolBreakdown: [
      { tool: 'grep', calls: 4, failures: { timeout: 1 }, latency: { buckets: [0, 0, 0, 0, 1], totalMs: 900, maxMs: 900 } },
      { tool: 'ghp_SECRET', calls: 1 },
    ],
  }, 0);
  assert.equal(subagentOnly.toolBreakdown, undefined);
  assert.equal(subagentOnly.subagentToolBreakdown.length, 1);
  assert.equal(subagentOnly.subagentToolBreakdown[0].tool, 'grep');
  assert.equal(subagentOnly.subagentToolBreakdownTruncated, true);

  const mem = new MemoryStore();
  await mem.createSession({ sessionId: 'sub', memberId: 'owner', hostId: 'a' });
  await mem.appendMessage('sub', {
    role: 'assistant',
    senderHostId: 'a',
    content: 'Delegated work',
    reasoningMeta: buildMessageReasoningMeta({
      turnTelemetry: {
        subagentToolBreakdown: [
          { tool: 'grep', calls: 4, failures: { timeout: 1 }, latency: { buckets: [0, 0, 0, 0, 1], totalMs: 900, maxMs: 900 } },
        ],
        subagentToolBreakdownTruncated: true,
      },
    }),
  });
  const memRows = await mem.listToolTelemetryMessages('sub', 10);
  assert.equal(memRows[0].toolTelemetryJson, '[]');
  assert.equal(memRows[0].toolTelemetryPartial, false);
  assert.equal(memRows[0].subagentToolTelemetryPartial, true);
  const memSummary = summarizeToolTelemetry(memRows);
  assert.equal(memSummary.sampledTurns, 0);
  assert.equal(memSummary.subagent.sampledTurns, 1);
  assert.equal(memSummary.subagent.partialTurns, 1);
  assert.equal(memSummary.subagent.totals.calls, 4);
  assert.equal(memSummary.subagent.totals.actionableFailures, 1);
  assert.equal(memSummary.subagent.topFailing[0].tool, 'grep');
  assert.equal(memSummary.subagent.topSlow[0].p95Ms, 900);

  const sessions = new MemoryStore();
  await sessions.createSession({ sessionId: 'sub-az', memberId: 'owner', hostId: 'a' });
  const { table } = indexedTable({ serverPageSize: 10 });
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: sessions.getSession.bind(sessions),
    mutateSession: sessions.mutateSession.bind(sessions),
    messagesTable: table,
    blobContainer: { getBlockBlobClient: () => ({ uploadData: async () => {} }) },
  });
  await azure.appendMessage('sub-az', {
    role: 'assistant',
    senderHostId: 'a',
    content: 'Azure delegated work',
    reasoningMeta: buildMessageReasoningMeta({
      turnTelemetry: {
        toolBreakdown: [{ tool: 'read', calls: 2 }],
        subagentToolBreakdown: [{ tool: 'powershell', calls: 5, failures: { tool_error: 2 } }],
      },
    }),
  });
  const azRows = await azure.listToolTelemetryMessages('sub-az', 10);
  const azSummary = summarizeToolTelemetry(azRows);
  assert.equal(azSummary.totals.calls, 2);
  assert.equal(azSummary.subagent.sampledTurns, 1);
  assert.equal(azSummary.subagent.totals.calls, 5);
  assert.equal(azSummary.subagent.totals.actionableFailures, 2);
  assert.equal(azSummary.subagent.topFailing[0].tool, 'powershell');

  // Worst-case 40 root + 40 subagent tools across multiple turns must stay within MAX_REPORT_BYTES (32 KiB).
  const makeBatch = (prefix, offset, count) => Array.from({ length: count }, (_, i) => ({
    tool: `${prefix}_very_long_mcp_tool_name_${String(offset + i).padStart(2, '0')}`,
    calls: 100 - (offset + i),
    failures: { tool_error: (offset + i) % 5, timeout: (offset + i) % 3 },
    durations: { count: 10, totalMs: 5000, maxMs: 900, buckets: [2, 3, 2, 2, 1] },
  }));
  const heavy = summarizeToolTelemetry([
    { toolTelemetryJson: JSON.stringify(makeBatch('root', 0, 15)), subagentToolTelemetryJson: JSON.stringify(makeBatch('sub', 0, 15)) },
    { toolTelemetryJson: JSON.stringify(makeBatch('root', 15, 15)), subagentToolTelemetryJson: JSON.stringify(makeBatch('sub', 15, 15)) },
    { toolTelemetryJson: JSON.stringify(makeBatch('root', 30, 10)), subagentToolTelemetryJson: JSON.stringify(makeBatch('sub', 30, 10)) },
  ]);
  const heavyBody = { windowHours: 24, since: '2026-12-23T00:00:00.000Z', until: '2026-12-24T00:00:00.000Z', scannedSessions: 50, scannedMessages: 500, truncated: false, ...heavy };
  assert.ok(Buffer.byteLength(JSON.stringify(heavyBody)) <= MAX_REPORT_BYTES, '40+40 tool report must stay within MAX_REPORT_BYTES');
  assert.equal(heavy.tools.length + heavy.omittedTools, 40);
  assert.equal(heavy.subagent.tools.length + heavy.subagent.omittedTools, 40);
});
