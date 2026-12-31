'use strict';

const { loadMembers, canMemberAccessAgentNode, toPublicMember } = require('./auth');
const { workOrderGeneration } = require('./dueWorkOrderSweep/classify');
const { probeWorkOrderEvidence } = require('./dueWorkOrderSweep/evidenceProbe');
const {
  DURABLE_ACTION_REPLAY_WINDOW_MS,
  DURABLE_ACTION_SCHEMA_VERSION,
  DURABLE_LIVE_ACTIONS,
  computeDurableActionSignature,
  verifySignedDurableAction,
} = require('./durableWorkflowActionAuth');
const { extractWorkOrderRepo } = require('./durableWorkOrderCutover');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { humanDecisionPatch } = require('./humanBoundaryGate');
const { canAccessLeadTriage } = require('./leadTriage');
const { SOURCE_REPO, createPostMergeDeployReader } = require('./postMergeDeployEvidence');
const { dispatchTurnStartReliably } = require('./sessionTurnDispatch');
const { getStore } = require('./store');
const { buildSuperMasterSystemPrompt, normalizeSuperMasterPolicy } = require('./superMaster');
const {
  authorizedMergeOwner,
  confirmedMergePatch,
  dispatchHostPrMerge,
  notifyVerificationEscalation,
  reconcileTier1BranchUpdate,
  startIsolatedVerification,
} = require('./superMasterVerifier');
const { sendToGroup, sendToUser } = require('./webPubSub');
const {
  FOLLOWUP_STATUSES,
  markFollowupWakePending,
  wakeWorkOrderFollowup,
} = require('./workOrderFollowup');

const MAX_APPLIED_ACTION_KEYS = 64;
const DEFAULT_GITHUB_READ_TIMEOUT_MS = 8500;

function hasAppliedActionKey(workOrder, idempotencyKey) {
  const keys = Array.isArray(workOrder?.durableAppliedActionKeys) ? workOrder.durableAppliedActionKeys : [];
  return keys.includes(idempotencyKey);
}

function appendAppliedActionKey(workOrder, idempotencyKey) {
  const existing = Array.isArray(workOrder?.durableAppliedActionKeys) ? workOrder.durableAppliedActionKeys : [];
  if (existing.includes(idempotencyKey)) return existing;
  return [...existing, idempotencyKey].slice(-MAX_APPLIED_ACTION_KEYS);
}

async function claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, extraPatch = {}) {
  const mutation = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (hasAppliedActionKey(latest, idempotencyKey)) {
      return { abort: true, result: { deduplicated: true } };
    }
    return {
      patch: {
        ...extraPatch,
        durableAppliedActionKeys: appendAppliedActionKey(latest, idempotencyKey),
        durableLastActionAt: nowIso,
        updatedAt: nowIso,
      },
      result: { deduplicated: false },
    };
  });
  return {
    deduplicated: Boolean(mutation?.result?.deduplicated),
    workOrder: mutation?.workOrder || null,
  };
}

async function releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey) {
  if (typeof store?.mutateWorkOrder !== 'function') return;
  try {
    await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
      const existing = Array.isArray(latest?.durableAppliedActionKeys) ? latest.durableAppliedActionKeys : [];
      if (!existing.includes(idempotencyKey)) return { abort: true };
      return { patch: { durableAppliedActionKeys: existing.filter((k) => k !== idempotencyKey) } };
    });
  } catch {
    // Best-effort rollback so Durable retries can re-execute after transient errors.
  }
}

function isHostOnlineAt(host, nowMs) {
  const seen = Date.parse(host?.lastSeenAt || '');
  return Number.isFinite(seen) && (nowMs - seen < HOST_ONLINE_TTL_MS);
}

function resolveMember(memberId, membersProvider) {
  const cleanId = String(memberId || '').trim();
  if (!cleanId) return null;
  const members = typeof membersProvider === 'function' ? membersProvider() : loadMembers();
  if (!Array.isArray(members) || members.length === 0) return null;
  return members.find((item) => item.memberId === cleanId) || null;
}

async function loadHostsForMember(store, member, nowMs = Date.now()) {
  const [hosts, nodes] = await Promise.all([
    typeof store.listHosts === 'function' ? store.listHosts() : [],
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
  ]);
  const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((n) => [n.agentId || n.hostId, n]));
  return (Array.isArray(hosts) ? hosts : [])
    .filter((host) => !member || canMemberAccessAgentNode(member, host.hostId, nodeMap.get(host.hostId) || null))
    .map((host) => ({
      ...host,
      online: host.online !== false && isHostOnlineAt(host, nowMs),
    }));
}

async function runProbeEvidence({ store, roomId, workOrder, nowMs, deps }) {
  const probeFn = deps.probeWorkOrderEvidence || probeWorkOrderEvidence;
  const room = typeof store.getSession === 'function' ? await store.getSession(roomId) : null;
  const hosts = typeof store.listHosts === 'function' ? await store.listHosts() : [];
  const hostMap = new Map((Array.isArray(hosts) ? hosts : []).map((h) => [h.hostId, h]));
  const probe = await probeFn({
    store,
    room,
    order: workOrder,
    generation: workOrderGeneration(workOrder),
    hostMap,
    isHostOnline: (host) => isHostOnlineAt(host, nowMs),
    nowMs,
  });

  const verdict = String(probe?.verdict || 'inconclusive');
  let outcome = 'inconclusive';
  if (verdict === 'confirmed_completed') outcome = 'confirmed_completed';
  else if (verdict === 'confirmed_not_executed') outcome = 'not_executed';

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.PROBE_EVIDENCE,
    readOnly: true,
    sideEffectExecuted: false,
    outcome,
    verdict,
    receipt: probe?.completedReceipt || null,
    evidenceGaps: Array.isArray(probe?.evidenceGaps) ? probe.evidenceGaps : [],
  };
}

async function runCheckCiStatus({ store, workOrder, payload, nowMs, deps }) {
  const repo = String(payload?.repo || extractWorkOrderRepo(workOrder) || '').trim();
  const prNumber = Number(payload?.prNumber || workOrder?.verificationPrecheck?.prReady?.prNumber || workOrder?.mergeState?.prNumber || 0);
  const headSha = String(payload?.headSha || workOrder?.verificationPrecheck?.headSha || workOrder?.mergeState?.headSha || '').trim();

  if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1 || !headSha) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.CHECK_CI_STATUS,
      readOnly: true,
      sideEffectExecuted: false,
      status: 'in_flight',
      headSha: headSha || null,
      reason: 'incomplete_pr_binding',
    };
  }

  const readerFactory = deps.createGitHubIssueReader || createGitHubIssueReader;
  const reader = readerFactory(repo, { signal: AbortSignal.timeout(DEFAULT_GITHUB_READ_TIMEOUT_MS) });

  if (payload?.stage === 'tier1_sync' && workOrder?.mergeState?.status === 'waiting_sync_ci') {
    const reconcileFn = deps.reconcileTier1BranchUpdate || reconcileTier1BranchUpdate;
    const updated = await reconcileFn({ store, order: workOrder, reader, nowMs });
    const mergeStatus = String(updated?.mergeState?.status || '').toLowerCase();
    const status = mergeStatus === 'sync_ready' ? 'sync_ready' : mergeStatus === 'failed' ? 'failed' : 'in_flight';
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.CHECK_CI_STATUS,
      readOnly: true,
      sideEffectExecuted: false,
      status,
      headSha: updated?.mergeState?.headSha || headSha,
    };
  }

  const liveE2e = workOrder?.verificationPrecheck?.prReady?.live_e2e;
  const ci = await reader.verifyPremerge({ prNumber, headSha, live_e2e: liveE2e });
  let status = 'in_flight';
  if (ci?.status === 'passed') status = 'passed';
  else if (ci?.status !== 'pending' && !ci?.retryable) status = 'failed';

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.CHECK_CI_STATUS,
    readOnly: true,
    sideEffectExecuted: false,
    status,
    headSha,
    runId: ci?.runId || null,
    reason: ci?.reason || ci?.status || null,
  };
}

async function runDispatchCriticTurn({ store, roomId, workOrderId, workOrder, idempotencyKey, nowMs, nowIso, deps }) {
  const claim = await claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, {
    durableState: 'CriticReview',
  });
  if (claim.deduplicated) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
      deduplicated: true,
      sideEffectExecuted: false,
    };
  }

  try {
    const targetOrder = claim.workOrder || workOrder;
    const smSessionId = targetOrder.dispatchedBySuperMasterSessionId || roomId;
    const smSession = typeof store.getSession === 'function' ? await store.getSession(smSessionId) : null;
    const member = resolveMember(smSession?.memberId || targetOrder.createdBy?.memberId, deps.loadMembers);
    if (!member) {
      await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
      return {
        ok: true,
        action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
        deduplicated: false,
        sideEffectExecuted: false,
        dispatched: false,
        reason: 'member_not_found',
      };
    }
    const hosts = await loadHostsForMember(store, member, nowMs);
    const policy = normalizeSuperMasterPolicy(smSession?.superMasterPolicy || {});
    const startVerification = deps.startIsolatedVerification || startIsolatedVerification;
    const dispatchFn = deps.dispatchTurnStart || ((s, h, envlp, opts) => dispatchTurnStartReliably(
      s, h, envlp, { ...opts, requireDurability: true },
    ));
    const result = await startVerification({
      store,
      roomId,
      workOrder: targetOrder,
      smSession,
      policy,
      hosts,
      member,
      dispatch: dispatchFn,
      send: deps.sendToGroup || sendToGroup,
    });

    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
      deduplicated: false,
      sideEffectExecuted: true,
      dispatched: Boolean(result?.started || result?.ok || result?.verificationRunId),
      verificationRunId: result?.verificationRunId || result?.workOrder?.verificationRunId || null,
    };
  } catch (err) {
    await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
    throw err;
  }
}

async function runDispatchReworkTurn({ store, roomId, workOrderId, workOrder, idempotencyKey, payload, nowIso, deps }) {
  const reworkAttempt = Number(payload?.detail?.reworkAttempt || (workOrder?.durableReworkAttempt || 0) + 1);
  if (hasAppliedActionKey(workOrder, idempotencyKey)) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
      deduplicated: true,
      sideEffectExecuted: false,
    };
  }

  const returnRework = deps.returnVerifierRework || (() => {
    try {
      return require('../functions/workOrders').returnVerifierRework;
    } catch {
      return null;
    }
  })();

  let smSession = null;
  let member = null;
  if (typeof returnRework === 'function' && workOrder.verificationReworkPending) {
    const smSessionId = workOrder.dispatchedBySuperMasterSessionId || roomId;
    smSession = typeof store.getSession === 'function' ? await store.getSession(smSessionId) : null;
    member = resolveMember(smSession?.memberId || workOrder.createdBy?.memberId, deps.loadMembers);
    if (!member) {
      return {
        ok: true,
        action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
        deduplicated: false,
        sideEffectExecuted: false,
        dispatched: false,
        reason: 'member_not_found',
        reworkAttempt,
      };
    }
  }

  const claim = await claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, {
    durableState: 'ReworkLoop',
    durableReworkAttempt: reworkAttempt,
    verificationStatus: 'pending_delivery',
  });
  if (claim.deduplicated) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
      deduplicated: true,
      sideEffectExecuted: false,
    };
  }

  try {
    const targetOrder = claim.workOrder || workOrder;
    let dispatched = false;
    if (typeof returnRework === 'function' && targetOrder.verificationReworkPending && member) {
      await returnRework(store, targetOrder, {
        ok: true,
        actorType: 'host',
        member,
        hostId: smSession?.hostId || '',
        delegatedBySuperMaster: true,
        dispatchSource: 'durable_live_rework',
        requestedByHostId: smSession?.hostId || '',
      });
      dispatched = true;
    }

    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN,
      deduplicated: false,
      sideEffectExecuted: true,
      dispatched,
      reworkAttempt,
    };
  } catch (err) {
    await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
    throw err;
  }
}

async function runDispatchZeroLlmMerge({ store, roomId, workOrderId, workOrder, idempotencyKey, nowMs, nowIso, deps }) {
  const claim = await claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, {
    durableState: 'ZeroLlmMerge',
  });
  if (claim.deduplicated) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
      deduplicated: true,
      sideEffectExecuted: false,
    };
  }

  try {
    const targetOrder = claim.workOrder || workOrder;
    const ownerFn = deps.authorizedMergeOwner || authorizedMergeOwner;
    const parent = await ownerFn(store, targetOrder);
    if (!parent?.memberId) {
      await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
      return {
        ok: true,
        action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
        deduplicated: false,
        sideEffectExecuted: false,
        dispatched: false,
        reason: 'merge_owner_unauthorized',
      };
    }
    const member = resolveMember(parent.memberId, deps.loadMembers);
    if (!member) {
      await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
      return {
        ok: true,
        action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
        deduplicated: false,
        sideEffectExecuted: false,
        dispatched: false,
        reason: 'member_not_found',
      };
    }
    const mergeFn = deps.dispatchHostPrMerge || dispatchHostPrMerge;
    const rawResult = await mergeFn({
      store,
      workOrder: targetOrder,
      member,
      sendToUser: deps.sendToUser || sendToUser,
      nowMs,
    });
    let mergedOrder = rawResult?.workOrder || targetOrder;
    let mergeResult = rawResult;
    if (rawResult?.dispatched === false
      && ['stale_review_base', 'missing_independent_review_for_base'].includes(rawResult.reason)) {
      const { triggerImmediateStaleBaseReverification } = require('./workOrderMergeReconciliation');
      const triggerVerification = deps.triggerSuperMasterWorkOrderVerification
        || require('../functions/workOrders').triggerSuperMasterWorkOrderVerification;
      const immediate = await triggerImmediateStaleBaseReverification({
        store, roomId, workOrder: mergedOrder, mergeDispatch: rawResult, triggerVerification, nowMs,
      });
      mergedOrder = immediate.workOrder;
      mergeResult = immediate.mergeDispatch;
    }

    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
      deduplicated: false,
      sideEffectExecuted: true,
      dispatched: Boolean(mergeResult?.dispatched || mergeResult?.ok || mergedOrder?.mergeState?.status === 'merging'),
      mergeStatus: mergedOrder?.mergeState?.status || null,
      ...(mergeResult?.reason ? { reason: mergeResult.reason } : {}),
      ...(mergeResult?.reverificationTriggered ? { reverificationTriggered: true } : {}),
      ...(mergeResult?.reworkTriggered ? { reworkTriggered: true } : {}),
      ...(mergeResult?.reconciledExternalMerge ? { reconciledExternalMerge: true } : {}),
      ...(mergeResult?.verificationStatus ? { verificationStatus: mergeResult.verificationStatus } : {}),
    };
  } catch (err) {
    await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
    throw err;
  }
}

async function runReadGitHubMerge({ store, roomId, workOrderId, workOrder, payload, nowMs, nowIso, deps }) {
  const merge = workOrder?.mergeState || {};
  const repo = String(payload?.repo || merge.repo || extractWorkOrderRepo(workOrder) || '').trim();
  const prNumber = Number(payload?.prNumber || merge.prNumber || workOrder?.verificationPrecheck?.prReady?.prNumber || 0);
  const headSha = String(payload?.headSha || merge.headSha || workOrder?.verificationPrecheck?.headSha || '').trim();
  const dispatchedAt = merge.dispatchedAt || workOrder?.createdAt || nowIso;

  if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1 || !headSha) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.READ_GITHUB_MERGE,
      readOnly: true,
      sideEffectExecuted: false,
      merged: false,
      mergeCommitSha: null,
      reason: 'invalid_merge_binding',
      attempt: Number(payload?.attempt || 1),
    };
  }

  const readerFactory = deps.createGitHubIssueReader || createGitHubIssueReader;
  const reader = readerFactory(repo, { signal: AbortSignal.timeout(DEFAULT_GITHUB_READ_TIMEOUT_MS) });
  const receipt = await reader.readMergeReceipt({ prNumber, headSha, dispatchedAt }, nowMs);

  if (receipt?.mergeCommitSha && typeof store.mutateWorkOrder === 'function') {
    await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
      if (!latest?.mergeState || (latest.mergeState.status === 'merged' && latest.mergeState.mergeCommitSha)) {
        return { abort: true };
      }
      return {
        patch: confirmedMergePatch(latest, { ...receipt, verifiedAt: nowIso, source: 'github_pull_request' }),
      };
    });
  }

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.READ_GITHUB_MERGE,
    readOnly: true,
    sideEffectExecuted: false,
    merged: Boolean(receipt?.mergeCommitSha),
    mergeCommitSha: receipt?.mergeCommitSha || null,
    reason: receipt?.reason || null,
    attempt: Number(payload?.attempt || 1),
  };
}

async function runVerifyDeployProof({ workOrder, payload, env, nowMs, deps }) {
  const repo = String(payload?.repo || extractWorkOrderRepo(workOrder) || '').trim();
  const mergeCommitSha = String(payload?.mergeCommitSha || workOrder?.mergeState?.mergeCommitSha || '').trim();

  if (!mergeCommitSha || repo !== SOURCE_REPO) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF,
      readOnly: true,
      sideEffectExecuted: false,
      status: 'not_applicable',
      deployCommitSha: null,
    };
  }

  const readerFactory = deps.createPostMergeDeployReader || createPostMergeDeployReader;
  const reader = readerFactory({
    env,
    fetchImpl: deps.fetchImpl || globalThis.fetch,
    signal: AbortSignal.timeout(DEFAULT_GITHUB_READ_TIMEOUT_MS),
    nowMs,
  });

  if (!reader?.enabled) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF,
      readOnly: true,
      sideEffectExecuted: false,
      status: 'not_applicable',
      deployCommitSha: null,
    };
  }

  const deployed = await reader.liveDeployment();
  if (deployed?.sha) {
    const cmp = await reader.compare(mergeCommitSha, deployed.sha);
    if (cmp === 'identical' || cmp === 'ahead') {
      return {
        ok: true,
        action: DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF,
        readOnly: true,
        sideEffectExecuted: false,
        status: 'confirmed',
        deployCommitSha: deployed.sha,
      };
    }
  }

  const runState = typeof reader.deployRun === 'function' ? await reader.deployRun() : null;
  const failedForCommit = Array.isArray(runState?.failures)
    && runState.failures.some((item) => item?.sha === mergeCommitSha);

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF,
    readOnly: true,
    sideEffectExecuted: false,
    status: failedForCommit ? 'failed' : 'pending',
    deployCommitSha: deployed?.sha || null,
  };
}

async function runProjectBlockedHandoff({ store, roomId, workOrderId, workOrder, idempotencyKey, payload, nowIso, deps }) {
  const blockedReason = String(payload?.detail?.blockedReason || 'durable_blocked_handoff').trim();
  const claim = await claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, {
    ...humanDecisionPatch({
      blockerCategory: 'durable_blocked_handoff',
      reason: blockedReason,
      source: 'durable_v1',
    }),
    durableState: 'BlockedHandoff',
    durableBlockedReason: blockedReason,
  });
  if (claim.deduplicated) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF,
      deduplicated: true,
      sideEffectExecuted: false,
      blockedReason,
    };
  }

  try {
    const notifyFn = deps.notifyVerificationEscalation || notifyVerificationEscalation;
    const sendFn = deps.sendToGroup || sendToGroup;
    let notified = false;
    if (typeof notifyFn === 'function') {
      await notifyFn(store, claim.workOrder || workOrder, sendFn);
      const after = typeof store.getWorkOrder === 'function' ? await store.getWorkOrder(roomId, workOrderId) : null;
      notified = after ? after.verificationAlertPending === false : true;
    }

    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF,
      deduplicated: false,
      sideEffectExecuted: true,
      notified,
      blockedReason,
    };
  } catch (err) {
    await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
    throw err;
  }
}

async function runEmitFollowupWake({ store, roomId, workOrderId, workOrder, idempotencyKey, payload, nowMs, nowIso, deps }) {
  const claim = await claimActionIdempotency(store, roomId, workOrderId, idempotencyKey, nowIso, {
    durableState: 'Completed',
    durableCompletedAt: nowIso,
  });
  if (claim.deduplicated) {
    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      deduplicated: true,
      sideEffectExecuted: false,
      wakeupTriggered: false,
    };
  }

  try {
    const targetOrder = claim.workOrder || workOrder;
    let wakeupTriggered = false;
    const hookStatus = targetOrder?.followupHook?.status;
    if (hookStatus === FOLLOWUP_STATUSES.REGISTERED || hookStatus === FOLLOWUP_STATUSES.WAKE_PENDING) {
      const markFn = deps.markFollowupWakePending || markFollowupWakePending;
      const wakeFn = deps.wakeWorkOrderFollowup || wakeWorkOrderFollowup;
      let orderToWake = null;
      if (hookStatus === FOLLOWUP_STATUSES.REGISTERED) {
        const marked = await markFn(store, roomId, workOrderId, { terminalOnly: false, nowMs });
        if (marked?.triggered) orderToWake = marked.workOrder || targetOrder;
      } else if (!(Number(targetOrder.followupHook.wakeLeaseUntil || 0) > nowMs)
        && !(Number(targetOrder.followupHook.fallbackBackoffUntil || 0) > nowMs)) {
        orderToWake = targetOrder;
      }
      if (orderToWake && typeof wakeFn === 'function') {
        const authorizeRunner = deps.authorizeRunner || (async (session, bound) => {
          const member = resolveMember(session?.memberId, deps.loadMembers);
          if (!member || !session?.hostId) return false;
          const [hosts, nodes] = await Promise.all([
            loadHostsForMember(store, member, nowMs),
            typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
          ]);
          if (!hosts.some((h) => h.hostId === session.hostId && h.online)) return false;
          const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((n) => [n.agentId || n.hostId, n]));
          return canAccessLeadTriage(store, member, session, bound || targetOrder, nodeMap);
        });
        const buildRunnerContext = deps.buildRunnerContext || (async (session) => {
          const member = resolveMember(session?.memberId, deps.loadMembers);
          const host = member && session?.hostId && typeof store.getHost === 'function'
            ? await store.getHost(session.hostId)
            : null;
          if (!member || !host) return null;
          const policy = normalizeSuperMasterPolicy(session?.superMasterPolicy || {});
          return {
            runnerSession: session,
            member: toPublicMember(member),
            policy,
            superMasterSystemPrompt: buildSuperMasterSystemPrompt(policy),
            handoverContext: '',
          };
        });
        await wakeFn({
          store,
          order: orderToWake,
          nowMs,
          dispatch: deps.dispatchTurnStart || dispatchTurnStartReliably,
          authorizeRunner,
          buildRunnerContext,
        });
        wakeupTriggered = true;
      }
    }

    return {
      ok: true,
      action: DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE,
      deduplicated: false,
      sideEffectExecuted: true,
      wakeupTriggered,
      urgent: Boolean(payload?.detail?.urgent),
    };
  } catch (err) {
    await releaseActionIdempotency(store, roomId, workOrderId, idempotencyKey);
    throw err;
  }
}

async function executeDurableWorkflowAction(body, deps = {}) {
  const store = deps.store || getStore();
  const env = deps.env || process.env;
  const nowMs = deps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { action, roomId, workOrderId, idempotencyKey, payload = {} } = body;

  const workOrder = typeof store.getWorkOrder === 'function'
    ? await store.getWorkOrder(roomId, workOrderId)
    : null;
  if (!workOrder || workOrder.roomId !== roomId) {
    return {
      status: 404,
      jsonBody: { ok: false, error: 'Work order not found.', code: 'NOT_FOUND' },
    };
  }

  const ctx = { store, env, roomId, workOrderId, workOrder, idempotencyKey, payload, nowMs, nowIso, deps };

  let result;
  switch (action) {
    case DURABLE_LIVE_ACTIONS.PROBE_EVIDENCE:
      result = await runProbeEvidence(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.CHECK_CI_STATUS:
      result = await runCheckCiStatus(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN:
      result = await runDispatchCriticTurn(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.DISPATCH_REWORK_TURN:
      result = await runDispatchReworkTurn(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE:
      result = await runDispatchZeroLlmMerge(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.READ_GITHUB_MERGE:
      result = await runReadGitHubMerge(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.VERIFY_DEPLOY_PROOF:
      result = await runVerifyDeployProof(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF:
      result = await runProjectBlockedHandoff(ctx);
      break;
    case DURABLE_LIVE_ACTIONS.EMIT_FOLLOWUP_WAKE:
      result = await runEmitFollowupWake(ctx);
      break;
    default:
      return {
        status: 400,
        jsonBody: { ok: false, error: `Unsupported action: ${action}`, code: 'INVALID_REQUEST' },
      };
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ...result,
      instanceId: body.instanceId,
      roomId,
      workOrderId,
      idempotencyKey,
    },
  };
}

async function handleDurableWorkflowAction(request, contextOrOptions = {}) {
  const opts = contextOrOptions && typeof contextOrOptions === 'object' ? contextOrOptions : {};
  const env = opts.env || process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const secret = String(env?.HUB_DURABLE_BRIDGE_SECRET || '').trim();

  if (!secret) {
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: false, error: 'Durable bridge secret not configured.', code: 'BRIDGE_SECRET_UNCONFIGURED' },
    };
  }

  let body = null;
  try {
    if (typeof request?.json === 'function') {
      body = await request.json();
    } else if (request?.body && typeof request.body === 'object') {
      body = request.body;
    }
  } catch {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: false, error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
    };
  }

  const verification = verifySignedDurableAction(body, {
    secret,
    nowMs,
    headers: request?.headers || null,
  });
  if (!verification.valid) {
    return {
      status: verification.status,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ok: false,
        error: `Durable action verification failed: ${verification.reason}`,
        code: verification.code,
        reason: verification.reason,
      },
    };
  }

  return executeDurableWorkflowAction(body, {
    ...opts,
    env,
    nowMs,
  });
}

module.exports = {
  DURABLE_ACTION_SCHEMA_VERSION,
  DURABLE_ACTION_REPLAY_WINDOW_MS,
  DURABLE_LIVE_ACTIONS,
  computeDurableActionSignature,
  verifySignedDurableAction,
  executeDurableWorkflowAction,
  handleDurableWorkflowAction,
};
