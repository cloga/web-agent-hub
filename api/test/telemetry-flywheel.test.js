'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signSessionToken } = require('../src/lib/auth');
const { METAMONITOR_STATE_KEY } = require('../src/lib/factoryMetamonitor');
const { MemoryStore } = require('../src/lib/store');
const { captureTelemetryBaseline, loadTelemetryFlywheel } = require('../src/lib/telemetryFlywheel');
const { handleTelemetryFlywheel } = require('../src/functions/telemetryFlywheel');

const HOUR = 3600000;
const NOW = Date.now() + 10000;
const iso = (hours) => new Date(NOW + hours * HOUR).toISOString();
const REPO = 'org/visible';
const member = { memberId: 'flywheel-family', role: 'family', allowedHosts: ['shared'] };
const owner = { memberId: 'flywheel-owner', role: 'owner', allowedHosts: ['*'] };
const env = {
  HUB_SESSION_SECRET: 'flywheel-test-fixture-not-a-production-secret',
  HUB_MEMBERS_JSON: JSON.stringify([member, owner]),
};

const request = (query = '', actor = member) => ({
  url: `http://localhost/api/super-master/telemetry-flywheel${query}`,
  headers: actor ? { cookie: `hub_session=${signSessionToken(actor.memberId, env)}` } : {},
});
const workspace = (workspaceId, repo) => ({ workspaceId, path: `/fixture/${workspaceId}`, git: { repo, remoteHost: 'github.com' } });

async function fixture() {
  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: [member.memberId], hiddenWorkspaces: { [member.memberId]: ['hidden'] } });
  await store.saveAgentNode({ agentId: 'private', allowedMembers: ['other'] });
  await store.upsertHost({ hostId: 'shared', workspaceTree: [
    workspace('visible', REPO), workspace('alt', 'org/alt'), workspace('hidden', 'org/secret'),
  ] });
  await store.upsertHost({ hostId: 'private', workspaceTree: [workspace('private', 'org/private')] });
  for (const [sessionId, extras] of [
    ['sm', { isSuperMaster: true }],
    ['other-repo', { workspaceId: 'alt', projectRepo: { repo: 'org/alt' } }],
    ['foreign', { memberId: 'other', isSuperMaster: true }],
    ['hidden-room', { kind: 'room', participants: ['shared'], participantConfigs: { shared: { workspaceId: 'hidden' } } }],
    ['internal', { isSuperMaster: true, sessionRole: 'super_master_verifier' }],
    ['forged', { hostId: 'private', workspaceId: 'private' }],
  ]) {
    await store.createSession({ sessionId, hostId: 'shared', workspaceId: 'visible', memberId: member.memberId,
      projectRepo: { repo: REPO }, ...extras });
  }
  const review = {
    targetHostId: 'shared', targetWorkspaceId: 'visible', projectRepo: { repo: REPO },
    createdAt: iso(-6), completedAt: iso(-4), verificationStartedAt: iso(-3),
    verificationStatus: 'escalated',
    reviewMetrics: { reviewRounds: 3, repeatCategoryBlockCount: 2, lastRoundRepeatCategories: ['acl', 'budget'] },
    mergeState: { status: 'merged', repo: REPO, prNumber: 17, mergedAt: iso(-1) },
    releaseStatus: { deployed: { status: 'confirmed', verifiedAt: iso(-0.5) } },
  };
  await store.createWorkOrder('sm', { ...review, workOrderId: 'visible-work' });
  await store.createWorkOrder('sm', { ...review, workOrderId: 'internal-work', internal: true });
  await store.createWorkOrder('sm', { ...review, workOrderId: 'hidden-target', targetWorkspaceId: 'hidden' });
  await store.createWorkOrder('hidden-room', { ...review, workOrderId: 'hidden-work' });
  for (const sessionId of ['sm', 'foreign', 'other-repo', 'hidden-room', 'forged', 'internal']) {
    await store.appendMessage(sessionId, {
      role: 'assistant', content: 'PRIVATE_BODY_NEVER_LEAVES_THE_AGGREGATOR', senderHostId: 'shared', createdAt: iso(-1),
      reasoningMeta: {
        responseEvidence: { source: 'primary-assistant-response', effort: 'high' }, toolCalls: 1, durationMs: 21000, ttftMs: 1000,
        tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, secret: 'no' },
        toolBreakdown: [{ tool: sessionId === 'sm' ? 'search' : 'different_tool', calls: 1, failures: { timeout: 1 },
          latency: { buckets: [0, 0, 0, 0, 0, 0, 0, 1], totalMs: 8000, maxMs: 8000 } }],
      },
    });
  }
  await store.saveProtocolProbe(METAMONITOR_STATE_KEY, undefined, {
    overallStatus: 'failed',
    alerts: { active: [
      { plane: 'cadence', status: 'open', severity: 'P0', reason: 'PRIVATE_FACTORY_REASON' },
      { plane: 'verification', status: 'resolved', severity: 'P0' },
    ] },
    planeStates: { cadence: { state: 'failed' }, verification: { state: 'healthy' } },
  });
  return store;
}

test('Patch B: flywheel aggregates reasoning and tools from the authorized Project Lead only', async () => {
  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'shared', allowedMembers: [member.memberId] });
  await store.upsertHost({ hostId: 'shared', workspaceTree: [workspace('visible', REPO)] });
  for (const [sessionId, extras] of [
    ['lead', {}], ['hidden-lead', {}], ['foreign-lead', { memberId: 'other' }],
    ['triage', { isSuperMaster: true, sessionRole: 'super_master_lead_triage' }],
  ]) {
    await store.createSession({ sessionId, memberId: owner.memberId, hostId: 'shared', workspaceId: 'visible',
      sessionRole: 'project_coordinator', projectRepo: { repo: REPO }, ...extras });
    await store.appendMessage(sessionId, { role: 'assistant', senderHostId: 'shared', createdAt: iso(-1),
      reasoningMeta: {
        responseEvidence: { source: 'primary-assistant-response', effort: 'low' }, toolCalls: 2,
        toolBreakdown: [{ tool: 'project_tool', calls: 2 }],
      } });
    if (sessionId === 'hidden-lead') await store.mutateSession(sessionId, () => ({ patch: { hidden: true } }));
  }
  const read = async (actor) => (await loadTelemetryFlywheel({ store, member: actor, nowMs: NOW, repoFilter: REPO })).report;
  const report = await read(owner);
  assert.equal(report.reasoning.tierCounts.low, 1);
  assert.equal(report.reviewFriction.avgToolCalls, 2);
  assert.equal(report.toolHealth.totalCalls, 2);
  const family = await read(member);
  assert.equal(family.reasoning.tierCounts.low ?? 0, 0);
  assert.equal(family.toolHealth.totalCalls, 0);
});

test('flywheel reuses stored telemetry under strict member, workspace and repository ACLs', async (t) => {
  const store = await fixture();
  t.mock.method(globalThis, 'fetch', () => assert.fail('Flywheel must not call an external API'));
  t.mock.method(store, 'saveProtocolProbe', () => assert.fail('GET must not write a baseline'));
  const get = (query, actor) => handleTelemetryFlywheel(request(query, actor), { store, env, nowMs: NOW });
  assert.equal((await get('', null)).status, 401);
  for (const query of ['?windowHours=23', '?windowHours=169', '?windowHours=2e2', '?windowHours=24&windowHours=48', '?repo=org']) {
    assert.equal((await get(query)).status, 400, query);
  }
  for (const repo of ['org/secret', 'org/private', 'org/unknown']) assert.equal((await get(`?repo=${repo}`)).status, 403);
  const result = await get('?repo=ORG/Visible&windowHours=24');
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  const data = result.jsonBody;
  assert.equal(data.prDelivery.current.mergedCount, 1);
  assert.deepEqual(data.prDelivery.current.waitVerifyMs, { count: 1, p50Ms: HOUR, p90Ms: HOUR });
  assert.equal(data.prDelivery.current.releaseMs.p90Ms, HOUR / 2);
  assert.equal(data.prDelivery.current.firstPassRate, 0);
  assert.equal(data.reviewFriction.workOrderCount, 1);
  assert.equal(data.reviewFriction.reworkRate, 1);
  assert.equal(data.reviewFriction.avgReviewRounds, 3);
  assert.equal(data.reviewFriction.escalatedCount, 1);
  assert.equal(data.reviewFriction.totalRepeatCategoryBlocks, 2);
  assert.deepEqual(data.reviewFriction.topRepeatCategories, [{ category: 'acl', count: 1 }, { category: 'budget', count: 1 }]);
  assert.deepEqual(data.reviewFriction.tokenUsage, { inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  assert.equal(data.reviewFriction.avgToolCalls, 1);
  assert.equal(data.reviewFriction.avgTurnDurationMs, 21000);
  assert.equal(data.toolHealth.totalCalls, 1);
  assert.equal(data.toolHealth.failureKinds.timeout, 1);
  assert.equal(data.toolHealth.topFailing[0].tool, 'search');
  assert.equal(data.toolHealth.topSlow[0].p95Ms, 8000);
  assert.equal(data.reasoning.tierCounts.high, 1);
  assert.equal(data.reasoning.ttftP50, 1000);
  assert.equal(data.reasoning.durationP95, 21000);
  assert.equal(data.reasoning.overProvisionedRate, 1);
  assert.deepEqual(data.factoryHealth, { status: 'unavailable' });
  assert.deepEqual(data.bottlenecks.map((b) => b.metric), ['totalP50Ms', 'codingP50Ms', 'reviewReworkP50Ms']);
  assert.deepEqual((await get('?repo=org/visible&windowHours=24')).jsonBody.bottlenecks, data.bottlenecks);
  const global = (await get('')).jsonBody;
  assert.equal(global.windowHours, 168);
  assert.equal(global.toolHealth.totalCalls, 2, 'global scope includes the other visible workspace only');
  assert.deepEqual((await get('', owner)).jsonBody.factoryHealth.openP0Planes, ['cadence']);
  assert.deepEqual((await get('?repo=org/visible', owner)).jsonBody.factoryHealth, { status: 'unavailable' });
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE_|visible-work|different_tool|visibility/);
});

test('review rounds distinguish unreviewed orders from legacy rejection and acceptance counters', async () => {
  const store = await fixture();
  for (const [workOrderId, verificationStatus, verificationAttempts, reviewMetrics] of [
    ['new-pending', 'pending_delivery', 0],
    ['verifier-preparing', 'verifying', 0, { reviewRounds: 0 }],
    ['explicit-zero', 'rejected', 4, { reviewRounds: 0 }],
    ['legacy-rejected', 'rejected', 1],
    ['legacy-escalated', 'escalated', 2],
    ['legacy-no-review-escalated', 'escalated', 0],
    ['legacy-passed', 'verified', 1],
    ['legacy-first-pass', 'verified', 0],
    ['legacy-overflow', 'verified', Number.MAX_SAFE_INTEGER],
  ]) {
    await store.createWorkOrder('sm', {
      workOrderId, verificationStatus, verificationAttempts, reviewMetrics, targetHostId: 'shared',
      targetWorkspaceId: 'visible', projectRepo: { repo: REPO },
    });
  }
  const { report: { reviewFriction } } = await loadTelemetryFlywheel({ store, member, repoFilter: REPO, nowMs: NOW });
  assert.equal(reviewFriction.workOrderCount, 10);
  assert.equal(reviewFriction.reviewedCount, 5);
  assert.equal(reviewFriction.avgReviewRounds, 1.8);
  assert.equal(reviewFriction.reworkRate, 0.3);
});

test('snapshot writes require an owner and baseline deltas do not survive a revoked data scope', async () => {
  const store = await fixture();
  const post = (actor) => handleTelemetryFlywheel(request('', actor), { store, env, nowMs: NOW, snapshot: true });
  assert.equal((await post(null)).status, 401);
  assert.equal((await post(member)).status, 403);
  assert.equal((await post(owner)).status, 201);
  assert.equal((await post(owner)).jsonBody.created, false);

  const opts = { store, member, repoFilter: REPO, nowMs: NOW };
  const initial = await loadTelemetryFlywheel(opts);
  assert.equal(initial.report.deltaVsLastBaseline, null);
  // Weekly capture uses the member's scope, even when the member cannot call POST.
  await captureTelemetryBaseline(store, initial, 'weekly_dreaming');
  await store.mutateWorkOrder('sm', 'visible-work', () => ({ patch: {
    reviewMetrics: { reviewRounds: 3, repeatCategoryBlockCount: 5, lastRoundRepeatCategories: ['acl'] },
  } }));
  const current = (await loadTelemetryFlywheel({ ...opts, nowMs: NOW + HOUR })).report;
  assert.equal(current.baselineHistory.length, 1);
  assert.deepEqual(current.deltaVsLastBaseline.changes.repeatCategoryBlocks, { previous: 2, current: 5, delta: 3 });
  assert.equal(current.deltaVsLastBaseline.changes.factoryOpenP0Count, undefined);
  assert.equal((await loadTelemetryFlywheel({ ...opts, repoFilter: '', nowMs: NOW + HOUR })).report.baselineHistory.length, 0);
  assert.equal((await loadTelemetryFlywheel({ ...opts, windowHours: 24, nowMs: NOW + HOUR })).report.baselineHistory.length, 0);

  await store.updateSession('sm', { hidden: true });
  const revoked = (await loadTelemetryFlywheel({ ...opts, nowMs: NOW + HOUR })).report;
  assert.equal(revoked.prDelivery.current.mergedCount, 0);
  assert.deepEqual(revoked.baselineHistory, []);
  assert.equal(revoked.deltaVsLastBaseline, null);
});

test('ranking places cost friction before reliability without inventing performance hotspots', async () => {
  const store = await fixture();
  await store.mutateWorkOrder('sm', 'visible-work', () => ({ patch: {
    createdAt: iso(-1.04), completedAt: iso(-1.03), verificationStartedAt: iso(-1.02), releaseStatus: {},
  } }));
  await store.appendMessage('sm', { role: 'assistant', content: 'fast', createdAt: iso(-1), senderHostId: 'shared',
    messageId: (await store.listMessages('sm', 1))[0].messageId,
    reasoningMeta: { toolBreakdown: [{ tool: 'search', calls: 2, failures: { timeout: 1 } }] } });
  const opts = { store, member, nowMs: NOW, repoFilter: REPO };
  const flywheel = await loadTelemetryFlywheel(opts);
  const { report } = flywheel;
  assert.deepEqual(report.bottlenecks.map(({ priority, metric, value }) => [priority, metric, value]), [
    [2, 'repeatCategoryBlocks', 2], [2, 'firstPassRate', 0], [3, 'actionableToolFailureRate', 0.5],
  ]);
  await captureTelemetryBaseline(store, flywheel, 'weekly_dreaming');
  await store.mutateWorkOrder('sm', 'visible-work', () => ({ patch: { createdAt: iso(-1.2) } }));
  const { report: regressed } = await loadTelemetryFlywheel({ ...opts, nowMs: NOW + 1000 });
  assert.equal(regressed.bottlenecks[0].metric, 'codingP50Ms');
  assert.deepEqual(regressed.bottlenecks[0].deltaVsLastBaseline, { previous: 36000, current: 612000, delta: 576000 });
});

test('flywheel aggregates stepBaseline and subagent toolHealth when present and omits when absent (#762)', async () => {
  const store = await fixture();
  const baseReport = (await loadTelemetryFlywheel({ store, member, nowMs: NOW, repoFilter: REPO })).report;
  assert.equal(baseReport.reviewFriction.stepBaseline, undefined);
  assert.equal(baseReport.toolHealth.subagent, undefined);

  await store.appendMessage('sm', {
    role: 'assistant',
    content: 'turn with subagents 1',
    senderHostId: 'shared',
    createdAt: iso(-0.8),
    reasoningMeta: {
      toolCalls: 4,
      durationMs: 12000,
      stepStats: {
        rootToolCalls: 4,
        subagentCount: 2,
        totalSubagentSteps: 18,
        maxSubagentSteps: 11,
        leaseRenewals: 2,
        nonConvergingStreaks: 1,
        subagentStepsByRole: { explore: 7, implementation: 11 },
      },
      subagentToolBreakdown: [
        { tool: 'grep', calls: 5, failures: { timeout: 1 }, latency: { buckets: [0, 0, 0, 0, 0, 1], totalMs: 2100, maxMs: 2100 } },
      ],
      subagentToolBreakdownTruncated: true,
    },
  });
  await store.appendMessage('sm', {
    role: 'assistant',
    content: 'turn with subagents 2',
    senderHostId: 'shared',
    createdAt: iso(-0.5),
    reasoningMeta: {
      toolCalls: 3,
      durationMs: 9000,
      stepStats: {
        rootToolCalls: 3,
        subagentCount: 1,
        totalSubagentSteps: 6,
        maxSubagentSteps: 6,
        leaseRenewals: 1,
        nonConvergingStreaks: 0,
        subagentStepsByRole: { critic: 6 },
      },
      subagentToolBreakdown: [
        { tool: 'view', calls: 3 },
      ],
    },
  });
  await store.appendMessage('sm', {
    role: 'assistant',
    content: 'root-only stepStats turn',
    senderHostId: 'shared',
    createdAt: iso(-0.4),
    reasoningMeta: {
      toolCalls: 2,
      durationMs: 3000,
      stepStats: {
        rootToolCalls: 2,
        subagentCount: 0,
        totalSubagentSteps: 0,
        maxSubagentSteps: 0,
        leaseRenewals: 0,
        nonConvergingStreaks: 0,
      },
    },
  });

  const { report } = await loadTelemetryFlywheel({ store, member, nowMs: NOW, repoFilter: REPO });
  assert.deepEqual(report.reviewFriction.stepBaseline, {
    sampledTurns: 3,
    turnsWithSubagents: 2,
    avgSubagentSteps: 12,
    maxSubagentSteps: 11,
    totalLeaseRenewals: 3,
    totalNonConvergingStreaks: 1,
    subagentStepsByRole: { explore: 7, implementation: 11, critic: 6 },
  });
  assert.equal(report.toolHealth.subagent.totalCalls, 8);
  assert.equal(report.toolHealth.subagent.actionableFailures, 1);
  assert.equal(report.toolHealth.subagent.sampledTurns, 2);
  assert.equal(report.toolHealth.subagent.partialTurns, 1);
  assert.equal(report.toolHealth.subagent.topFailing[0].tool, 'grep');
  assert.equal(report.toolHealth.subagent.topSlow[0].p95Ms, 2100);
});
