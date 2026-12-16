'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { reserveWorkOrderContinuation } = require('../src/lib/workOrderContinuation');
const {
  LEAD_TRIAGE,
  LEAD_TRIAGE_INCOMPLETE,
  MAX_HOST_RESTART_RECOVERIES,
  MAX_HANDBACK_RETRIES,
  planLeadTriage,
  recordLeadTriage,
  parseLeadTriageDecision,
  parseHandbackTriage,
  closeIncompleteLeadTriage,
  handbackIncompleteLeadTriage,
  needsLeadTriageHandback,
  isLeadTriageHandbackRetryDue,
} = require('../src/lib/leadTriage');
const {
  HOST_RESTART_CONTINUATION,
  isEligibleForHostRestartRecovery,
  tryDeterministicHostRestartRecovery,
} = require('../src/lib/hostRestartRecovery');

async function seedOrder(store, overrides = {}) {
  const parent = await store.createSession({
    sessionId: 'sm_parent',
    hostId: 'host-sm',
    memberId: 'owner',
    isSuperMaster: true,
    agentType: 'copilot-cli',
  });
  const execSession = await store.createSession({
    sessionId: 'exec_1',
    hostId: 'host-a',
    memberId: 'owner',
    agentType: 'copilot-cli',
    workOrderId: 'wo_1',
    workOrderRoomId: parent.sessionId,
  });
  const base = await store.createWorkOrder(parent.sessionId, {
    workOrderId: 'wo_1',
    title: 'Host restart recovery target',
    prompt: 'Implement deterministic host restart recovery.',
    status: 'failed',
    taskType: 'implementation',
    dispatchedBySuperMasterSessionId: parent.sessionId,
    acceptanceCriteria: ['Zero-LLM hot resume', 'Bounded budget'],
    targetHostIds: ['host-a'],
    configSnapshot: {
      executionMode: 'autopilot',
      taskType: 'implementation',
      projectRepo: { repo: 'cloga/web-agent-hub' },
      nodes: {
        'host-a': { hostId: 'host-a', workspaceId: 'ws-a', workspacePath: 'C:/repo' },
      },
    },
    nodes: {
      'host-a': {
        hostId: 'host-a',
        status: 'failed',
        execSessionId: execSession.sessionId,
        error: '⚠️ 宿主机 Copilot Worker 重启，本轮执行被中断',
        interruptionKind: 'host_restart',
      },
    },
    ...overrides,
  });
  return { parent, execSession, order: base };
}

test('host_restart + original host online -> zero-LLM idempotent same-host resume without sm_triage session', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T00:00:00.000Z');
  const { order } = await seedOrder(store, {
    handoverSnapshot: { summary: 'branch feat/p2 has 1 commit; tests pending' },
  });
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:host-restart:1',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });
  assert.equal(triaged.triageState, LEAD_TRIAGE);
  assert.equal(triaged.hostRestartRecoveryAttempts, 1);
  assert.equal(triaged.triageAttempts, 0);
  assert.equal(isEligibleForHostRestartRecovery(triaged), true);

  let resumeCalls = 0;
  let capturedPrompt = '';
  let capturedIdempotencyKey = '';
  const results = await Promise.all(Array.from({ length: 6 }, () => tryDeterministicHostRestartRecovery({
    store,
    order: triaged,
    nowMs: t0 + 5_000,
    authorizeRunner: async () => true,
    inspectOriginalTarget: async () => ({ resumable: true, online: true }),
    resumeSameHost: async ({ idempotencyKey, content }) => {
      resumeCalls += 1;
      capturedIdempotencyKey = idempotencyKey;
      capturedPrompt = content;
      return { ok: true, status: 200, appendId: 'app_restart_1' };
    },
    listReassignCandidates: async () => assert.fail('Should not list reassign candidates when original host is resumable'),
    reassignOrder: async () => assert.fail('Should not reassign when original host is resumable'),
  })));

  assert.equal(resumeCalls, 1, 'Concurrent recovery calls must resume only once');
  assert.equal(capturedIdempotencyKey, 'host_restart_resume_wo_1_1');
  assert.match(capturedPrompt, /host_restart/);
  assert.match(capturedPrompt, /worktree/);
  assert.doesNotMatch(capturedPrompt, /untrusted_handover_snapshot|branch feat\/p2/);
  assert.ok(results.some((r) => r.outcome === 'same_host_resume'));

  const updated = await store.getWorkOrder('sm_parent', 'wo_1');
  assert.equal(updated.triageState, '');
  assert.equal(updated.triageWakeSessionId, '');
  assert.equal(updated.triageWakeLeaseUntil, 0);
  assert.equal(updated.triageDeliveredAttempt, 1);
  assert.deepEqual(updated.triageHistory.at(-1).deterministicRecovery, {
    kind: 'same_host_resume',
    hostId: 'host-a',
    at: new Date(t0 + 5_000).toISOString(),
    appendId: 'app_restart_1',
  });
  const sessions = await store.listSessionsForMember('owner', true);
  assert.equal(sessions.some((s) => s.sessionId.startsWith('sm_triage_')), false, 'Zero sm_triage_* sessions created');
});

test('host_restart + original host offline within grace window waits, then hot-resumes once host returns online', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T00:00:00.000Z');
  const { order } = await seedOrder(store);
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:host-restart:grace',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });

  // 15s elapsed (< 45s grace): host still offline -> wait, no reassign, no LLM session.
  const waiting = await tryDeterministicHostRestartRecovery({
    store,
    order: triaged,
    nowMs: t0 + 15_000,
    graceMs: 45_000,
    authorizeRunner: async () => true,
    inspectOriginalTarget: async () => ({ resumable: false, online: false, reason: 'host_offline' }),
    resumeSameHost: async () => assert.fail('Cannot resume while host offline'),
    listReassignCandidates: async () => assert.fail('Must not reassign during reconnect grace window'),
    reassignOrder: async () => assert.fail('Must not reassign during reconnect grace window'),
  });
  assert.equal(waiting.handled, true);
  assert.equal(waiting.outcome, 'waiting_reconnect');
  assert.equal(waiting.retryAfterMs, 30_000);
  const mid = await store.getWorkOrder('sm_parent', 'wo_1');
  assert.equal(mid.triageState, LEAD_TRIAGE);
  assert.equal(mid.triageWakeLeaseUntil, 0, 'Lease must be released while waiting');

  // 30s elapsed: host back online -> hot resume succeeds!
  let resumedCount = 0;
  const resumed = await tryDeterministicHostRestartRecovery({
    store,
    order: mid,
    nowMs: t0 + 30_000,
    graceMs: 45_000,
    authorizeRunner: async () => true,
    inspectOriginalTarget: async () => ({ resumable: true, online: true }),
    resumeSameHost: async () => {
      resumedCount += 1;
      return { ok: true, status: 200, appendId: 'app_after_grace' };
    },
  });
  assert.equal(resumed.handled, true);
  assert.equal(resumed.outcome, 'same_host_resume');
  assert.equal(resumedCount, 1);
});

test('host_restart + original host offline past grace window deterministically reassigns to best healthy same-repo alternate', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T00:00:00.000Z');
  const { order } = await seedOrder(store);
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:host-restart:reassign',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });

  let capturedReassign = null;
  const result = await tryDeterministicHostRestartRecovery({
    store,
    order: triaged,
    nowMs: t0 + 60_000,
    graceMs: 45_000,
    authorizeRunner: async () => true,
    inspectOriginalTarget: async () => ({ resumable: false, online: false, reason: 'host_offline' }),
    listReassignCandidates: async () => [
      { hostId: 'host-a', online: true, matchedWorkspaceCanCreatePr: true },
      { hostId: 'host-blocked', online: true, matchedWorkspacePushHealth: 'blocked', matchedWorkspaceCanCreatePr: true },
      { hostId: 'host-b', online: true, matchedWorkspaceCanCreatePr: false, matchedWorkspaceCanGitPush: true },
      { hostId: 'host-c', online: true, matchedWorkspaceCanCreatePr: true, matchedWorkspaceCanGitPush: true },
    ],
    reassignOrder: async (payload) => {
      capturedReassign = payload;
      const reservation = await reserveWorkOrderContinuation(store, payload.source,
        `${HOST_RESTART_CONTINUATION}:${payload.dispatchKey}`, { roomId: 'sm_parent', workOrderId: 'wo_2' });
      assert.equal(reservation.ok, true);
      const replacement = await store.createWorkOrder('sm_parent', {
        workOrderId: 'wo_2',
        status: 'running',
        continuationOf: payload.source,
        pivotRoot: payload.root,
        hostRestartRecoveryAttempts: triaged.hostRestartRecoveryAttempts,
        maxHostRestartRecoveries: triaged.maxHostRestartRecoveries,
        acceptanceCriteria: triaged.acceptanceCriteria,
      });
      return { ok: true, status: 201, replacement };
    },
  });

  assert.equal(result.handled, true);
  assert.equal(result.outcome, 'same_repo_reassign');
  assert.equal(capturedReassign.targetHost.hostId, 'host-c', 'Should pick healthy canCreatePr alternate host');
  assert.equal(capturedReassign.automationMeta.kind, HOST_RESTART_CONTINUATION);
  assert.deepEqual(capturedReassign.source, { roomId: 'sm_parent', workOrderId: 'wo_1' });
  assert.equal(result.replacement.workOrderId, 'wo_2');

  const retired = await store.getWorkOrder('sm_parent', 'wo_1');
  assert.deepEqual(retired.supersededBy, { roomId: 'sm_parent', workOrderId: 'wo_2' });
  assert.equal(retired.verificationStatus, 'superseded');
  assert.equal(retired.triageState, '');
  assert.equal(retired.triageHistory.at(-1).deterministicRecovery.kind, 'same_repo_reassign');
  assert.equal(retired.triageHistory.at(-1).deterministicRecovery.hostId, 'host-c');
  const sessions = await store.listSessionsForMember('owner', true);
  assert.equal(sessions.some((s) => s.sessionId.startsWith('sm_triage_')), false, 'Zero sm_triage_* sessions created');
});

test('single-host preflight, auth and crash failures fail over once and share the restart budget', async (t) => {
  for (const error of ['[WORK_ORDER_BLOCKED] [INFRA_PREFLIGHT_FAILED] preflight_timeout: git',
    'Authorization error', 'github_unauthorized', 'FATAL ERROR: JavaScript heap out of memory',
    '宿主机离线（超过 10 分钟无心跳）']) {
    await t.test(error, async () => {
      const store = new MemoryStore();
      const { order } = await seedOrder(store, {
        maxHostRestartRecoveries: 8,
        hostRestartRecoveryAttempts: 1,
        triageHistory: [{ recoveryKind: 'host_infra', executionHostIds: ['earlier-host'], hostIds: ['earlier-host', 'healthy'] }],
        nodes: { 'host-a': { status: 'failed', error } },
      });
      const { workOrder } = await recordLeadTriage(store, order, { failureKey: 'execution:1', reason: 'Execution failed' });
      assert.equal(workOrder.hostRestartRecoveryAttempts, 2);
      assert.equal(workOrder.triageAttempts, 0);
      const host = (hostId, overrides = {}) => ({ hostId, online: true, canCreatePr: true, canGitPush: true, ...overrides });
      let dispatches = 0;
      const results = await Promise.all([1, 2, 3].map(() => tryDeterministicHostRestartRecovery({
        store, order: workOrder,
        inspectOriginalTarget: () => assert.fail('Only restarts qualify for a same-host reconnect'),
        resumeSameHost: () => assert.fail('A failing host must not receive the same turn again'),
        listReassignCandidates: () => [
          host('host-a'), host('earlier-host'), host('degraded', { health: 'degraded' }),
          host('high-memory', { loadSummary: { freshness: 'fresh', memoryPct: 90 } }),
          host('no-pr', { canCreatePr: false }), host('no-push', { canGitPush: false }),
          host('busy', { activeTurnsCount: 2 }), host('healthy'),
        ],
        reassignOrder: async (payload) => {
          dispatches += 1;
          assert.equal(payload.targetHost.hostId, 'healthy');
          assert.match(payload.prompt, /Implement deterministic host restart recovery/);
          const replacement = { roomId: order.roomId, workOrderId: 'wo_replacement' };
          await reserveWorkOrderContinuation(store, payload.source, `${HOST_RESTART_CONTINUATION}:${payload.dispatchKey}`, replacement);
          return { replacement };
        },
      })));
      assert.equal(dispatches, 1);
      assert.ok(results.some((result) => result.outcome === 'same_repo_reassign'));
      const exhausted = planLeadTriage({ ...order, hostRestartRecoveryAttempts: 2 }, {
        failureKey: 'execution:2', reason: 'Execution failed',
      });
      assert.equal(exhausted.triageHistory.at(-1).recoveryKind, undefined);
      assert.equal(exhausted.triageAttempts, 1);
    });
  }
});

test('host infra failure hands back when the alternate cannot push, without using a human approval', async () => {
  const store = new MemoryStore();
  const { order } = await seedOrder(store, { nodes: { 'host-a': { status: 'failed', error: 'Authorization error' } } });
  const { workOrder } = await recordLeadTriage(store, order, { failureKey: 'execution:1', reason: 'Execution failed' });
  assert.equal(isEligibleForHostRestartRecovery({ ...workOrder, pendingHumanApproval: true }), false);
  const result = await tryDeterministicHostRestartRecovery({
    store, order: workOrder,
    listReassignCandidates: () => [{ hostId: 'host-b', online: true, canCreatePr: true, canGitPush: false }],
    reassignOrder: () => assert.fail('A host with an explicitly unavailable push path is not a valid alternative'),
  });
  assert.equal(result.fallback, 'handback');
  assert.equal(result.boundary, 'no_healthy_alternate_host');
  assert.equal((await store.getWorkOrder(order.roomId, order.workOrderId)).triageWakeLeaseUntil, 0);
});

test('host_restart fail-closed: respects maxHostRestartRecoveries budget, stoppedAt, pendingHumanApproval, L3, and ACL denial', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T00:00:00.000Z');
  const { order } = await seedOrder(store, {
    hostRestartRecoveryAttempts: MAX_HOST_RESTART_RECOVERIES,
    maxHostRestartRecoveries: MAX_HOST_RESTART_RECOVERIES,
  });
  // Exceeded host restart recovery budget -> planLeadTriage must NOT tag recoveryKind: 'host_restart'.
  const planned = planLeadTriage(order, {
    failureKey: 'exec:host-restart:over-budget',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });
  assert.equal(planned.triageHistory.at(-1).recoveryKind, undefined);
  assert.equal(planned.triageAttempts, 1);
  assert.equal(isEligibleForHostRestartRecovery({ ...order, ...planned }), false);

  // Stopped / pendingHumanApproval / L3 needs_human_decision must all be ineligible.
  const baseEligible = {
    ...order,
    hostRestartRecoveryAttempts: 1,
    triageState: LEAD_TRIAGE,
    verificationStatus: LEAD_TRIAGE,
    triageHistory: [{ recoveryKind: 'host_restart', at: new Date(t0).toISOString() }],
  };
  assert.equal(isEligibleForHostRestartRecovery(baseEligible), true);
  assert.equal(isEligibleForHostRestartRecovery({ ...baseEligible, stoppedAt: new Date(t0).toISOString() }), false);
  assert.equal(isEligibleForHostRestartRecovery({ ...baseEligible, pendingHumanApproval: true }), false);
  assert.equal(isEligibleForHostRestartRecovery({ ...baseEligible, pendingApproval: true }), false);
  assert.equal(isEligibleForHostRestartRecovery({ ...baseEligible, escalationTier: 'needs_human_decision' }), false);

  // ACL denial fails closed without invoking resume or reassign.
  const { order: order2 } = await seedOrder(new MemoryStore());
  const store2 = new MemoryStore();
  const seeded2 = await seedOrder(store2);
  const { workOrder: triaged2 } = await recordLeadTriage(store2, seeded2.order, {
    failureKey: 'exec:host-restart:acl',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });
  const denied = await tryDeterministicHostRestartRecovery({
    store: store2,
    order: triaged2,
    nowMs: t0 + 1_000,
    authorizeRunner: async () => false,
    inspectOriginalTarget: async () => assert.fail('Must not inspect target when ACL denied'),
    resumeSameHost: async () => assert.fail('Must not resume when ACL denied'),
  });
  assert.equal(denied.handled, false);
  assert.equal(denied.fallback, 'close_only');
  assert.ok(order2);
});

test('host_restart past grace without projectRepo or alternate hosts cleanly requests handback to parent Super Master', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T00:00:00.000Z');
  const { order } = await seedOrder(store, {
    configSnapshot: { executionMode: 'autopilot', taskType: 'implementation', projectRepo: null, nodes: {} },
  });
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:host-restart:no-repo',
    reason: '宿主机重启中断',
    hostRestartInterrupted: true,
    now: new Date(t0).toISOString(),
  });

  const res = await tryDeterministicHostRestartRecovery({
    store,
    order: triaged,
    nowMs: t0 + 60_000,
    graceMs: 45_000,
    authorizeRunner: async () => true,
    inspectOriginalTarget: async () => ({ resumable: false, online: false }),
  });
  assert.equal(res.handled, false);
  assert.equal(res.fallback, 'handback');
  assert.equal(res.boundary, 'missing_project_repo');
});

test('sub-triage restricted-boundary handback protocol parses structured/text markers and delivers sanitized boundary to parent Super Master', async () => {
  // 1. Structured action: 'handback'
  const structured = parseLeadTriageDecision({
    action: 'handback',
    boundary: 'missing_project_repo',
    reason: 'No projectRepo bound; token=synthetic-secret must be redacted',
    checkedControlPlanes: ['directory', 'work-order-ledger'],
    evidence: 'triage_reassign rejected because projectRepo is empty',
    suggestedAction: 'Parent Super Master should clarify repo or dispatch directly',
  }, '');
  assert.equal(structured.kind, 'handback');
  assert.equal(structured.handback.boundary, 'missing_project_repo');
  assert.doesNotMatch(structured.handback.reason, /synthetic-secret/);

  // 2. [LEAD_TRIAGE_HANDBACK] JSON marker
  const markerJson = parseLeadTriageDecision(null, `[LEAD_TRIAGE_HANDBACK]\n${JSON.stringify({
    boundary: 'tool_scope_denied',
    reason: 'dispatch_task returned 403 LEAD_TRIAGE_SCOPE_DENIED',
    checkedControlPlanes: ['work-order-ledger'],
    evidence: 'Sub-triage cannot create cross-repo continuation',
  })}`);
  assert.equal(markerJson.kind, 'handback');
  assert.equal(markerJson.handback.boundary, 'tool_scope_denied');

  // 3. [LEAD_TRIAGE_HANDBACK] single-line text fallback
  const markerText = parseHandbackTriage('[LEAD_TRIAGE_HANDBACK] 无同仓库健康备选节点，需主会话接管');
  assert.equal(markerText.boundary, 'restricted_scope');
  assert.match(markerText.reason, /无同仓库健康备选节点/);

  // 4. End-to-end closeIncompleteLeadTriage + handbackIncompleteLeadTriage delivers handbackBoundary without L3 alert
  const store = new MemoryStore();
  const { order } = await seedOrder(store);
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:boundary-test',
    reason: 'Execution failed',
  });
  const closed = await closeIncompleteLeadTriage(store, triaged, markerJson.handback.reason, null, markerJson.handback);
  assert.equal(closed.verificationStatus, LEAD_TRIAGE_INCOMPLETE);
  assert.equal(closed.escalationTier, '');
  assert.equal(closed.verificationAlertPending, false);
  assert.equal(closed.triageHistory.at(-1).handbackBoundary.boundary, 'tool_scope_denied');

  let deliveredPrompt = '';
  const handedBack = await handbackIncompleteLeadTriage({
    store,
    order: closed,
    reason: markerJson.handback.reason,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: { localEditPolicy: 'orchestrate_only' } }),
    dispatch: async (storage, hostId, envelope, { beforeSend }) => {
      deliveredPrompt = envelope.payload.prompt;
      await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      await beforeSend();
      return { delivered: true };
    },
  });
  assert.equal(handedBack.triageParentHandbackAttempt, 1);
  assert.match(deliveredPrompt, /tool_scope_denied/);
  assert.equal(needsLeadTriageHandback(handedBack), false);
});

test('stalled lead_triage_incomplete fallback redelivery uses bounded backoff, succeeds on recovery, and caps retries', async () => {
  const store = new MemoryStore();
  const t0 = Date.parse('2026-12-15T01:00:00.000Z');
  const { order } = await seedOrder(store);
  const { workOrder: triaged } = await recordLeadTriage(store, order, {
    failureKey: 'exec:stalled-handback',
    reason: 'Sub-triage exited without action',
    now: new Date(t0).toISOString(),
  });
  const closed = await closeIncompleteLeadTriage(store, triaged, '子分诊退出未产生动作', null, {
    boundary: 'no_executable_action',
    reason: '子分诊退出未产生动作',
  });

  // Attempt 1 fails (e.g. parent host unavailable / buildRunnerContext returns null) -> immediate next sweep allowed.
  const fail1 = await handbackIncompleteLeadTriage({
    store,
    order: closed,
    nowMs: t0,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => null,
    dispatch: async () => assert.fail('Should not dispatch when runner context unavailable'),
  });
  assert.equal(fail1.triageParentHandbackLeaseUntil, 0);
  assert.equal(fail1.handoffRecovery.retryCount, 1);
  assert.equal(isLeadTriageHandbackRetryDue(fail1, t0), true, 'First failure allows immediate next reconciler retry');

  // Attempt 2 fails at t0 + 1s -> 30s backoff enforced.
  const fail2 = await handbackIncompleteLeadTriage({
    store,
    order: fail1,
    nowMs: t0 + 1_000,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => null,
    dispatch: async () => assert.fail('Should not dispatch when runner context unavailable'),
  });
  assert.equal(fail2.handoffRecovery.retryCount, 2);
  assert.equal(isLeadTriageHandbackRetryDue(fail2, t0 + 10_000), false, 'Must respect backoff before nextRetryAt');
  assert.equal(isLeadTriageHandbackRetryDue(fail2, t0 + 31_000), true, 'Due once backoff elapses');

  // Attempt 3 succeeds when parent recovers -> delivered once and no longer due.
  let dispatches = 0;
  const recovered = await handbackIncompleteLeadTriage({
    store,
    order: fail2,
    nowMs: t0 + 31_000,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: { localEditPolicy: 'orchestrate_only' } }),
    dispatch: async (storage, hostId, envelope, { beforeSend }) => {
      dispatches += 1;
      await storage.enqueuePendingTurn(hostId, envelope.turnId, envelope);
      await beforeSend();
      return { delivered: true };
    },
  });
  assert.equal(dispatches, 1);
  assert.equal(recovered.triageParentHandbackAttempt, 1);
  assert.equal(needsLeadTriageHandback(recovered), false);
  assert.equal(isLeadTriageHandbackRetryDue(recovered, t0 + 100_000), false);

  // Separate order hitting MAX_HANDBACK_RETRIES stops retrying (anti-loop).
  const store2 = new MemoryStore();
  const seeded2 = await seedOrder(store2);
  const { workOrder: triaged2 } = await recordLeadTriage(store2, seeded2.order, {
    failureKey: 'exec:exhaust-handback',
    reason: 'Persistent failure',
    now: new Date(t0).toISOString(),
  });
  let current = await closeIncompleteLeadTriage(store2, triaged2, 'Persistent failure');
  for (let i = 0; i < MAX_HANDBACK_RETRIES; i += 1) {
    current = await handbackIncompleteLeadTriage({
      store: store2,
      order: current,
      nowMs: t0 + (i + 1) * 1_000_000,
      authorizeRunner: async () => true,
      buildRunnerContext: async () => null,
      dispatch: async () => assert.fail('Should not dispatch'),
    });
  }
  assert.ok(current.handoffRecovery.exhaustedAt, 'Must mark exhaustedAt after MAX_HANDBACK_RETRIES');
  assert.equal(needsLeadTriageHandback(current), false);
  assert.equal(isLeadTriageHandbackRetryDue(current, t0 + 99_000_000), false);
});
