'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { indexedTable } = require('./helpers/indexed-table');
const { COLUMNS, aggregateDeliveryTargets } = require('../src/lib/deliveryBoard');
const { projectDeliveryBoardOrder } = require('../src/lib/deliveryBoardProjection');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { handleDeliveryBoard } = require('../src/functions/deliveryBoard');

const NOW = Date.parse('2026-12-16T12:00:00Z');
const at = (ms = 0) => new Date(NOW + ms).toISOString();
const REPO = 'cloga/example';
const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
const MEMBER = { memberId: 'reader_202', role: 'member' };
const OTHER = { memberId: 'other_202', role: 'member' };
const OWNER = { memberId: 'owner_202', role: 'owner' };
const who = (member) => buildSessionCookie(signSessionToken(member.memberId)).split(';')[0];
const url = 'http://localhost/api/super-master/delivery-board';
const pr = (number, repo = REPO) => ({ repo, prNumber: number, headSha: HEAD });
const merge = (number, extras = {}) => ({
  status: 'merged', ...pr(number), expectedBaseRef: 'main', mergeCommitSha: MERGE, mergedAt: at(-3_600_000), ...extras,
});
const step = (id, fields = {}) => ({
  roomId: 'room_202', workOrderId: id, status: 'running', title: id, createdAt: at(-7_200_000), updatedAt: at(-500),
  projectRepo: { repo: REPO }, targetHostId: 'open_host', ...fields,
});
const aggregate = (orders) => aggregateDeliveryTargets(orders.map((order) => ({ order: projectDeliveryBoardOrder(order) })), new Map(), NOW);
const call = (cookie, query = '') => handleDeliveryBoard(new Request(`${url}${query}`, { headers: cookie ? { cookie } : {} }),
  { error() {} });
const parse = (result) => {
  assert.equal(result.status, 200, JSON.stringify(result.jsonBody));
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.ok(Buffer.byteLength(result.body, 'utf8') <= 49_152);
  return JSON.parse(result.body);
};

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const env = { HUB_SESSION_SECRET: 'delivery-board-test-session-secret', HUB_MEMBERS_JSON: JSON.stringify([MEMBER, OTHER, OWNER]) };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  t.after(() => resetStoreForTest());
}

test('26 same-repo PRs coalesce by identity, with explicit goals, lineage and ambiguity scoped independently', () => {
  const orders = Array.from({ length: 26 }, (_, i) => [
    step(`dev_${i}`, { ...pr(i + 1), ...(i === 0 ? { issueNumber: 202, deliveryGoal: { id: 'delivery_202' } } : {}) }),
    step(`review_${i}`, { ...pr(i + 1), taskType: 'review', updatedAt: at(-i) }),
  ]).flat().concat([
    step('other_repo', { ...pr(1, 'other/project'), projectRepo: 'other/project',
      continuationOf: { roomId: 'room_202', workOrderId: 'dev_0' } }),
    step('ambiguous', { ...pr(2), deliveryEvidence: pr(3), continuationOf: { workOrderId: 'dev_1' } }),
    step('other_goal', { ...pr(2), issueNumber: 302, deliveryGoal: { id: 'milestone' } }),
    step('other_goal_sibling', { ...pr(2), deliveryGoal: { id: 'milestone' } }),
    step('issue_only_sibling', { issueNumber: 202 }),
    step('lineage_root', { ...pr(5), issueNumber: 205 }),
    step('lineage_a', { continuationOf: { workOrderId: 'lineage_root' } }),
    step('lineage_b', { pivotRoot: { workOrderId: 'lineage_root' }, continuationOf: { workOrderId: 'lineage_a' } }),
    step('empty_root'), step('empty_child', { continuationOf: { workOrderId: 'empty_root' } }),
  ]);
  assert.deepEqual(aggregate([...orders].reverse()), aggregate(orders));
  const cards = aggregate(orders).in_progress;
  assert.equal(cards.length, 29);
  const issue = cards.find((card) => card.issueNumber === 202);
  assert.equal(issue.workOrderCount, 3);
  assert.equal(issue.pullRequests[0].url, `https://github.com/${REPO}/pull/1`);
  assert.equal(cards.find((card) => card.issueNumber === 205).workOrderCount, 5);
  assert.equal(cards.find((card) => card.repo === 'other/project').workOrderCount, 1);
  assert.deepEqual(cards.find((card) => card.title === 'ambiguous').pullRequests.map(({ number }) => number), [2, 3]);
  assert.equal(cards.find((card) => card.title === 'ambiguous').workOrderCount, 1);
  assert.equal(cards.filter(({ pullRequestCount }) => !pullRequestCount).length, 1);
});

test('each persisted blocker outranks a running sibling and points to its own trigger and unblock action', () => {
  const variants = [
    [{ pendingHumanApproval: true }, 'human_approval', 'needsOwner'],
    [{ verificationPrecheck: { githubVerification: { ...pr(2), status: 'blocked', requiredFailure: true, runId: 509 } } },
      'required_ci_failure', 'hasAssignee'],
    [{ mergeState: { ...pr(3), status: 'failed', code: 'POLICY_BLOCKED', error: 'PR mergeStateStatus is DIRTY; refusing bypass.' } },
      'merge_conflict', 'hasAssignee'],
    [{ triageState: 'needs_lead_triage', verificationStatus: 'escalated', verificationAttempts: 2 }, 'critic_breaker', 'hasAssignee'],
    [{ verificationStatus: 'verifying', verificationDeadlineAt: at(-50), verificationLastProgressAt: at(-60) },
      'sla_stall', 'hasAssignee'],
  ];
  const { blocked, in_progress } = aggregate(variants.flatMap(([fields], i) => [
    step(`active_${i}`, { ...pr(i + 1) }),
    step(`gate_${i}`, { ...pr(i + 1), status: 'completed', ...fields }),
  ]).concat(step('stale_ci', { ...pr(7), verificationPrecheck: {
    githubVerification: { ...pr(7), headSha: 'c'.repeat(40), requiredFailure: true },
  } })));
  assert.equal(blocked.length, 5);
  for (const [i, [, code, responsibility]] of variants.entries()) {
    const card = blocked.find(({ pullRequests }) => pullRequests[0].number === i + 1);
    assert.equal(card.stage, 'blocked_decision');
    assert.equal(card.blocker.code, code);
    assert.equal(card.blocker.responsibility, responsibility);
    assert.equal(card.blocker.source.workOrderId, `gate_${i}`);
    assert.ok(card.blocker.nextAction);
  }
  assert.equal(blocked.find(({ blocker }) => blocker.code === 'required_ci_failure').pullRequests[0].ciUrl,
    `https://github.com/${REPO}/actions/runs/509`);
  assert.equal(in_progress[0].title, 'stale_ci');
});

test('only newer exact-head CI proof can clear a failed sibling gate', () => {
  const failed = step('failed_ci', { ...pr(1), status: 'completed', verificationPrecheck: {
    evaluatedAt: at(-100), githubVerification: { ...pr(1), status: 'blocked', requiredFailure: true },
  } });
  const pass = (headSha) => step('confirmed_rerun', { ...pr(1), headSha, status: 'completed', verificationPrecheck: {
    evaluatedAt: at(-50), githubVerification: { ...pr(1), headSha, status: 'passed', runId: 510 },
  } });
  assert.equal(aggregate([failed, pass('c'.repeat(40))]).blocked.length, 1);
  const rerun = aggregate([failed, pass(HEAD)]);
  assert.equal(rerun.blocked.length, 0);
  assert.equal(rerun.in_progress[0].stage, 'pr_waiting_review');
});

test('completion needs importance, recent delivery evidence, and the right deployment commit', () => {
  const orders = [
    step('merge_only', { status: 'completed', priority: 'P1', mergeState: merge(1), updatedAt: at(-100) }),
    step('deploy_goal', { status: 'completed', priority: 'P0', mergeState: merge(2), goalGate: { dod: { profile: 'cloud_deploy' } },
      releaseStatus: { stage: 'deployed', deployedCommit: HEAD, checkedAt: at(-100) } }),
    step('deploying', { status: 'completed', mergeState: merge(3), releaseStatus: { deployed: {
      status: 'unconfirmed', mergeCommitSha: MERGE, note: 'production_deployment_in_progress',
    } } }),
    step('deployed', { status: 'completed', userVisibleProductionChange: true, mergeState: merge(4), releaseStatus: {
      deployed: { status: 'confirmed', sha: 'c'.repeat(40), source: 'post_merge_production', comparison: 'ahead',
        mergeCommitSha: MERGE, verifiedAt: at(-500) },
    } }),
    step('old', { status: 'completed', priority: 'P0', mergeState: merge(5, { mergedAt: at(-8 * 86_400_000) }) }),
    step('low', { status: 'completed', priority: 'P2', mergeState: merge(6) }),
    step('other_branch', { status: 'completed', priority: 'P0', mergeState: merge(7, { expectedBaseRef: 'dev' }) }),
    step('concluded', { taskType: 'research', status: 'completed', key: true, verificationStatus: 'verified', verifiedAt: at(-750) }),
    step('intermediate_review', { taskType: 'review', status: 'completed', priority: 'P0',
      verificationStatus: 'verified', verifiedAt: at(-10), mergeState: merge(8) }),
    step('rerouted', { status: 'completed', priority: 'P0', supersededBy: { workOrderId: 'next' }, verificationStatus: 'verified' }),
    step('cancelled', { status: 'cancelled', priority: 'P0', pendingHumanApproval: true }),
    step('closed_not_merged', { status: 'completed', priority: 'P0', deliveryEvidence: { ...pr(9), state: 'closed' } }),
  ];
  const result = aggregate(orders);
  assert.deepEqual(result.important_completed.map(({ title, stage, evidenceAt }) => [title, stage, evidenceAt]), [
    ['deployed', 'deployed', at(-500)], ['concluded', 'concluded', at(-750)], ['merge_only', 'merged_pending_deploy', at(-3_600_000)],
  ]);
  assert.deepEqual(result.in_progress.map(({ title, stage }) => [title, stage]),
    [['deploy_goal', 'merged_pending_deploy'], ['deploying', 'merged_deploying']]);
  assert.equal(result.blocked.length, 0);
});

function azureFixture() {
  const sessions = indexedTable({ emptyPage: true, serverPageSize: 47 });
  const blobs = new Map();
  let blobReads = 0;
  const blobContainer = {
    getBlockBlobClient(key) {
      return {
        async uploadData(data) { blobs.set(key, Buffer.from(data)); },
        async downloadToBuffer() { blobReads++; throw new Error('Board must not download any Blob'); },
      };
    },
  };
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    _initialized: true, _ledgerRevision: 0, sessionsTable: sessions.table, hostsTable: indexedTable().table,
    authTable: indexedTable().table, blobContainer,
  });
  return { store, sessions, blobs, get blobReads() { return blobReads; } };
}

async function configure(store) {
  await store.saveAgentNode({ agentId: 'open_host', allowedMembers: [MEMBER.memberId, OTHER.memberId],
    hiddenWorkspaces: { [MEMBER.memberId]: ['private_ws'] } });
  await store.saveAgentNode({ agentId: 'private_host', allowedMembers: [OTHER.memberId] });
  for (const [sessionId, member] of [['room_202', MEMBER], ['private_room', OTHER]]) {
    await store.createSession({ sessionId, memberId: member.memberId, hostId: 'open_host',
      kind: 'room', participants: ['open_host'], projectRepo: { repo: REPO } });
  }
}

async function publishIssue(store, order, number, prNumbers) {
  const result = await store.saveWorkOrderIssueLink({
    roomId: order.roomId, workOrderId: order.workOrderId, sourceCreatedAt: order.createdAt,
    issue: { repo: REPO, number, key: `${REPO}#${number}` }, prNumbers,
  }, async () => true);
  assert.equal(result.link.issue.number, number);
}

test('Azure and Memory share persisted Issue links and current ACL; revoked cursors cannot disclose old cards', async (t) => {
  setup(t);
  const azure = azureFixture();
  const results = [];
  for (const store of [new MemoryStore(), azure.store]) {
    resetStoreForTest(store);
    await configure(store);
    for (let i = 0; i < 13; i++) {
      await store.createWorkOrder('room_202', step(`visible_${i}`, { ...pr(i + 1), ...(i === 2 ? {
        targets: [{ hostId: 'open_host', workspaceId: 'private_ws' }],
      } : {}) }));
    }
    const linked = await store.createWorkOrder('room_202', step('linked'));
    await publishIssue(store, linked, 202, [1]);
    await store.createWorkOrder('room_202', step('hidden_target', { ...pr(1), targetHostId: 'private_host', pendingApproval: true }));
    await store.createWorkOrder('private_room', step('hidden_room', { ...pr(1), pendingApproval: true }));
    assert.equal((await call()).status, 401);
    assert.equal((await call(who(MEMBER), '?cursor=not-a-cursor')).status, 400);
    const response = parse(await call(who(MEMBER)));
    results.push(response);
    assert.equal(response.counts.in_progress, 12);
    assert.equal(response.counts.blocked, 0);
    const card = response.columns.in_progress.cards.find(({ issueNumber }) => issueNumber === 202);
    assert.equal(card.workOrderCount, 2);
    assert.equal(parse(await call(who(OWNER))).counts.blocked, 1);
    const before = parse(await call(who(OWNER)));
    const cursor = before.columns.in_progress.nextCursor;
    assert.equal(cursor, null, 'the owner sees one blocked target rather than two hidden work orders');
    await store.createWorkOrder('room_202', step('extra', pr(100)));
    const first = parse(await call(who(MEMBER)));
    const query = `?column=in_progress&cursor=${first.columns.in_progress.nextCursor}`;
    assert.equal(parse(await call(who(MEMBER), query)).columns.in_progress.cards.length, 1);
    assert.equal((await call(who(OTHER), query)).status, 409);
    await store.saveAgentNode({ agentId: 'open_host', allowedMembers: [OTHER.memberId] });
    assert.equal((await call(who(MEMBER), query)).status, 409);
    assert.equal(parse(await call(who(MEMBER))).counts.in_progress, 0);
  }
  assert.deepEqual(results[0], results[1]);
  assert.equal(azure.blobReads, 0);
});

test('pre-projection Blob orders use the Table summary, and unreadable legacy rows fail closed', async (t) => {
  setup(t);
  const fixture = azureFixture();
  const { store, sessions } = fixture;
  resetStoreForTest(store);
  await configure(store);
  await store.createWorkOrder('room_202', step('legacy', { syntheticBody: 'a'.repeat(340_000) }));
  const { deliveryBoardJson, ...legacy } = await sessions.table.getEntity('wo_room_202', 'legacy');
  assert.ok(deliveryBoardJson && legacy.listSummaryJson && legacy.payloadBlobKey);
  await sessions.table.updateEntity(legacy, 'Replace');
  assert.equal(parse(await call(who(MEMBER))).columns.in_progress.cards[0].title, 'legacy');
  const { listSummaryJson, ...unreadable } = legacy;
  await sessions.table.updateEntity(unreadable, 'Replace');
  resetStoreForTest(Object.assign(Object.create(AzureStorageStore.prototype), {
    _initialized: true, sessionsTable: store.sessionsTable, authTable: store.authTable, blobContainer: store.blobContainer,
  }));
  const failed = await call(who(MEMBER));
  assert.equal(failed.status, 503);
  assert.equal(failed.jsonBody.code, 'DELIVERY_BOARD_UNAVAILABLE');
  assert.equal(fixture.blobReads, 0);
});

test('660 mixed-ACL/Blob orders: one HTTP call, bounded UTF-8, zero downstream calls, gap-free paging', async (t) => {
  setup(t);
  const fixture = azureFixture();
  const { store, sessions, blobs } = fixture;
  resetStoreForTest(store);
  await configure(store);
  const multilingual = '发布目标🚀"新版本\u0000'.repeat(40);
  for (let i = 0; i < 660; i++) {
    const visible = i < 540;
    const group = Math.floor(i / 6);
    const category = group % 3;
    const roomId = visible ? 'room_202' : 'private_room';
    await store.createWorkOrder(roomId, step(`step_${i}`, {
      ...pr(group + 1), title: `${group} ${multilingual}`, resultPreview: `${multilingual.slice(0, 160)}${'\u0000'.repeat(240)}`,
      ...(i % 10 === 0 ? { syntheticBody: 'only-in-blob'.repeat(30_000) } : {}),
      ...(category === 0 && i % 6 === 0 ? { pendingHumanApproval: true } : {}),
      ...(category === 2 ? { priority: 'P1', status: 'completed', mergeState: merge(group + 1) } : {}),
      ...(i >= 540 ? { summary: 'PRIVATE MARKER', targetHostId: 'private_host' } : {}),
    }));
  }
  assert.equal(blobs.size, 66);
  const nativeFetch = globalThis.fetch;
  let githubCalls = 0, llmCalls = 0, otherCalls = 0, requests = 0;
  t.mock.method(globalThis, 'fetch', async (target) => {
    const host = new URL(target?.url || target).hostname;
    if (host.endsWith('github.com')) githubCalls++;
    else if (/openai|anthropic|models\.ai/.test(host)) llmCalls++;
    else otherCalls++;
    throw new Error(`Unexpected downstream request to ${host}`);
  });
  const server = createServer(async (req, res) => {
    requests++;
    const result = await handleDeliveryBoard(new Request(new URL(req.url, url), { headers: req.headers }), { error() {} });
    res.writeHead(result.status, result.headers).end(result.body || JSON.stringify(result.jsonBody));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const start = performance.now();
  const http = await nativeFetch(`http://127.0.0.1:${server.address().port}/api/super-master/delivery-board`, { headers: { cookie: who(MEMBER) } });
  const raw = await http.text();
  assert.equal(http.status, 200, raw);
  assert.equal(requests, 1);
  assert.equal(raw.includes('PRIVATE MARKER') || raw.includes('only-in-blob'), false);
  const bytes = Buffer.byteLength(raw, 'utf8');
  assert.ok(bytes <= 49_152, `${bytes} bytes`);
  const first = JSON.parse(raw);
  assert.deepEqual(first.counts, { blocked: 30, in_progress: 30, important_completed: 30 });
  assert.deepEqual(COLUMNS.map((column) => first.columns[column].cards.length), [12, 12, 12]);
  assert.ok(first.columns.blocked.cards.some(({ summary }) => !summary || summary.endsWith('...')),
    'the multibyte fixture must exercise deterministic truncation');
  t.diagnostic(`660 orders, 66 Blobs, 90 visible PRs; ${requests} HTTP request, ${bytes} UTF-8 bytes, 12 cards/column; `
    + `${fixture.blobReads} Blob / ${githubCalls} GitHub / ${llmCalls} LLM reads; ${(performance.now() - start).toFixed(1)} ms synthetic`);
  const fullScans = () => sessions.metrics.queries.filter(({ filter }) => filter.includes("PartitionKey eq 'wo_room_202'")).length;
  assert.equal(fullScans(), 1);
  for (const [column, category] of COLUMNS.map((column, i) => [column, i])) {
    const numbers = [];
    let page = first.columns[column];
    for (;;) {
      assert.ok(page.cards.length <= 12);
      numbers.push(...page.cards.map(({ pullRequests }) => pullRequests[0].number));
      if (!page.nextCursor) break;
      const next = parse(await call(who(MEMBER), `?column=${column}&cursor=${page.nextCursor}`));
      assert.deepEqual(Object.keys(next.columns), [column]);
      page = next.columns[column];
    }
    assert.deepEqual(numbers.sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i * 3 + category + 1));
  }
  assert.equal(fullScans(), 1, 'warm paging reuses the Table revision, not a full rescan');
  assert.deepEqual([fixture.blobReads, githubCalls, llmCalls, otherCalls], [0, 0, 0, 0]);
});
