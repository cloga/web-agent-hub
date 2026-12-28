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
const { PROJECT_COORDINATOR_ROLE } = require('../src/lib/protocol');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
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
    ['You exceeded your current quota, please check your plan and billing details', 'quota', 0],
    ['Monthly usage limit exceeded for workspace', 'quota', 0],
    ['HTTP 429: You exceeded your rate limit', 'rateLimit', 0],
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

test('buildTodayDigest classifies buildWorkOrderListSummary previews into items and folds non-empty quiet session replies regardless of messageCount', () => {
  const range = parseTodayRange('2026-12-28', 1, 480, Date.parse('2026-12-28T06:00:00Z'));
  const projectedOrder = buildWorkOrderListSummary({
    workOrderId: 'wo_proj_1',
    roomId: 'room_1',
    title: 'Projected summary order',
    status: 'completed',
    updatedAt: '2026-12-28T04:00:00.000Z',
    nodes: {
      'host-a': {
        hostId: 'host-a',
        status: 'completed',
        resultPreview: 'Shipped mobile digest view with 3 buckets.',
      },
    },
  });
  const targetSummaryOrder = buildWorkOrderListSummary({
    workOrderId: 'wo_proj_2',
    roomId: 'room_1',
    title: 'Target summary order',
    status: 'completed',
    updatedAt: '2026-12-28T03:00:00.000Z',
    targets: [{ hostId: 'host-a', status: 'completed', summary: 'Updated table index cleanly.' }],
  });

  const digest = buildTodayDigest({
    range,
    workOrders: [projectedOrder, targetSummaryOrder],
    sessions: [
      {
        sessionId: 's_patrol_named',
        title: 'Hourly Patrol',
        messageCount: 12,
        lastMessagePreview: 'HEARTBEAT_OK',
        updatedAt: '2026-12-28T05:00:00.000Z',
      },
      {
        sessionId: 's_named_no_preview',
        title: 'Active Design Thread',
        messageCount: 4,
        lastMessagePreview: '',
        updatedAt: '2026-12-28T02:00:00.000Z',
      },
    ],
  });

  assert.equal(digest.items.some((x) => x.workOrderId === 'wo_proj_1' && x.summary.includes('Shipped mobile digest view')), true);
  assert.equal(digest.items.some((x) => x.workOrderId === 'wo_proj_2' && x.summary.includes('Updated table index')), true);
  assert.equal(digest.items.some((x) => x.sessionId === 's_named_no_preview'), true);
  assert.equal(digest.items.some((x) => x.sessionId === 's_patrol_named'), false);
  assert.equal(digest.quiet.some((x) => x.sessionId === 's_patrol_named'), true);
});

test('GET /api/today isolates cross-member Super Master, forbidden-host nodes, hidden-workspace work orders, internal verifiers, and includes PROJECT_COORDINATOR_ROLE', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  configureAuth(t);

  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['alice'], hiddenWorkspaces: { alice: ['secret-ws'] } });
  await store.saveAgentNode({ agentId: 'host-b', allowedMembers: ['owner'] });

  const todayDate = parseTodayRange(undefined, 1, 480, Date.now()).date;

  // 1. Owner's Super Master session on shared host-a must NEVER leak to alice
  await store.createSession({
    sessionId: 's_owner_sm', memberId: 'owner', hostId: 'host-a', isSuperMaster: true,
    title: 'Owner Chief',
  });
  await store.appendMessage('s_owner_sm', { role: 'assistant', content: 'SECRET_CHIEF_NOTE' });
  await store.createWorkOrder('s_owner_sm', {
    workOrderId: 'wo_owner_sm_only',
    roomId: 's_owner_sm',
    title: 'Chief private order',
    targetHostIds: ['host-a'],
    status: 'failed',
    error: 'SECRET_CHIEF_WO_ERR',
  });

  // 2. Shared room with work orders targeting forbidden host via `nodes` / `configSnapshot.nodes` / `queuedDispatchSpec` or hidden workspace
  await store.createSession({
    sessionId: 'room_acl', memberId: 'owner', kind: 'room', participants: ['host-a'],
    title: 'ACL Room',
  });
  await store.createWorkOrder('room_acl', {
    workOrderId: 'wo_nodes_host_b',
    roomId: 'room_acl',
    title: 'Node host-b order',
    targetHostIds: ['host-a'],
    nodes: {
      'host-a': { hostId: 'host-a', workspaceId: 'public-ws', status: 'completed', resultPreview: 'ok' },
      'host-b': { hostId: 'host-b', workspaceId: 'ops', status: 'failed', error: 'SECRET_NODE_HOST_B' },
    },
    status: 'failed',
    error: 'SECRET_NODE_HOST_B',
  });
  await store.createWorkOrder('room_acl', {
    workOrderId: 'wo_hidden_ws',
    roomId: 'room_acl',
    title: 'Hidden workspace order',
    targetHostIds: ['host-a'],
    nodes: {
      'host-a': { hostId: 'host-a', workspaceId: 'secret-ws', status: 'failed', error: 'SECRET_HIDDEN_WS_WO' },
    },
    status: 'failed',
    error: 'SECRET_HIDDEN_WS_WO',
  });
  await store.createWorkOrder('room_acl', {
    workOrderId: 'wo_visible_public',
    roomId: 'room_acl',
    title: 'Public workspace order',
    targetHostIds: ['host-a'],
    nodes: {
      'host-a': { hostId: 'host-a', workspaceId: 'public-ws', status: 'completed', resultPreview: 'Finished public work' },
    },
    status: 'completed',
  });

  // 3. Owner's PROJECT_COORDINATOR_ROLE session with normal work order + internal verifier work order
  await store.createSession({
    sessionId: 's_proj_coord', memberId: 'owner', hostId: 'host-a', sessionRole: PROJECT_COORDINATOR_ROLE,
    title: 'Project Coordinator',
  });
  await store.createWorkOrder('s_proj_coord', {
    workOrderId: 'wo_proj_real',
    roomId: 's_proj_coord',
    title: 'Coordinator deliverable',
    targetHostIds: ['host-a'],
    nodes: { 'host-a': { hostId: 'host-a', workspaceId: 'public-ws', status: 'completed', resultPreview: 'Merged PR #77' } },
    status: 'completed',
  });
  await store.createWorkOrder('s_proj_coord', {
    workOrderId: 'sm_verify_internal_1',
    roomId: 's_proj_coord',
    title: 'Internal verifier record',
    targetHostIds: ['host-a'],
    status: 'failed',
    error: 'INTERNAL_VERIFIER_NOISE',
  });

  const aliceRes = await handleTodayDigest({
    url: `http://localhost/api/today?date=${todayDate}&days=1&tz=480`,
    headers: memberHeaders('alice'),
  });
  assert.equal(aliceRes.status, 200);
  const aliceSerialized = JSON.stringify(aliceRes.jsonBody);
  assert.doesNotMatch(aliceSerialized, /SECRET_CHIEF_NOTE|SECRET_CHIEF_WO_ERR|SECRET_NODE_HOST_B|SECRET_HIDDEN_WS_WO|INTERNAL_VERIFIER_NOISE/);
  assert.equal(aliceRes.jsonBody.items.some((x) => x.workOrderId === 'wo_visible_public'), true);

  const ownerRes = await handleTodayDigest({
    url: `http://localhost/api/today?date=${todayDate}&days=1&tz=480`,
    headers: memberHeaders('owner'),
  });
  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.jsonBody.items.some((x) => x.workOrderId === 'wo_proj_real'), true, 'PROJECT_COORDINATOR_ROLE orders must be included for owner');
  assert.equal(ownerRes.jsonBody.attention.some((x) => x.workOrderId === 'sm_verify_internal_1'), false, 'internal verifier work orders must be excluded');
  assert.equal(ownerRes.jsonBody.attention.some((x) => x.workOrderId === 'wo_hidden_ws'), true, 'owner still sees hidden-workspace work orders');
});
