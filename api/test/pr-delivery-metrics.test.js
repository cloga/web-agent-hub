'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { aggregatePrDeliveryMetrics, loadPrDeliveryMetrics } = require('../src/lib/prDeliveryMetrics');
const { handlePrDeliveryMetrics } = require('../src/functions/prDeliveryMetrics');

const HOUR = 3600000;
const NOW = Date.parse('2026-12-15T12:00:00Z');
const iso = (hours) => new Date(NOW + hours * HOUR).toISOString();
const REPO = 'acme/visible';
const projectRepo = { repo: REPO };

function order(prNumber, end, total, rounds = 1, review = 1) {
  const created = end - total;
  return {
    workOrderId: `order-${prNumber}`, title: 'Private order text', projectRepo, targetHostId: 'shared',
    createdAt: iso(created), completedAt: iso(created + 3),
    nodes: { shared: { completedAt: iso(created + 3) }, secondary: { completedAt: iso(created + 0.1) } },
    deliveryEvidence: { repo: REPO, prNumber, prReadyAt: iso(created + 2), state: 'pr_ready' },
    verificationStartedAt: iso(end - review), verificationDispatchedAt: iso(end - review - 0.5),
    reviewMetrics: { reviewRounds: rounds },
    releaseStatus: {
      merged: { status: 'confirmed', prNumber, verifiedAt: iso(end) },
      deployed: { status: 'confirmed', verifiedAt: iso(end + 1) },
    },
  };
}

test('computes linear percentiles for unique merged PRs and compares adjacent windows', () => {
  const previous = [order(4, -26, 8, 1, 2), order(5, -30, 10, 1, 2), order(6, -48, 10, 1, 2)];
  const current = [order(1, -24, 5), order(2, -2, 10, 2), order(3, 0, 15)];
  current[2].releaseStatus.deployed.verifiedAt = iso(0);
  const duplicate = {
    ...order(1, -25, 30), releaseStatus: undefined, mergeState: { status: 'merged', repo: REPO, prNumber: 1, mergedAt: iso(-25) },
  };
  const { current: a, previous: b, comparison } = aggregatePrDeliveryMetrics(
    [...previous, duplicate, ...current, order(7, -48.001, 5), order(8, 0.001, 5)], { nowMs: NOW, windowHours: 24 },
  );
  const stat = (p50, p90) => ({ count: 3, p50Ms: p50 * HOUR, p90Ms: p90 * HOUR });
  assert.equal(a.mergedCount, 3);
  assert.equal(b.mergedCount, 3);
  assert.deepEqual(a.totalMs, stat(10, 14));
  assert.deepEqual(b.totalMs, stat(10, 10));
  assert.deepEqual(a.codingMs, stat(2, 2));
  assert.deepEqual(a.waitVerifyMs, stat(7, 11));
  assert.deepEqual(a.reviewReworkMs, stat(1, 1));
  assert.deepEqual(a.releaseMs, stat(1, 1));
  assert.equal(a.firstPassRate, 2 / 3);
  assert.equal(a.avgReviewRounds, 1.33);
  assert.deepEqual(comparison.totalP50, { deltaMs: 0, deltaPct: 0, trend: 'flat' });
  assert.deepEqual(comparison.totalP90, { deltaMs: 4 * HOUR, deltaPct: 40, trend: 'regressed' });
  assert.deepEqual(comparison.reviewReworkP50, { deltaMs: -HOUR, deltaPct: -50, trend: 'improved' });
  assert.equal(comparison.firstPassRate.trend, 'regressed');
});

test('use attested merge fallbacks, preserve real zeroes and leave missing stages and comparison null', () => {
  const approvedOnly = { ...order(1, -1, 5), releaseStatus: undefined, verificationStatus: 'verified', verifiedAt: iso(-1) };
  const fallback = {
    ...order(2, -1, 4), releaseStatus: undefined, completedAt: undefined, nodes: {},
    deliveryEvidence: { repo: REPO, prNumber: 2, prReadyAt: iso(-6) },
    mergeState: { status: 'merged', repo: REPO, prNumber: 2 }, verifiedAt: iso(-1),
    verificationStartedAt: undefined, verificationDispatchedAt: iso(-1), reviewMetrics: undefined, verificationAttempts: 0,
  };
  const legacy = { ...order(3, -1, 4), releaseStatus: undefined, reviewMetrics: undefined, verificationStatus: 'verified',
    verifiedAt: iso(-1), deliveryEvidence: { state: 'pr_merged', repo: REPO, prNumber: 3 } };
  const { current, previous, comparison } = aggregatePrDeliveryMetrics([approvedOnly, fallback, legacy], { nowMs: NOW });
  assert.equal(current.mergedCount, 2);
  assert.deepEqual(current.releaseMs, { count: 0, p50Ms: null, p90Ms: null });
  assert.deepEqual(current.waitVerifyMs, { count: 1, p50Ms: 0, p90Ms: 0 });
  assert.equal(current.reviewReworkMs.p50Ms, HOUR / 2);
  assert.equal(current.firstPassRate, 1);
  assert.equal(current.avgReviewRounds, 1);
  assert.equal(previous.firstPassRate, null);
  assert.equal(previous.avgReviewRounds, null);
  assert.deepEqual(comparison.totalP50, { deltaMs: null, deltaPct: null, trend: 'insufficient_data' });
});

test('compares exact five-percent boundaries and accepts host update as the release anchor', () => {
  const legacy = order(1, -3, 9.5, 1, 1.05);
  legacy.releaseStatus.deployed.verifiedAt = iso(-4);
  legacy.releaseStatus.hostUpdated = { status: 'confirmed', verifiedAt: iso(-1) };
  const { current, comparison } = aggregatePrDeliveryMetrics([legacy, order(2, -25, 10)], { nowMs: NOW });
  assert.deepEqual(current.releaseMs, { count: 1, p50Ms: 2 * HOUR, p90Ms: 2 * HOUR });
  assert.deepEqual(comparison.totalP50, { deltaMs: -0.5 * HOUR, deltaPct: -5, trend: 'improved' });
  assert.deepEqual(comparison.reviewReworkP50, { deltaMs: 0.05 * HOUR, deltaPct: 5, trend: 'regressed' });
});

test('only confirmed stage observations can establish a merge or release anchor', () => {
  for (const status of ['pending', 'failed', 'unconfirmed', 'inconclusive', 'partial', 'not_applicable', undefined]) {
    const sample = order(1, -4, 6);
    sample.releaseStatus.deployed = { status, verifiedAt: iso(-3) };
    sample.releaseStatus.hostUpdated = { status, verifiedAt: iso(-2) };
    const summarize = () => aggregatePrDeliveryMetrics([sample], { nowMs: NOW }).current;
    assert.deepEqual(summarize().releaseMs, { count: 0, p50Ms: null, p90Ms: null }, `${status} deployment and host observation`);

    sample.releaseStatus.hostUpdated.status = 'confirmed';
    assert.deepEqual(summarize().releaseMs, { count: 1, p50Ms: 2 * HOUR, p90Ms: 2 * HOUR }, `${status} deployment cannot mask a confirmed host update`);

    sample.releaseStatus.merged = { status, prNumber: 1, verifiedAt: iso(-25) };
    const { current, previous } = aggregatePrDeliveryMetrics([sample], { nowMs: NOW });
    assert.equal(current.mergedCount + previous.mergedCount, 0, `${status} is not merge evidence`);
    sample.mergeState = { status: 'merged', repo: REPO, prNumber: 1, mergedAt: iso(-4) };
    assert.equal(summarize().mergedCount, 1, `${status} release observation cannot displace an attested merge`);
  }
});

test('uses valid attempts when round counters are missing or invalid, without inventing a round', () => {
  const record = (pr, reviewMetrics, verificationAttempts) => ({
    ...order(pr, -4, 6), reviewMetrics, verificationAttempts,
  });
  const forms = [undefined, {}, { reviewRounds: 0 }, { reviewRounds: -1 }, { reviewRounds: 1.5 }, { reviewRounds: '1' }];
  const { current } = aggregatePrDeliveryMetrics([
    ...forms.map((metrics, index) => record(index + 1, metrics, 0)),
    record(7, { reviewRounds: 0 }, 2),
    record(8, { reviewRounds: 2 }, 0),
    record(9, { reviewRounds: 0 }),
    record(10, {}, -1),
    record(11, {}, Number.MAX_SAFE_INTEGER),
  ], { nowMs: NOW });
  assert.equal(current.firstPassRate, 0.75);
  assert.equal(current.avgReviewRounds, 1.38);
  const unknown = aggregatePrDeliveryMetrics([
    record(1, { reviewRounds: 0 }),
    record(2, {}, -1),
    record(3, {}, Number.MAX_SAFE_INTEGER),
  ], { nowMs: NOW }).current;
  assert.equal(unknown.firstPassRate, null);
  assert.equal(unknown.avgReviewRounds, null);
});

const env = {
  HUB_SESSION_SECRET: 'pr-metrics-local-test-secret-not-production',
  HUB_HOST_TOKENS_JSON: JSON.stringify({ shared: 'local-shared', private: 'local-private' }),
  HUB_MEMBERS_JSON: JSON.stringify([
    { memberId: 'family', role: 'family', allowedHosts: ['shared'] },
    { memberId: 'other', role: 'family', allowedHosts: ['shared', 'private'] },
  ]),
};
const request = (query = '', headers = { cookie: `hub_session=${signSessionToken('family', env)}` }) => ({
  url: `http://localhost/api/super-master/pr-metrics${query}`, headers,
});
const workspace = (workspaceId, repo) => ({ workspaceId, path: `/fixture/${workspaceId}`, git: { repo, remoteHost: 'github.com' } });

test('Patch B: metrics count authorized Project Lead deliveries, not hidden or internal ledgers', async () => {
  const store = new MemoryStore();
  const owner = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: ['family', 'owner'] });
  await store.upsertHost({ hostId: 'shared', workspaceTree: [workspace('visible', REPO)] });
  for (const [sessionId, extras, pr] of [
    ['lead', {}, 1], ['hidden-lead', {}, 2], ['foreign-lead', { memberId: 'other' }, 3],
    ['triage', { isSuperMaster: true, sessionRole: 'super_master_lead_triage' }, 4],
  ]) {
    await store.createSession({ sessionId, memberId: owner.memberId, hostId: 'shared', workspaceId: 'visible',
      sessionRole: 'project_coordinator', projectRepo, ...extras });
    if (sessionId === 'hidden-lead') await store.mutateSession(sessionId, () => ({ patch: { hidden: true } }));
    await store.createWorkOrder(sessionId, order(pr, -2, 5));
  }
  const read = (member) => loadPrDeliveryMetrics({ store, member, nowMs: NOW, repoFilter: REPO });
  const { current } = await read(owner);
  assert.equal(current.mergedCount, 1);
  assert.equal(current.firstPassRate, 1);
  assert.deepEqual(current.totalMs, { count: 1, p50Ms: 5 * HOUR, p90Ms: 5 * HOUR });
  assert.equal((await read({ ...owner, memberId: 'family', role: 'family' })).current.mergedCount, 0);
});

test('GET honors member, host, room workspace and repo ACL; reads only stored summaries and patrol data', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Metrics must not make network calls'));
  if (typeof Map.groupBy === 'function') {
    t.mock.method(Map, 'groupBy', () => assert.fail('SWA runs on Node 20 without Map.groupBy'));
  }
  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: ['family', 'other'], hiddenWorkspaces: { family: ['hidden', 'shadow'] } });
  await store.saveAgentNode({ agentId: 'private', allowedMembers: ['other'] });
  await store.upsertHost({ hostId: 'shared', lastSeenAt: iso(0), workspaceTree: [
    workspace('visible', REPO), workspace('shadow', REPO), workspace('hidden', 'acme/hidden'), workspace('extra', 'acme/extra'),
  ] });
  await store.upsertHost({ hostId: 'private', lastSeenAt: iso(0), workspaceTree: [workspace('private', 'acme/private')] });
  for (const [sessionId, memberId, sessionRole] of [['sm', 'family'], ['foreign', 'other'], ['verifier', 'family', 'super_master_verifier']]) {
    await store.createSession({ sessionId, memberId, sessionRole, hostId: 'shared', isSuperMaster: true, workspaceId: 'visible' });
  }
  await store.createSession({
    sessionId: 'hidden-room', memberId: 'family', kind: 'room', participants: ['shared'],
    participantConfigs: { shared: { hostId: 'shared', workspaceId: 'shadow' } },
  });
  const visible = (number) => ({ ...order(number, -2, 5), nodes: { shared: { workspaceId: 'visible', completedAt: iso(-5) } } });
  const available = [
    visible(1),
    { ...visible(2), verifierHostId: 'private' },
    { ...visible(3), configSnapshot: { nodes: { shared: { workspaceId: 'shadow' } } } },
    { ...visible(4), automationMeta: { kind: 'dreaming' } },
    { ...visible(5), supersededByWorkOrderId: 'replacement' },
    { ...visible(6), sessionRole: 'super_master_lead_triage' },
    { ...visible(7), targetHostIds: ['shared', 'private'] },
  ];
  const lists = new Map([['sm', available], ['hidden-room', [visible(8)]]]);
  t.mock.method(store, 'listWorkOrders', (id, limit, opts) => {
    assert.ok(lists.has(id), `read of inaccessible ledger ${id}`);
    assert.equal(limit, 200);
    assert.deepEqual(opts, { includeAll: true, projection: 'summary', allowBlobRead: false });
    return lists.get(id);
  });
  t.mock.method(store, 'getWorkOrder', () => assert.fail('Patrol metrics must not read full work orders'));
  const hash = (value, len) => createHash('sha256').update(value).digest('hex').slice(0, len);
  const scope = hash('member:family', 40);
  const repoPartition = `pr_gov_repo_${scope}`;
  const prPartition = (repo) => `pr_gov_pr_${scope}_${hash(`repo:${repo}`, 24)}`;
  const patrolRows = new Map([
    [repoPartition, [{ repo: REPO, readbackState: 'complete', lastCompleteAt: iso(-0.25), openPrCount: 2 }]],
    [prPartition(REPO), [-3, -2].map((at, i) => ({
      repo: REPO, prNumber: i + 19, prCreatedAt: iso(at), lastObservedAt: iso(-0.25),
      linkedWorkOrders: [{ roomId: 'sm', workOrderId: 'order-1' }],
    }))],
  ]);
  store.sessionsTable = {
    async *listEntities({ queryOptions }) {
      for (const row of patrolRows.get(queryOptions.filter.split("'")[1]) || []) yield { payloadJson: JSON.stringify(row) };
    },
  };
  const get = (query, headers) => handlePrDeliveryMetrics(request(query, headers), { store, env, nowMs: NOW });
  for (const value of ['0', '169', 'Infinity', '1.5', '2e1', '', ' 24']) {
    const invalid = await get(`?windowHours=${encodeURIComponent(value)}`);
    assert.equal(invalid.status, 400, value);
    assert.equal(invalid.headers['Cache-Control'], 'no-store');
  }
  assert.equal((await get('?repo=acme')).status, 400);
  for (const repo of ['acme/hidden', 'acme/private', 'acme/unregistered']) assert.equal((await get(`?repo=${repo}`)).status, 403);
  assert.equal((await get('', {})).status, 401);
  assert.equal((await get('?superMasterSessionId=sm', { 'x-hub-host-id': 'private', 'x-hub-host-token': 'local-private' })).status, 403);
  const host = { 'x-hub-host-id': 'shared', 'x-hub-host-token': 'local-shared' };
  assert.equal((await get('?superMasterSessionId=verifier', host)).status, 403);
  const allowed = await get('?repo=ACME/Visible&windowHours=168');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['Cache-Control'], 'no-store');
  assert.equal(allowed.jsonBody.windowHours, 168);
  assert.equal(allowed.jsonBody.current.mergedCount, 1);
  assert.equal(allowed.jsonBody.stalledOpenPrCount, 1);
  assert.doesNotMatch(JSON.stringify(allowed.jsonBody), /Private order text|linkedWorkOrders|order-1/);
  assert.deepEqual((await get('?repo=acme/visible&windowHours=168&superMasterSessionId=sm', host)).jsonBody, allowed.jsonBody);
  const unpatrolled = await get('');
  assert.equal(unpatrolled.jsonBody.windowHours, 24);
  assert.equal(unpatrolled.jsonBody.stalledOpenPrCount, null);
  assert.equal(unpatrolled.jsonBody.stalledOpenPrReason, 'patrol_incomplete');
  assert.equal((await get('?windowHours=1')).jsonBody.current.mergedCount, 0);
  const [repoSnapshot] = patrolRows.get(repoPartition);
  const extraRepo = 'acme/extra';
  patrolRows.get(repoPartition).push({ repo: extraRepo, readbackState: 'complete', lastCompleteAt: iso(-0.5), openPrCount: 1 });
  patrolRows.set(prPartition(extraRepo), [{
    repo: extraRepo, prNumber: 19, prCreatedAt: iso(-6), lastObservedAt: iso(-0.5),
  }]);
  const complete = await get('');
  assert.equal(complete.jsonBody.stalledOpenPrCount, 2, 'identical PR numbers in different repos are independent');
  assert.equal(complete.jsonBody.stalledOpenPrAsOf, iso(-0.5));
  repoSnapshot.openPrCount = 0;
  assert.equal((await get(`?repo=${REPO}`)).jsonBody.stalledOpenPrCount, null, 'inconsistent snapshot is unknown');
  patrolRows.delete(prPartition(REPO));
  assert.equal((await get(`?repo=${REPO}`)).jsonBody.stalledOpenPrCount, 0, 'completed empty snapshot is zero');
});

test('table summary reads skip legacy blob-only rows instead of hydrating them', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store._downloadJsonBlob = () => assert.fail('Metrics must not read blobs');
  const summary = order(1, -4, 6);
  store.sessionsTable = {
    async *listEntities() {
      yield { listSummaryJson: JSON.stringify(summary) };
      yield { payloadBlobKey: 'legacy.json' };
    },
  };
  assert.deepEqual(await store.listWorkOrders('sm', 200, { includeAll: true, projection: 'summary', allowBlobRead: false }), [summary]);
});
