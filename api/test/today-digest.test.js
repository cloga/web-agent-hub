'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {}, timer() {} } };
  return originalLoad.apply(this, arguments);
};

const {
  parseTodayRange,
  gist,
  readFailure,
  isQuietReply,
  buildTodayDigest,
} = require('../src/lib/todayDigest');
const { handleTodayDigest } = require('../src/functions/today');
const { handlePostMessage } = require('../src/functions/sessions');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { sanitizeClientMessageId } = require('../src/lib/cloudAgentSanitizers');
const { indexedTable } = require('./helpers/indexed-table');

function configureAuth(t) {
  const env = {
    HUB_SESSION_SECRET: 'today-digest-test-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'alice', displayName: 'Alice', role: 'member', allowedHosts: ['host-a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-a': 'tok-a', 'host-b': 'tok-b' }),
  };
  for (const [key, val] of Object.entries(env)) {
    const prev = process.env[key];
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
    process.env[key] = val;
  }
}

function memberHeaders(memberId) {
  if (!memberId) return {};
  return { cookie: buildSessionCookie(signSessionToken(memberId)).split(';')[0] };
}

test('parseTodayRange computes client wall-clock boundaries across timezones and multi-day windows', () => {
  // 2026-12-28 in UTC+8 (tz=480): 2026-12-27T16:00:00Z .. 2026-12-28T16:00:00Z
  const cst = parseTodayRange('2026-12-28', 1, 480, Date.parse('2026-12-28T03:00:00Z'));
  assert.equal(cst.date, '2026-12-28');
  assert.equal(cst.days, 1);
  assert.equal(new Date(cst.from).toISOString(), '2026-12-27T16:00:00.000Z');
  assert.equal(new Date(cst.to).toISOString(), '2026-12-28T16:00:00.000Z');

  // 7-day window in UTC-5 (tz=-300)
  const est = parseTodayRange('2026-12-28', 7, -300, Date.parse('2026-12-28T12:00:00Z'));
  assert.equal(est.days, 7);
  assert.equal(new Date(est.from).toISOString(), '2026-12-22T05:00:00.000Z');
  assert.equal(new Date(est.to).toISOString(), '2026-12-29T05:00:00.000Z');

  // Clamping days to 1..31 and auto-resolving default date in client timezone
  const auto = parseTodayRange(undefined, 99, 480, Date.parse('2026-12-27T17:30:00Z'));
  assert.equal(auto.date, '2026-12-28', '17:30 UTC is already Dec 28 in UTC+8');
  assert.equal(auto.days, 31);

  assert.throws(() => parseTodayRange('2026-02-30', 1, 0), RangeError);
  assert.throws(() => parseTodayRange('not-a-date', 1, 0), RangeError);
});

test('gist strips markdown, duplicate titles, Chinese/English spoken fillers, lead-in colons, and self-corrections', () => {
  assert.equal(
    gist('# PR #42\n\n- **Merged** [fix auth](https://example.com/pr/42) cleanly.', 'PR #42'),
    'Merged fix auth cleanly.',
  );
  assert.equal(
    gist('好的：先说结论：修复了 3 个移动端布局问题。'),
    '修复了 3 个移动端布局问题。',
  );
  assert.equal(
    gist('Heads up: Quick update: Shipped the new digest endpoint.'),
    'Shipped the new digest endpoint.',
  );
  assert.equal(
    gist('以下是本次改动：\n新增了 Today 摘要视图。'),
    '新增了 Today 摘要视图。',
  );
  assert.equal(
    gist('I checked nginx — wait, actually the TLS cert expired on host-b.'),
    'the TLS cert expired on host-b.',
  );
  const longText = 'A'.repeat(260);
  const clipped = gist(longText, '', 80);
  assert.ok(clipped.length <= 80 && clipped.endsWith('…'));
});

test('readFailure classifies all 5 error kinds, extracts retries, and cleans human-readable reason', () => {
  const cases = [
    ['Error: insufficient_quota exceeded on billing plan (after 2 retries)', 'quota', 2],
    ['HTTP 429 Too Many Requests: rate_limit_exceeded after 3 retries', 'rateLimit', 3],
    ['APIError: 401 Unauthorized - invalid token (重试 1 次)', 'auth', 1],
    ['FetchError: ECONNRESET socket hang up, attempt 4/5', 'network', 4],
    ['529 Service Overloaded: upstream capacity full', 'overloaded', 0],
    ['SyntaxError: unexpected token in config.json', '', 0],
  ];
  for (const [input, expectedKind, expectedRetries] of cases) {
    const out = readFailure(input);
    assert.equal(out.kind, expectedKind, input);
    assert.equal(out.retries, expectedRetries, input);
    assert.ok(out.reason.length > 0 && !out.reason.startsWith('Error:'), input);
  }
});

test('isQuietReply distinguishes quiet heartbeats/no-ops from real summaries', () => {
  for (const quiet of ['', '   ', 'HEARTBEAT_OK', '[HEARTBEAT_OK]', '(no output)', 'NO_ACTION', 'SKIPPED', '无需操作']) {
    assert.equal(isQuietReply(quiet), true, `expected quiet: ${JSON.stringify(quiet)}`);
  }
  for (const real of ['Deployed release v1.4', 'Fixed 2 failing tests', 'Waiting on L3 approval']) {
    assert.equal(isQuietReply(real), false, `expected substantive: ${JSON.stringify(real)}`);
  }
});

test('buildTodayDigest sorts 3 buckets + running newest-first and folds quiet patrols', () => {
  const range = parseTodayRange('2026-12-28', 1, 480, Date.parse('2026-12-28T06:00:00Z'));
  const digest = buildTodayDigest({
    range,
    approvals: [
      { id: 'apr_1', sessionId: 's_1', title: 'Approve L3 merge', summary: 'Needs owner sign-off', updatedAt: '2026-12-28T05:00:00Z' },
    ],
    workOrders: [
      {
        workOrderId: 'wo_fail',
        roomId: 'room_1',
        title: 'Deploy worker',
        status: 'failed',
        error: '429 rate limit exceeded after 3 retries',
        updatedAt: '2026-12-28T04:00:00Z',
      },
      {
        workOrderId: 'wo_ok_old',
        roomId: 'room_1',
        title: 'Morning task',
        status: 'completed',
        resultSummary: '好的：完成了数据库索引迁移。',
        updatedAt: '2026-12-28T01:00:00Z',
      },
      {
        workOrderId: 'wo_ok_new',
        roomId: 'room_1',
        title: 'Noon task',
        status: 'completed',
        resultSummary: 'Quick update: Shipped PWA notification gate.',
        updatedAt: '2026-12-28T03:00:00Z',
      },
      {
        workOrderId: 'wo_quiet',
        roomId: 'room_1',
        title: 'Patrol sweep',
        status: 'completed',
        resultSummary: 'HEARTBEAT_OK',
        updatedAt: '2026-12-28T02:00:00Z',
      },
      {
        workOrderId: 'wo_run',
        roomId: 'room_1',
        title: 'Live CI check',
        status: 'running',
        updatedAt: '2026-12-28T05:30:00Z',
      },
    ],
    sessions: [
      {
        sessionId: 's_chat',
        title: 'Design sync',
        lastMessagePreview: 'Heads up: Agreed on 3-bucket layout.',
        updatedAt: '2026-12-28T02:30:00Z',
      },
      {
        sessionId: 's_out_of_range',
        title: 'Yesterday chat',
        lastMessagePreview: 'Old stuff',
        updatedAt: '2026-12-26T01:00:00Z',
      },
    ],
  });

  assert.deepEqual(digest.attention.map((x) => x.id), ['apr_1', 'wo:room_1:wo_fail']);
  assert.equal(digest.attention[1].failure.kind, 'rateLimit');
  assert.equal(digest.attention[1].failure.retries, 3);
  assert.deepEqual(digest.items.map((x) => x.id), ['wo:room_1:wo_ok_new', 'session:s_chat', 'wo:room_1:wo_ok_old']);
  assert.equal(digest.items[0].summary, 'Shipped PWA notification gate.');
  assert.equal(digest.items[2].summary, '完成了数据库索引迁移。');
  assert.deepEqual(digest.quiet.map((x) => x.id), ['wo:room_1:wo_quiet']);
  assert.deepEqual(digest.running.map((x) => x.id), ['wo:room_1:wo_run']);
});

test('GET /api/today enforces member ACL isolation, parameter validation, and Cache-Control: no-store', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  configureAuth(t);

  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['alice'], hiddenWorkspaces: { alice: ['secret-ws'] } });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner'] });

  const todayDate = parseTodayRange(undefined, 1, 480, Date.now()).date;
  await store.createSession({
    sessionId: 's_alice_ok', memberId: 'alice', hostId: 'host-a', workspaceId: 'public-ws',
    title: 'Alice visible',
  });
  await store.appendMessage('s_alice_ok', { role: 'assistant', content: 'Fixed mobile drawer' });

  await store.createSession({
    sessionId: 's_alice_hidden_ws', memberId: 'owner', hostId: 'host-a', workspaceId: 'secret-ws',
    title: 'Secret workspace',
  });
  await store.appendMessage('s_alice_hidden_ws', { role: 'assistant', content: 'TOP_SECRET_WS' });

  await store.createSession({
    sessionId: 's_owner_host_b', memberId: 'owner', hostId: 'host-b', workspaceId: 'ops',
    title: 'Host B private',
  });
  await store.appendMessage('s_owner_host_b', { role: 'assistant', content: 'TOP_SECRET_HOST_B' });

  await store.createSession({
    sessionId: 'room_shared', memberId: 'owner', kind: 'room', participants: ['host-a'],
    title: 'Shared room',
  });
  await store.createWorkOrder('room_shared', {
    workOrderId: 'wo_visible',
    roomId: 'room_shared',
    title: 'Visible work order',
    targetHostIds: ['host-a'],
    status: 'failed',
    error: 'Network timeout after 2 retries',
  });
  await store.createWorkOrder('room_shared', {
    workOrderId: 'wo_forbidden_host',
    roomId: 'room_shared',
    title: 'Host B secret order',
    targetHostIds: ['host-b'],
    status: 'failed',
    error: 'TOP_SECRET_ORDER',
  });

  assert.equal((await handleTodayDigest({ url: 'http://localhost/api/today', headers: {} })).status, 401);
  assert.equal((await handleTodayDigest({ url: 'http://localhost/api/today?days=99', headers: memberHeaders('alice') })).status, 400);
  assert.equal((await handleTodayDigest({ url: 'http://localhost/api/today?date=2026-02-30', headers: memberHeaders('alice') })).status, 400);

  const res = await handleTodayDigest({
    url: `http://localhost/api/today?date=${todayDate}&days=1&tz=480`,
    headers: memberHeaders('alice'),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.jsonBody.ok, true);
  assert.equal(res.jsonBody.date, todayDate);
  assert.equal(res.jsonBody.days, 1);

  const serialized = JSON.stringify(res.jsonBody);
  assert.doesNotMatch(serialized, /TOP_SECRET_WS|TOP_SECRET_HOST_B|TOP_SECRET_ORDER/);
  assert.ok(res.jsonBody.items.some((i) => i.sessionId === 's_alice_ok'));
  assert.ok(res.jsonBody.attention.some((a) => a.workOrderId === 'wo_visible' && a.failure?.kind === 'network'));
  assert.equal(res.jsonBody.attention.some((a) => a.workOrderId === 'wo_forbidden_host'), false);
});

test('clientMessageId / optimisticId is sanitized, persisted, and echoed on user messages across MemoryStore and AzureStorageStore', async (t) => {
  assert.equal(sanitizeClientMessageId('opt_1735345600_ab12'), 'opt_1735345600_ab12');
  assert.equal(sanitizeClientMessageId('bad id with spaces!'), '');
  assert.equal(sanitizeClientMessageId('x'.repeat(81)), '');

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  configureAuth(t);

  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['alice'] });
  await store.createSession({ sessionId: 's_echo', memberId: 'alice', hostId: 'host-a', title: 'Echo test' });

  const postRes = await handlePostMessage({
    params: { sessionId: 's_echo' },
    headers: memberHeaders('alice'),
    json: async () => ({ content: 'hello world', clientMessageId: 'opt_1735345600_ab12' }),
  });
  assert.equal(postRes.status, 202);
  assert.equal(postRes.jsonBody.message.clientMessageId, 'opt_1735345600_ab12');
  assert.equal(postRes.jsonBody.message.optimisticId, 'opt_1735345600_ab12');

  const stored = await store.listMessages('s_echo', 10);
  const saved = stored.find((m) => m.messageId === postRes.jsonBody.message.messageId);
  assert.equal(saved.clientMessageId, 'opt_1735345600_ab12');
  assert.equal(saved.optimisticId, 'opt_1735345600_ab12');

  // Verify AzureStorageStore parity for clientMessageId / optimisticId
  const { table } = indexedTable({ serverPageSize: 10 });
  const azure = Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    getSession: store.getSession.bind(store),
    mutateSession: store.mutateSession.bind(store),
    messagesTable: table,
    blobContainer: { getBlockBlobClient: () => ({ uploadData: async () => {} }) },
  });
  const azureSaved = await azure.appendMessage('s_echo', {
    role: 'user',
    content: 'azure parity',
    optimisticId: 'opt_azure:1.2-3',
  });
  assert.equal(azureSaved.clientMessageId, 'opt_azure:1.2-3');
  assert.equal(azureSaved.optimisticId, 'opt_azure:1.2-3');

  // Invalid clientMessageId is dropped silently without failing persistence
  const invalidSaved = await store.appendMessage('s_echo', {
    role: 'user',
    content: 'bad id ignored',
    clientMessageId: '<script>alert(1)</script>',
  });
  assert.equal(invalidSaved.clientMessageId, undefined);
  assert.equal(invalidSaved.optimisticId, undefined);
});
