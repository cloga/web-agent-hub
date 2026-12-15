'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {}, timer() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const {
  LEAD_TRIAGE,
  LEAD_TRIAGE_INCOMPLETE,
  planLeadTriage,
  wakeLeadTriage,
} = require('../src/lib/leadTriage');
const {
  runStage1DeterministicPrecheck,
  startIsolatedVerification,
} = require('../src/lib/superMasterVerifier');
const {
  FOLLOWUP_STATUSES,
  shouldDeferToLeadTriage,
  registerWorkOrderFollowup,
  reconcileWorkOrderFollowup,
} = require('../src/lib/workOrderFollowup');
const { reconcileMissedHandoff } = require('../src/lib/missedHandoffs');
const { scanSuperMasterProactive } = require('../src/lib/superMasterProactive');
const { runSuperMasterCadence, getSuperMasterCadence, setSuperMasterCadence } = require('../src/lib/superMasterCadence');
const { buildWorkOrderPrompt } = require('../src/lib/workOrders');
const { repairSuperMasterFinding } = require('../src/functions/sessions');
Module._load = originalLoad;

const MEMBER = { memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['h1', 'h2'] };

function makeHealthyHost(hostId, nowMs) {
  return {
    hostId,
    displayName: hostId,
    adapterType: 'copilot-cli',
    online: true,
    health: 'healthy',
    lastSeenAt: new Date(nowMs).toISOString(),
    capabilities: { readonly: true, github: true, superMaster: true },
    controlPlane: { autoUpdateEnabled: true, sdkAvailable: true, readonlyCapable: true },
    workspaceTree: [{ workspaceId: 'ws', path: 'C:\\work\\repo', git: { repo: 'org/repo' } }],
    mcpServers: [],
  };
}

test('Red->Green #1: Worker auto-update restart interruption is bounded recoverable without burning verificationAttempts or triageAttempts', async () => {
  const nowMs = Date.UTC(2026, 11, 15, 4, 0, 0);
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_restart',
    hostId: 'h1',
    memberId: MEMBER.memberId,
    isSuperMaster: true,
    title: 'SM',
  });
  const wo = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_restart_1',
    roomId: sm.sessionId,
    title: 'Worker restart test',
    prompt: 'Fix issue',
    status: 'completed',
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    batchAttempt: 1,
    verificationAttempts: 0,
    triageAttempts: 0,
    maxTriageAttempts: 2,
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'completed',
        resultPreview: '⚠️ 宿主机 Copilot Worker 重启，本轮执行被中断，请重新发送或继续追问。',
      },
    },
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
  });

  const precheck = runStage1DeterministicPrecheck(wo, { hostSnapshot: [{ hostId: 'h1', online: true }] });
  assert.equal(precheck.passed, false);
  assert.equal(precheck.hostRestartInterrupted, true, 'Stage-1 precheck must classify worker restart interruption');
  assert.equal(precheck.recoveryClass, 'host_restart_recoverable');

  const reworks = [];
  const res = await startIsolatedVerification({
    store,
    roomId: sm.sessionId,
    workOrder: wo,
    smSession: sm,
    policy: { parallelVerification: true },
    hosts: [makeHealthyHost('h1', nowMs), makeHealthyHost('h2', nowMs)],
    member: MEMBER,
    dispatch: async () => ({ sent: true }),
    send: async () => ({ sent: true }),
    wakeTriage: async () => { assert.fail('First host-restart recovery must not escalate to leadTriage'); },
    triggerRework: async (order) => {
      reworks.push(order);
      return order;
    },
  });

  assert.equal(res.workOrder.verificationAttempts, 0, 'Host restart interruption must not burn verificationAttempts');
  assert.equal(res.workOrder.triageAttempts || 0, 0, 'Host restart interruption must not burn triageAttempts');
  assert.equal(res.workOrder.hostRestartRecovery?.count, 1);
  assert.equal(res.workOrder.verificationReworkPending, true);
  assert.equal(reworks.length, 1);

  // Clean rework append after Round-1 host restart must NOT remain classified as hostRestartInterrupted
  const reworkedOrder = {
    ...wo,
    appends: [{
      appendId: 'app_rework_clean',
      targetHostId: 'h1',
      status: 'completed',
      resultPreview: '已完成修复提交 abcdef1234567890abcdef1234567890abcdef12，测试全部通过（VERDICT: PASS）。',
    }],
  };
  const reworkPrecheck = runStage1DeterministicPrecheck(reworkedOrder, { hostSnapshot: [{ hostId: 'h1', online: true }] });
  assert.equal(reworkPrecheck.hostRestartInterrupted, false, 'Clean rework append must supersede stale Round-1 host restart preview');
  assert.equal(reworkPrecheck.passed, true, 'Clean rework append must pass Stage-1 precheck');

  // Direct planLeadTriage on a host-restart failure must also preserve triageAttempts within bounded budget
  const failedRestartOrder = {
    roomId: sm.sessionId,
    workOrderId: 'wo_restart_2',
    status: 'failed',
    error: '宿主机 Copilot Worker 重启，本轮执行被中断',
    triageAttempts: 0,
    maxTriageAttempts: 2,
    targetHostIds: ['h1'],
    nodes: { h1: { hostId: 'h1', status: 'failed', error: '宿主机 Copilot Worker 重启，本轮执行被中断' } },
  };
  const triagePatch = planLeadTriage(failedRestartOrder, {
    failureKey: 'exec:1',
    reason: '宿主机 Copilot Worker 重启，本轮执行被中断',
  });
  assert.ok(triagePatch, 'planLeadTriage should return a bounded recovery patch');
  assert.equal(triagePatch.triageAttempts, 0, 'Host restart must not burn triageAttempts');
  assert.equal(triagePatch.hostRestartRecoveryAttempts, 1);
  assert.equal(triagePatch.triageState, LEAD_TRIAGE);

  // Bounded: after 2 host-restart recoveries, a 3rd consumes triageAttempts normally
  const exhaustedRestartOrder = {
    ...failedRestartOrder,
    hostRestartRecoveryAttempts: 2,
    triageHistory: [
      { failureKey: 'exec:1', roomId: sm.sessionId, workOrderId: 'wo_restart_2' },
      { failureKey: 'exec:2', roomId: sm.sessionId, workOrderId: 'wo_restart_2' },
    ],
  };
  const thirdPatch = planLeadTriage(exhaustedRestartOrder, {
    failureKey: 'exec:3',
    reason: '宿主机 Copilot Worker 重启，本轮执行被中断',
  });
  assert.equal(thirdPatch.triageAttempts, 1, 'After bounded host-restart recoveries are exhausted, triageAttempts must advance');
});

test('Red->Green #2: workOrderFollowup only defers during active handback lease and wakes with bounded backoff after expiry', async () => {
  const baseMs = Date.UTC(2026, 11, 15, 5, 0, 0);
  const store = new MemoryStore();
  const sm = await store.createSession({
    sessionId: 'sm_fu',
    hostId: 'h1',
    memberId: MEMBER.memberId,
    isSuperMaster: true,
    title: 'SM Followup',
  });
  const wo = await store.createWorkOrder(sm.sessionId, {
    workOrderId: 'wo_fu_1',
    roomId: sm.sessionId,
    title: 'Followup lease test',
    status: 'failed',
    verificationStatus: LEAD_TRIAGE_INCOMPLETE,
    triageState: '',
    triageAttempts: 1,
    triageParentHandbackAttempt: 0,
    triageParentHandbackLeaseUntil: baseMs + 60_000,
    lastTriagedAt: new Date(baseMs - 5 * 60_000).toISOString(),
    dispatchedBySuperMasterSessionId: sm.sessionId,
    targetHostIds: ['h1'],
    configSnapshot: { projectRepo: { repo: 'org/repo' } },
  });
  await registerWorkOrderFollowup(store, sm.sessionId, wo.workOrderId, {
    precondition: { kind: 'verified' },
    nextGoal: '继续推进后续步骤',
    ownerMemberId: MEMBER.memberId,
    ownerSuperMasterSessionId: sm.sessionId,
    nowMs: baseMs,
  });

  // 1) Active handback lease -> must defer
  const activeOrder = await store.getWorkOrder(sm.sessionId, wo.workOrderId);
  assert.equal(shouldDeferToLeadTriage(activeOrder, baseMs), true);
  const dispatched = [];
  const fakeDispatch = async (s, hostId, envelope, opts) => {
    if (opts?.authorizeDispatch && !(await opts.authorizeDispatch())) return { sent: false, reason: 'unauthorized' };
    if (opts?.beforeSend && !(await opts.beforeSend())) return { sent: false };
    dispatched.push({ hostId, envelope });
    return { sent: true };
  };
  await reconcileWorkOrderFollowup({
    store,
    order: activeOrder,
    nowMs: baseMs,
    dispatch: fakeDispatch,
    authorizeRunner: async () => true,
    buildRunnerContext: async (runner) => ({ runnerSession: runner, policy: {} }),
  });
  assert.equal(dispatched.length, 0, 'Must defer while handback lease is active');

  // 2) Expired handback lease -> must NOT stay stuck at wakeAttempts=0; wakes parent immediately
  const expiredNowMs = baseMs + 61_000;
  assert.equal(shouldDeferToLeadTriage(activeOrder, expiredNowMs), false, 'Expired handback lease must not defer');
  const woken = await reconcileWorkOrderFollowup({
    store,
    order: activeOrder,
    nowMs: expiredNowMs,
    dispatch: fakeDispatch,
    authorizeRunner: async () => true,
    buildRunnerContext: async (runner) => ({ runnerSession: runner, policy: {} }),
  });
  assert.equal(dispatched.length, 1, 'Must wake parent once handback lease expires');
  assert.equal(woken.followupHook.wakeAttempts, 1, 'wakeAttempts must advance from 0 to 1');
  assert.equal(woken.followupHook.status, FOLLOWUP_STATUSES.ENQUEUED);
});

test('Red->Green #3: missedHandoffs recovers inherited maxed triageAttempts and un-cleared expired handback leases', async () => {
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([MEMBER]);
  try {
    const nowMs = Date.UTC(2026, 11, 15, 6, 0, 0);
    const store = new MemoryStore();
    await store.saveAgentNode({ agentId: 'h1', adapterType: 'copilot-cli', allowedMembers: [MEMBER.memberId] });
    await store.upsertHost(makeHealthyHost('h1', nowMs));
    const sm = await store.createSession({
      sessionId: 'sm_mh',
      hostId: 'h1',
      memberId: MEMBER.memberId,
      isSuperMaster: true,
      title: 'SM Missed Handoffs',
    });

    // Case A: Inherited maxed triageAttempts (2/2), never handed back (no triageParentHandbackAt/Attempt/Delivery)
    const inheritedMaxed = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_mh_maxed',
      roomId: sm.sessionId,
      title: 'Inherited maxed triage',
      status: 'failed',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageState: '',
      triageAttempts: 2,
      maxTriageAttempts: 2,
      triageParentHandbackLeaseUntil: 0,
      lastTriagedAt: new Date(nowMs - 20 * 60_000).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });

    // Case B: Un-cleared expired handback lease (non-zero timestamp <= nowMs)
    const expiredLease = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_mh_lease',
      roomId: sm.sessionId,
      title: 'Expired non-zero handback lease',
      status: 'failed',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageState: '',
      triageAttempts: 1,
      maxTriageAttempts: 2,
      triageParentHandbackAttempt: 0,
      triageParentHandbackLeaseUntil: nowMs - 60_000,
      lastTriagedAt: new Date(nowMs - 20 * 60_000).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });

    // Case C: Active unexpired lease -> must NOT be disturbed
    const activeLease = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_mh_active',
      roomId: sm.sessionId,
      title: 'Active handback lease',
      status: 'failed',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageState: '',
      triageAttempts: 1,
      maxTriageAttempts: 2,
      triageParentHandbackAttempt: 0,
      triageParentHandbackLeaseUntil: nowMs + 60_000,
      lastTriagedAt: new Date(nowMs - 20 * 60_000).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });

    const wokenIds = [];
    for (const order of [inheritedMaxed, expiredLease, activeLease]) await reconcileMissedHandoff({
      store,
      room: sm,
      order,
      nowMs,
      loadNodeAndHostMaps: async () => ({
        nodeMap: new Map([['h1', await store.getAgentNode('h1')]]),
        hostMap: new Map([['h1', makeHealthyHost('h1', nowMs)]]),
      }),
      wakeTriage: async (_s, order) => { wokenIds.push(order.workOrderId); return order; },
      resumePreparation: async () => {},
      send: async () => ({ sent: true }),
    });

    assert.ok(wokenIds.includes('wo_mh_maxed'), 'Must recover inherited maxed triageAttempts stalled handback');
    assert.ok(wokenIds.includes('wo_mh_lease'), 'Must recover un-cleared expired handback lease');
    assert.ok(!wokenIds.includes('wo_mh_active'), 'Must not interfere with active unexpired lease');
    const updatedLease = await store.getWorkOrder(sm.sessionId, 'wo_mh_lease');
    assert.equal(updatedLease.triageParentHandbackLeaseUntil, 0, 'Expired lease must be cleared to 0 before handback');
  } finally {
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

test('Red->Green #4: daily_proactive persists lastSuccessAt when an unhealthy_host has no readonly route and autonomously wakes safe stalled_triage', async () => {
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([MEMBER]);
  try {
    const nowMs = Date.UTC(2026, 11, 15, 7, 0, 0);
    const store = new MemoryStore();
    resetStoreForTest(store);
    await store.saveAgentNode({ agentId: 'h1', adapterType: 'copilot-cli', allowedMembers: [MEMBER.memberId] });
    // h1 is the ONLY host for org/repo and reports sdkAvailable: false -> unroutable for readonly diagnosis
    await store.upsertHost({
      ...makeHealthyHost('h1', nowMs),
      controlPlane: { autoUpdateEnabled: true, sdkAvailable: false, readonlyCapable: false },
    });
    const sm = await store.createSession({
      sessionId: 'sm_pro',
      hostId: 'h1',
      memberId: MEMBER.memberId,
      isSuperMaster: true,
      title: 'SM Proactive',
    });
    await setSuperMasterCadence({ store, member: MEMBER, settings: { weekly_dreaming: false } });

    const stalledTriage = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_stalled_triage',
      roomId: sm.sessionId,
      title: 'Stalled triage handback',
      status: 'failed',
      verificationStatus: LEAD_TRIAGE_INCOMPLETE,
      triageState: '',
      triageAttempts: 1,
      triageParentHandbackAttempt: 0,
      triageParentHandbackLeaseUntil: 0,
      lastTriagedAt: new Date(nowMs - 15 * 60_000).toISOString(),
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });

    const scan = await scanSuperMasterProactive({ store, member: MEMBER, nowMs });
    const triageFinding = scan.findings.find((f) => f.category === 'stalled_triage' && f.workOrderId === stalledTriage.workOrderId);
    assert.ok(triageFinding, 'scanSuperMasterProactive must detect stalled_triage');
    assert.equal(triageFinding.autoFixable, true, 'Safe stalled_triage must be autoFixable');
    assert.equal(triageFinding.repairOperation, 'triage_handback_wake');

    const repairedFindings = [];
    const outcome = await runSuperMasterCadence({
      store,
      nowMs,
      members: [MEMBER],
      dispatch: async () => ({ status: 201, jsonBody: { workOrder: { workOrderId: 'diag_1', roomId: sm.sessionId } } }),
      repair: async ({ finding }) => {
        repairedFindings.push(finding);
        return { status: 200, jsonBody: { workOrder: { workOrderId: finding.workOrderId, roomId: finding.roomId } } };
      },
    });
    assert.equal(outcome.completed, 1, 'daily_proactive must complete even when unhealthy_host has no readonly route');
    assert.equal(repairedFindings.length, 1);
    assert.equal(repairedFindings[0].repairOperation, 'triage_handback_wake');
    const cadence = await getSuperMasterCadence({ store, member: MEMBER });
    assert.ok(cadence.tasks.find((t) => t.taskId === 'daily_proactive').lastSuccessAt, 'daily_proactive lastSuccessAt must be persisted');

    // Already-resolved stalled_verification (including cross-host verifier h2 != targetHostIds h1) must return 200 alreadyResolved
    await store.saveAgentNode({ agentId: 'h2', adapterType: 'copilot-cli', allowedMembers: [MEMBER.memberId] });
    await store.upsertHost(makeHealthyHost('h2', nowMs));
    const resolvedWo = await store.createWorkOrder(sm.sessionId, {
      workOrderId: 'wo_already_verified',
      roomId: sm.sessionId,
      title: 'Already verified',
      status: 'completed',
      verificationStatus: 'verified',
      verifierHostId: 'h2',
      dispatchedBySuperMasterSessionId: sm.sessionId,
      targetHostIds: ['h1'],
      configSnapshot: { projectRepo: { repo: 'org/repo' } },
    });
    const repairRes = await repairSuperMasterFinding({
      store,
      finding: {
        defect: 'stalled_verification',
        roomId: sm.sessionId,
        workOrderId: resolvedWo.workOrderId,
        targetHostId: 'h2',
      },
      member: MEMBER,
      nowMs,
    });
    assert.equal(repairRes.status, 200, 'Cross-host already-verified order must return 200 instead of 403/409 wedging daily_proactive');
    assert.equal(repairRes.jsonBody.alreadyResolved, true);
  } finally {
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

test('Red->Green #5 (+1): Guard execution nodes against premature handoff while waiting on background Critic', () => {
  const prompt = buildWorkOrderPrompt({
    workOrder: {
      title: 'Implement feature',
      prompt: 'Do the work',
      taskType: 'implementation',
      configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: 'org/repo' } },
    },
    nodeSnapshot: { workspacePath: 'C:\\work\\repo' },
    roomTitle: 'Super Master',
  });
  assert.match(prompt, /Critic.*VERDICT: PASS|后台.*Critic.*提前/, 'Work-order prompt must forbid premature handoff while waiting on background Critic');

  // Premature handoff with commit SHA but still waiting on background Critic -> blocked by Stage-1
  const prematureOrder = {
    workOrderId: 'wo_premature_critic',
    status: 'completed',
    batchAttempt: 1,
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'completed',
        resultPreview: '已完成提交 abcdef1234567890abcdef1234567890abcdef12，已启动后台独立 Critic 审查，正在等待后台 Critic 返回结果后再合入。',
      },
    },
  };
  const precheckPremature = runStage1DeterministicPrecheck(prematureOrder, { hostSnapshot: [{ hostId: 'h1', online: true }] });
  assert.equal(precheckPremature.passed, false);
  assert.equal(precheckPremature.prematureBackgroundCriticHandoff, true);

  // Completed delivery WITH VERDICT: PASS -> must NOT false-positive
  const completedOrder = {
    workOrderId: 'wo_done_critic',
    status: 'completed',
    batchAttempt: 1,
    nodes: {
      h1: {
        hostId: 'h1',
        status: 'completed',
        resultPreview: '已完成提交 abcdef1234567890abcdef1234567890abcdef12，已通过独立 Critic 审查（VERDICT: PASS），测试全部通过。',
      },
    },
  };
  const precheckCompleted = runStage1DeterministicPrecheck(completedOrder, { hostSnapshot: [{ hostId: 'h1', online: true }] });
  assert.equal(precheckCompleted.passed, true);
  assert.equal(Boolean(precheckCompleted.prematureBackgroundCriticHandoff), false);
});
