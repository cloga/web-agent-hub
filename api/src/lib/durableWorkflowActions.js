'use strict';

const crypto = require('node:crypto');
const { loadMembers, canMemberAccessAgentNode } = require('./auth');
const { probeWorkOrderEvidence } = require('./dueWorkOrderSweep/evidenceProbe');
const { buildWorkOrderInstanceId, stableStringify } = require('./durableWorkflowBridge');
const { extractWorkOrderRepo } = require('./durableWorkOrderCutover');
const { createGitHubIssueReader } = require('./githubIssueEvidence');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { SOURCE_REPO, createPostMergeDeployReader } = require('./postMergeDeployEvidence');
const { dispatchTurnStartReliably } = require('./sessionTurnDispatch');
const { getStore } = require('./store');
const { normalizeSuperMasterPolicy } = require('./superMaster');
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

const DURABLE_ACTION_SCHEMA_VERSION = 1;
const DURABLE_ACTION_REPLAY_WINDOW_MS = 5 * 60 * 1000;
const MAX_APPLIED_ACTION_KEYS = 64;
const DEFAULT_GITHUB_READ_TIMEOUT_MS = 8500;

const DURABLE_LIVE_ACTIONS = Object.freeze({
  PROBE_EVIDENCE: 'ProbeEvidence',
  CHECK_CI_STATUS: 'CheckCiStatus',
  DISPATCH_CRITIC_TURN: 'DispatchCriticTurn',
  DISPATCH_REWORK_TURN: 'DispatchReworkTurn',
  DISPATCH_ZERO_LLM_MERGE: 'DispatchZeroLlmMerge',
  READ_GITHUB_MERGE: 'ReadGitHubMerge',
  VERIFY_DEPLOY_PROOF: 'VerifyDeployProof',
  PROJECT_BLOCKED_HANDOFF: 'ProjectBlockedHandoff',
  EMIT_FOLLOWUP_WAKE: 'EmitFollowupWake',
});

const ALLOWED_LIVE_ACTIONS = new Set(Object.values(DURABLE_LIVE_ACTIONS));

function computeDurableActionSignature(unsignedBody, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('HUB_DURABLE_BRIDGE_SECRET is required to verify durable workflow actions.');
  }
  const canonical = stableStringify({
    schemaVersion: unsignedBody.schemaVersion,
    action: unsignedBody.action,
    instanceId: unsignedBody.instanceId,
    roomId: unsignedBody.roomId,
    workOrderId: unsignedBody.workOrderId,
    idempotencyKey: unsignedBody.idempotencyKey,
    emittedAt: unsignedBody.emittedAt,
    emittedAtMs: unsignedBody.emittedAtMs,
    payload: unsignedBody.payload,
  });
  const hex = crypto.createHmac('sha256', cleanSecret).update(canonical, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '').trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lower) return String(value || '').trim();
  }
  return '';
}

function verifySignedDurableAction(body, {
  secret,
  nowMs = Date.now(),
  maxSkewMs = DURABLE_ACTION_REPLAY_WINDOW_MS,
  headers = null,
} = {}) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    return { valid: false, status: 503, code: 'BRIDGE_SECRET_UNCONFIGURED', reason: 'missing_secret' };
  }
  if (!body || typeof body !== 'object') {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'invalid_body' };
  }
  if (body.schemaVersion !== DURABLE_ACTION_SCHEMA_VERSION) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'unsupported_schema_version' };
  }
  if (!ALLOWED_LIVE_ACTIONS.has(body.action)) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'unsupported_action' };
  }
  let expectedInstanceId;
  try {
    expectedInstanceId = buildWorkOrderInstanceId(body.roomId, body.workOrderId);
  } catch {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'invalid_identifiers' };
  }
  if (body.instanceId !== expectedInstanceId) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'instance_id_mismatch' };
  }
  if (!String(body.idempotencyKey || '').trim()) {
    return { valid: false, status: 400, code: 'INVALID_REQUEST', reason: 'missing_idempotency_key' };
  }

  const emittedAtMs = Number(body.emittedAtMs);
  if (!Number.isFinite(emittedAtMs)) {
    return { valid: false, status: 401, code: 'INVALID_TIMESTAMP', reason: 'invalid_timestamp' };
  }
  if (Math.abs(Number(nowMs) - emittedAtMs) > Number(maxSkewMs)) {
    return { valid: false, status: 401, code: 'REPLAY_WINDOW_EXCEEDED', reason: 'replay_window_exceeded' };
  }

  const headerTimestamp = readHeader(headers, 'x-hub-durable-timestamp');
  if (headerTimestamp && Number(headerTimestamp) !== emittedAtMs) {
    return { valid: false, status: 401, code: 'INVALID_TIMESTAMP', reason: 'header_timestamp_mismatch' };
  }

  const providedSig = String(body.signature || readHeader(headers, 'x-hub-durable-signature') || '');
  if (!providedSig.startsWith('sha256=')) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'invalid_signature_format' };
  }
  const headerSig = readHeader(headers, 'x-hub-durable-signature');
  if (headerSig && body.signature && headerSig !== body.signature) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'header_signature_mismatch' };
  }

  const expectedSig = computeDurableActionSignature(body, cleanSecret);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE', reason: 'signature_mismatch' };
  }

  return { valid: true, status: 200, code: null, reason: null };
}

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

function resolveMember(memberId, membersProvider) {
  const members = typeof membersProvider === 'function' ? membersProvider() : loadMembers();
  if (!Array.isArray(members) || members.length === 0) return null;
  if (memberId) {
    const exact = members.find((item) => item.memberId === memberId);
    if (exact) return exact;
  }
  return members.find((item) => item.role === 'owner') || members[0] || null;
}

async function loadHostsForMember(store, member) {
  const [hosts, nodes] = await Promise.all([
    typeof store.listHosts === 'function' ? store.listHosts() : [],
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
  ]);
  const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((n) => [n.hostId, n]));
  return (Array.isArray(hosts) ? hosts : []).filter((host) => (
    !member || canMemberAccessAgentNode(member, host.hostId, nodeMap.get(host.hostId) || null)
  ));
}

async function runProbeEvidence({ store, roomId, workOrderId, workOrder, nowMs, deps }) {
  const probeFn = deps.probeWorkOrderEvidence || probeWorkOrderEvidence;
  const room = typeof store.getSession === 'function' ? await store.getSession(roomId) : null;
  const hosts = typeof store.listHosts === 'function' ? await store.listHosts() : [];
  const hostMap = new Map((Array.isArray(hosts) ? hosts : []).map((h) => [h.hostId, h]));
  const isHostOnline = (host) => {
    const seen = Date.parse(host?.lastSeenAt || '');
    return Number.isFinite(seen) && (nowMs - seen < HOST_ONLINE_TTL_MS);
  };
  const probe = await probeFn({
    store,
    room,
    order: workOrder,
    generation: `${Number(workOrder.batchAttempt || 1)}:${Array.isArray(workOrder.appends) ? workOrder.appends.length : 0}`,
    hostMap,
    isHostOnline,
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

async function runDispatchCriticTurn({ store, roomId, workOrderId, workOrder, idempotencyKey, nowIso, deps }) {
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

  const targetOrder = claim.workOrder || workOrder;
  const smSessionId = targetOrder.dispatchedBySuperMasterSessionId || roomId;
  const smSession = typeof store.getSession === 'function' ? await store.getSession(smSessionId) : null;
  const member = resolveMember(smSession?.memberId || targetOrder.createdByMemberId, deps.loadMembers);
  const hosts = await loadHostsForMember(store, member);
  const policy = normalizeSuperMasterPolicy(smSession?.superMasterPolicy || {});

  const startVerification = deps.startIsolatedVerification || startIsolatedVerification;
  const dispatchFn = deps.dispatchTurnStart || ((s, h, envlp, opts) => dispatchTurnStartReliably(
    s, h, envlp, { ...opts, requireDurability: true },
  ));
  const sendFn = deps.sendToGroup || sendToGroup;

  const result = await startVerification({
    store,
    roomId,
    workOrder: targetOrder,
    smSession,
    policy,
    hosts,
    member,
    dispatch: dispatchFn,
    send: sendFn,
  });

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.DISPATCH_CRITIC_TURN,
    deduplicated: false,
    sideEffectExecuted: true,
    dispatched: Boolean(result?.started || result?.ok || result?.verificationRunId),
    verificationRunId: result?.verificationRunId || result?.workOrder?.verificationRunId || null,
  };
}

async function runDispatchReworkTurn({ store, roomId, workOrderId, workOrder, idempotencyKey, payload, nowIso, deps }) {
  const reworkAttempt = Number(payload?.detail?.reworkAttempt || (workOrder?.durableReworkAttempt || 0) + 1);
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

  const targetOrder = claim.workOrder || workOrder;
  const returnRework = deps.returnVerifierRework || (() => {
    try {
      return require('../functions/workOrders').returnVerifierRework;
    } catch {
      return null;
    }
  })();

  let dispatched = false;
  if (typeof returnRework === 'function' && targetOrder.verificationReworkPending) {
    const smSessionId = targetOrder.dispatchedBySuperMasterSessionId || roomId;
    const smSession = typeof store.getSession === 'function' ? await store.getSession(smSessionId) : null;
    const member = resolveMember(smSession?.memberId || targetOrder.createdByMemberId, deps.loadMembers);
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

  const targetOrder = claim.workOrder || workOrder;
  const ownerFn = deps.authorizedMergeOwner || authorizedMergeOwner;
  const parent = await ownerFn(store, targetOrder);
  const member = resolveMember(parent?.memberId || targetOrder.createdByMemberId, deps.loadMembers);
  const mergeFn = deps.dispatchHostPrMerge || dispatchHostPrMerge;
  const sendUserFn = deps.sendToUser || sendToUser;

  const result = await mergeFn({
    store,
    workOrder: targetOrder,
    member,
    sendToUser: sendUserFn,
    nowMs,
  });

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.DISPATCH_ZERO_LLM_MERGE,
    deduplicated: false,
    sideEffectExecuted: true,
    dispatched: Boolean(result?.dispatched || result?.ok || result?.workOrder?.mergeState?.status === 'merging'),
    mergeStatus: result?.workOrder?.mergeState?.status || null,
  };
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
      if (latest?.mergeState?.status === 'merged' && latest.mergeState.mergeCommitSha) {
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
    durableState: 'BlockedHandoff',
    durableBlockedReason: blockedReason,
    verificationAlertPending: true,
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

  const notifyFn = deps.notifyVerificationEscalation || notifyVerificationEscalation;
  const sendFn = deps.sendToGroup || sendToGroup;
  if (typeof notifyFn === 'function') {
    await notifyFn(store, claim.workOrder || workOrder, sendFn);
  }

  return {
    ok: true,
    action: DURABLE_LIVE_ACTIONS.PROJECT_BLOCKED_HANDOFF,
    deduplicated: false,
    sideEffectExecuted: true,
    blockedReason,
  };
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

  const targetOrder = claim.workOrder || workOrder;
  let wakeupTriggered = false;
  if (targetOrder?.followupHook?.status === FOLLOWUP_STATUSES.REGISTERED) {
    const markFn = deps.markFollowupWakePending || markFollowupWakePending;
    const wakeFn = deps.wakeWorkOrderFollowup || wakeWorkOrderFollowup;
    const marked = await markFn(store, roomId, workOrderId, { terminalOnly: false, nowMs });
    if (marked?.triggered && typeof wakeFn === 'function') {
      await wakeFn({
        store,
        order: marked.workOrder || targetOrder,
        nowMs,
        sendToGroup: deps.sendToGroup || sendToGroup,
        sendToUser: deps.sendToUser || sendToUser,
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
