'use strict';

const { redact } = require('../anomalyInbox');
const { canMemberAccessSession, loadMembers } = require('../auth');
const { createGitHubIssueReader } = require('../githubIssueEvidence');
const { appendOrphanReason } = require('../hostRestartRecovery');
const { reportedTurnState } = require('../turnLiveness');
const { LEAD_TRIAGE_INCOMPLETE, canAccessLeadTriage, resolveLeadTriageParent } = require('../leadTriage');
const { roomSweepSignal } = require('../roomSweepDeadline');
const { canAccessWorkOrderTargets } = require('../workOrderContinuation');
const { appendTarget, findStoredAppendReceipt, getMainReceipt, isActiveAppend } = require('../workOrderAppendLifecycle');
const { deriveWorkOrderStatus } = require('../workOrders');
const {
  INCONCLUSIVE_STATUSES,
  TERMINAL_SLA_RECOVERY_STATUSES,
  SHA_RE,
  parseTimeMs,
  isoAt,
  isClosedForSweep,
  activeExecutionStage,
  isUndispatchedLeadTriage,
  isUndispatchedQueuedBlocked,
  isUndispatchedReworkPending,
  isUndispatchedPendingVerification,
  workOrderGeneration,
  currentInconclusiveState,
  validateReceiptGeneration,
  primaryTargetHostId,
} = require('./classify');

const DEFAULT_INCONCLUSIVE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS = 3;

const MAX_CHECKED_SOURCES = 8;
const MAX_REJECTED_RECEIPTS = 6;

async function resolveWorkOrderOwner(store, room, order, authorizeOwner = null) {
  const isSuperMasterOwned = Boolean(order?.dispatchedBySuperMasterSessionId || order?.ownerKind === 'super_master');
  const targetRoomId = String(order?.roomId || room?.sessionId || '');
  let freshRoom = null;
  if (targetRoomId && typeof store?.getSession === 'function') {
    try {
      freshRoom = await store.getSession(targetRoomId);
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_lookup_failed',
        ownerSessionId: String(order?.dispatchedBySuperMasterSessionId || targetRoomId),
        ownerMemberId: String(room?.memberId || order?.ownerMemberId || ''),
      };
    }
  } else {
    freshRoom = room || null;
  }

  let ownerSession = null;
  if (isSuperMasterOwned) {
    try {
      const parent = await resolveLeadTriageParent(store, order);
      ownerSession = parent && !parent.archivedAt ? parent : null;
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_lookup_failed',
        ownerSessionId: String(order?.dispatchedBySuperMasterSessionId || targetRoomId),
        ownerMemberId: String(freshRoom?.memberId || room?.memberId || order?.ownerMemberId || ''),
      };
    }
  } else {
    ownerSession = freshRoom && !freshRoom.archivedAt ? freshRoom : null;
  }

  const fallbackOwnerId = String(ownerSession?.sessionId || order?.dispatchedBySuperMasterSessionId || targetRoomId);
  const ownerMemberId = String(ownerSession?.memberId || freshRoom?.memberId || room?.memberId || order?.ownerMemberId || '');
  // For rolled-over Super Master orders, the original partition room may be archived while
  // resolveLeadTriageParent resolves the active successor; archived group rooms still fail closed.
  const roomArchivedInvalid = Boolean(
    targetRoomId && (!freshRoom || (freshRoom.archivedAt && (!isSuperMasterOwned || freshRoom.kind === 'room'))),
  );
  if (!ownerSession?.sessionId || roomArchivedInvalid) {
    return {
      ok: false,
      reason: freshRoom?.archivedAt ? 'room_archived' : 'missing_owner_session',
      ownerSessionId: fallbackOwnerId,
      ownerMemberId,
    };
  }
  if (typeof authorizeOwner === 'function') {
    try {
      const allowed = await authorizeOwner({ store, room: freshRoom || room, order, ownerSession, ownerMemberId });
      return {
        ok: Boolean(allowed),
        reason: allowed ? 'authorized' : 'owner_acl_denied',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      return {
        ok: false,
        reason: 'owner_acl_error',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  }

  // Strictly fail-closed production ACL check (mirrors authorizedMergeOwner / missedHandoffs).
  if (!ownerMemberId) {
    return {
      ok: false,
      reason: 'missing_owner_member',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId: '',
      ownerSession,
    };
  }
  let members;
  try {
    members = loadMembers();
  } catch {
    return {
      ok: false,
      reason: 'member_directory_unavailable',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const member = members.find((m) => m.memberId === ownerMemberId);
  if (!member) {
    return {
      ok: false,
      reason: 'owner_member_not_found',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const ownerHostId = String(ownerSession.hostId || (ownerSession.kind === 'room' ? ownerSession.leadHostId : '') || '');
  if (!ownerHostId) {
    return {
      ok: false,
      reason: 'missing_owner_host',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  if (typeof store.listAgentNodes !== 'function') {
    return {
      ok: false,
      reason: 'acl_store_unavailable',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  let nodes;
  try {
    nodes = await store.listAgentNodes();
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    return {
      ok: false,
      reason: 'acl_store_read_failed',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const nodeMap = new Map((Array.isArray(nodes) ? nodes : []).map((n) => [n.agentId, n]));
  const ownerNode = nodeMap.get(ownerHostId);
  if (!ownerNode || ownerNode.enabled === false || ownerNode.disabled === true || ownerNode.revokedAt) {
    return {
      ok: false,
      reason: 'owner_host_revoked',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  const boundTargets = [...new Set([
    ...(Array.isArray(order?.targetHostIds) ? order.targetHostIds : []),
    ...Object.keys(order?.nodes || {}),
    order?.targetHostId,
  ].filter(Boolean))];
  for (const tid of boundTargets) {
    const tNode = nodeMap.get(tid);
    if (!tNode || tNode.enabled === false || tNode.disabled === true || tNode.revokedAt) {
      return {
        ok: false,
        reason: 'target_host_revoked',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  }
  try {
    const allowed = ownerSession.isSuperMaster
      ? await canAccessLeadTriage(store, member, ownerSession, order, nodeMap)
      : (canMemberAccessSession(member, ownerSession, ownerNode, nodeMap)
        && await canAccessWorkOrderTargets(store, member, order, nodeMap));
    if (!allowed) {
      return {
        ok: false,
        reason: 'owner_acl_denied',
        ownerSessionId: ownerSession.sessionId,
        ownerMemberId,
        ownerSession,
      };
    }
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    return {
      ok: false,
      reason: 'owner_acl_error',
      ownerSessionId: ownerSession.sessionId,
      ownerMemberId,
      ownerSession,
    };
  }
  return {
    ok: true,
    reason: 'authorized',
    ownerSessionId: ownerSession.sessionId,
    ownerMemberId,
    ownerSession,
  };
}

function buildCompletionSettlementPatch(latest, receipt, at) {
  const stage = activeExecutionStage(latest);
  const receiptSha = receipt?.headSha && SHA_RE.test(String(receipt.headSha))
    ? String(receipt.headSha)
    : '';
  const basePatch = receiptSha ? { headSha: receiptSha } : {};

  // Never corrupt verifying/merging/triage contracts by overwriting stage-owned fields.
  if (stage === 'verifying' || stage === 'verifying_serial' || stage === 'merging' || stage === 'triage') {
    return basePatch;
  }

  const targetIds = Array.isArray(latest.targetHostIds) && latest.targetHostIds.length
    ? latest.targetHostIds
    : Object.keys(latest.nodes || {});

  if (stage === 'append') {
    const appends = Array.isArray(latest.appends) ? latest.appends.map((a) => (a ? { ...a } : a)) : [];
    let settled = false;
    for (let i = 0; i < appends.length; i += 1) {
      const append = appends[i];
      if (!append || !['queued', 'running', 'retrying'].includes(append.status)) continue;
      if ((receipt?.turnId && append.turnId === String(receipt.turnId))
        || (receipt?.appendId && append.appendId === String(receipt.appendId))
        || (!receipt?.turnId && !receipt?.appendId)) {
        appends[i] = { ...append, status: 'completed', completedAt: append.completedAt || at };
        settled = true;
      }
    }
    if (!settled) return basePatch;
    return {
      ...basePatch,
      appends,
      status: deriveWorkOrderStatus(latest.nodes || {}, targetIds, appends),
    };
  }

  // Main execution stage: settle matching running node(s) so nodes and derived status stay consistent.
  const nodes = latest.nodes && typeof latest.nodes === 'object' ? { ...latest.nodes } : {};
  let settledAny = false;
  for (const [hid, node] of Object.entries(nodes)) {
    if (!node || node.status !== 'running') continue;
    const matchesNode = (receipt?.hostId && hid === String(receipt.hostId))
      || (receipt?.turnId && node.turnId === String(receipt.turnId))
      || Boolean(receipt?.deploymentSha || receipt?.mergeCommitSha)
      || (!receipt?.hostId && !receipt?.turnId);
    if (matchesNode) {
      nodes[hid] = { ...node, status: 'completed', completedAt: node.completedAt || at };
      settledAny = true;
    }
  }
  if (!settledAny && Object.keys(nodes).length === 0) {
    return { ...basePatch, status: 'completed' };
  }
  const derived = Object.keys(nodes).length
    ? deriveWorkOrderStatus(nodes, targetIds, latest.appends)
    : 'completed';
  return {
    ...basePatch,
    ...(settledAny ? { nodes } : {}),
    status: derived,
  };
}

function appendBounded(list, item, maxLen) {
  const next = Array.isArray(list) ? list.slice(-(maxLen - 1)) : [];
  next.push(item);
  return next;
}

function mergeEvidenceGaps(existing = [], additions = []) {
  const set = new Set((Array.isArray(existing) ? existing : []).filter((v) => typeof v === 'string' && v));
  for (const gap of Array.isArray(additions) ? additions : []) {
    if (typeof gap === 'string' && gap) set.add(gap);
  }
  return [...set].slice(0, 8);
}

async function enterInconclusiveState({
  store,
  room,
  order,
  reason = 'evidence_incomplete',
  evidenceGaps = ['terminal_outcome_proof'],
  adapterType = '',
  rejectedReceipt = null,
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  authorizeOwner = null,
}) {
  if (!store || !order || isClosedForSweep(order)) return { workOrder: order, entered: false };
  const owner = await resolveWorkOrderOwner(store, room, order, authorizeOwner);
  const ownerSessionId = owner.ownerSessionId || order.dispatchedBySuperMasterSessionId || order.roomId || '';
  const ownerMemberId = owner.ownerMemberId || room?.memberId || '';
  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const effectiveWindowMs = Math.max(60_000, Number(windowMs) || DEFAULT_INCONCLUSIVE_WINDOW_MS);
  const effectiveMaxAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS);

  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    const latestGen = workOrderGeneration(latest);
    if (latestGen.key !== gen.key) return { abort: true };
    const prior = latest.inconclusiveState;
    const sameGen = prior && prior.generationKey === gen.key;
    if (sameGen && [
      INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
      INCONCLUSIVE_STATUSES.RESOLVED_SAFE_TO_COMPENSATE,
      INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED,
    ].includes(prior.status)) {
      if (!rejectedReceipt) return { abort: true };
      const rejectedReceipts = appendBounded(prior.rejectedReceipts, {
        turnId: redact(String(rejectedReceipt.turnId || ''), 64),
        batchAttempt: Number(rejectedReceipt.batchAttempt || 0),
        verificationRunId: redact(String(rejectedReceipt.verificationRunId || ''), 64),
        reason: redact(String(rejectedReceipt.reason || 'stale_receipt'), 80),
        at,
      }, MAX_REJECTED_RECEIPTS);
      return { patch: { inconclusiveState: { ...prior, rejectedReceipts } }, result: { entered: false, recordedRejection: true } };
    }

    const openedAt = sameGen && prior.openedAt ? prior.openedAt : at;
    const deadlineAt = sameGen && prior.deadlineAt ? prior.deadlineAt : isoAt(nowMs + effectiveWindowMs);
    const nextCheckAt = sameGen && prior.nextCheckAt ? prior.nextCheckAt : at;
    const rejectedReceipts = rejectedReceipt
      ? appendBounded(sameGen ? prior.rejectedReceipts : [], {
        turnId: redact(String(rejectedReceipt.turnId || ''), 64),
        batchAttempt: Number(rejectedReceipt.batchAttempt || 0),
        verificationRunId: redact(String(rejectedReceipt.verificationRunId || ''), 64),
        reason: redact(String(rejectedReceipt.reason || 'stale_receipt'), 80),
        at,
      }, MAX_REJECTED_RECEIPTS)
      : (sameGen && Array.isArray(prior.rejectedReceipts) ? prior.rejectedReceipts : []);

    const nextState = {
      status: INCONCLUSIVE_STATUSES.INCONCLUSIVE,
      reason: String(reason || (sameGen ? prior.reason : 'evidence_incomplete')),
      evidenceGaps: mergeEvidenceGaps(sameGen ? prior.evidenceGaps : [], evidenceGaps),
      ownerSessionId: ownerSessionId || (sameGen ? prior.ownerSessionId : ''),
      ownerMemberId: ownerMemberId || (sameGen ? prior.ownerMemberId : ''),
      workOrderId: gen.workOrderId,
      roomId: gen.roomId,
      generationKey: gen.key,
      batchAttempt: gen.batchAttempt,
      turnId: gen.activeTurnIds[0] || '',
      adapterType: String(adapterType || (sameGen ? prior.adapterType : '') || ''),
      openedAt,
      lastCheckedAt: sameGen ? (prior.lastCheckedAt || '') : '',
      nextCheckAt,
      deadlineAt,
      attempts: sameGen ? Number(prior.attempts || 0) : 0,
      maxAttempts: sameGen ? Number(prior.maxAttempts || effectiveMaxAttempts) : effectiveMaxAttempts,
      checkedSources: sameGen && Array.isArray(prior.checkedSources) ? prior.checkedSources : [],
      rejectedReceipts,
      exhaustedAt: '',
      disposition: sameGen ? (prior.disposition || '') : '',
      nextAction: 'readonly_evidence_probe',
      lastAuthoritativeEventAt: sameGen ? (prior.lastAuthoritativeEventAt || '') : '',
      lastAuthoritativeSeq: sameGen ? Number(prior.lastAuthoritativeSeq || 0) : 0,
    };
    return {
      patch: {
        inconclusiveState: nextState,
      },
      result: { entered: !sameGen || prior.status !== INCONCLUSIVE_STATUSES.INCONCLUSIVE },
    };
  });

  return { workOrder: saved.workOrder || order, entered: Boolean(saved.result?.entered), result: saved.result };
}

async function recordIncomingWorkOrderReceipt({
  store,
  room = null,
  order,
  receipt,
  nowMs = Date.now(),
  windowMs = DEFAULT_INCONCLUSIVE_WINDOW_MS,
  maxAttempts = DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  authorizeOwner = null,
}) {
  const verdict = validateReceiptGeneration(order, receipt, nowMs);
  if (!verdict.trusted) {
    const res = await enterInconclusiveState({
      store,
      room,
      order,
      reason: 'stale_or_out_of_order_receipt',
      evidenceGaps: ['current_generation_terminal_proof'],
      rejectedReceipt: { ...receipt, reason: verdict.reason },
      nowMs,
      windowMs,
      maxAttempts,
      authorizeOwner,
    });
    return { accepted: false, verdict, workOrder: res.workOrder };
  }

  const gen = workOrderGeneration(order);
  const at = isoAt(nowMs);
  const saved = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => {
    if (isClosedForSweep(latest)) return { abort: true };
    if (workOrderGeneration(latest).key !== gen.key) return { abort: true };
    const recheck = validateReceiptGeneration(latest, receipt, nowMs);
    if (!recheck.trusted) return { abort: true };
    const prior = currentInconclusiveState(latest);
    const eventAt = recheck.observedAt || at;
    const eventSeq = Math.max(Number(prior?.lastAuthoritativeSeq || 0), recheck.seq || 0);
    if (recheck.outcome === 'completed') {
      const settlement = buildCompletionSettlementPatch(latest, receipt, at);
      const patch = {
        ...settlement,
        ...(prior ? {
          inconclusiveState: {
            ...prior,
            status: INCONCLUSIVE_STATUSES.RESOLVED_COMPLETED,
            evidenceGaps: [],
            nextCheckAt: '',
            lastCheckedAt: at,
            disposition: 'converged_completed',
            nextAction: 'none',
            lastAuthoritativeEventAt: eventAt,
            lastAuthoritativeSeq: eventSeq,
          },
        } : {}),
        ...(latest.slaRecovery && latest.slaRecovery.generationKey === gen.key
          && !TERMINAL_SLA_RECOVERY_STATUSES.has(latest.slaRecovery.status) ? {
          slaRecovery: {
            ...latest.slaRecovery,
            status: 'resolved_completed',
            completedAt: at,
            nextCheckAt: '',
            lastUpdatedAt: at,
          },
        } : {}),
      };
      return { patch, result: { accepted: true, outcome: 'completed' } };
    }
    if (recheck.outcome === 'in_flight') {
      const nextInc = prior ? {
        ...prior,
        disposition: 'converged_in_flight',
        lastCheckedAt: at,
        lastAuthoritativeEventAt: eventAt,
        lastAuthoritativeSeq: eventSeq,
      } : undefined;
      return {
        patch: { ...(nextInc ? { inconclusiveState: nextInc } : {}) },
        result: { accepted: true, outcome: 'in_flight' },
      };
    }
    return {
      patch: {
        ...(prior ? {
          inconclusiveState: {
            ...prior,
            lastCheckedAt: at,
            lastAuthoritativeEventAt: eventAt,
            lastAuthoritativeSeq: eventSeq,
          },
        } : {}),
      },
      result: { accepted: true, outcome: recheck.outcome },
    };
  });

  return {
    accepted: Boolean(saved.result?.accepted),
    verdict,
    outcome: saved.result?.outcome || verdict.outcome,
    workOrder: saved.workOrder || order,
  };
}

function isUndispatchedStageAction(order) {
  return isUndispatchedQueuedBlocked(order)
    || isUndispatchedLeadTriage(order)
    || isUndispatchedReworkPending(order)
    || isUndispatchedPendingVerification(order);
}

async function defaultReadDispatchEvidence({ store, room, order, generation, nowMs }) {
  if (isUndispatchedQueuedBlocked(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'queued_blocked_never_dispatched' };
  }
  if (isUndispatchedLeadTriage(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'lead_triage_never_dispatched' };
  }
  if (isUndispatchedReworkPending(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'rework_pending_never_dispatched' };
  }
  if (isUndispatchedPendingVerification(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'verification_trigger_never_dispatched' };
  }
  const stage = activeExecutionStage(order);
  const activeAppend = stage === 'append' ? (order.appends || []).find((append) => isActiveAppend(append)) : null;
  const hostId = stage === 'verifying'
    ? String(order.verifierHostId || primaryTargetHostId(order))
    : (stage === 'verifying_serial'
      ? String(order.verificationSerial?.hostId || (room?.isSuperMaster ? room.hostId : '') || '')
      : (stage === 'triage'
        ? String(order.triageParentHostId || (room?.isSuperMaster ? room.hostId : '') || '')
        : (stage === 'append' && activeAppend?.targetHostId
          ? String(activeAppend.targetHostId)
          : primaryTargetHostId(order))));
  const turnId = generation.activeTurnIds[0] || '';

  if (hostId && turnId && typeof store.getPendingTurn === 'function') {
    const pending = await store.getPendingTurn(hostId, turnId);
    if (pending) {
      const expiresMs = parseTimeMs(pending.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
        return { status: 'ok', signal: 'in_flight', detail: 'pending_turn_queued_on_host', turnId };
      }
      return { status: 'missing', signal: 'unknown', detail: 'pending_turn_expired_unconfirmed', turnId };
    }
  }

  // Never treat a pre-verification/pre-merge worker receipt as proof of a later verification/merge/triage stage.
  if (stage === 'merging' || stage === 'verifying' || stage === 'verifying_serial' || stage === 'triage') {
    return { status: 'missing', signal: 'unknown', detail: `awaiting_${stage}_evidence` };
  }

  if (stage === 'append') {
    const activeAppend = (order.appends || []).find((append) => isActiveAppend(append));
    if (activeAppend && typeof store.getInsertedMessage === 'function') {
      const appendReceipt = await findStoredAppendReceipt(store, order, activeAppend);
      if (appendReceipt) {
        return {
          status: 'ok',
          receipt: {
            ...appendReceipt,
            roomId: order.roomId,
            workOrderId: order.workOrderId,
            batchAttempt: generation.batchAttempt,
            appendId: activeAppend.appendId,
            turnId: activeAppend.turnId,
            hostId: activeAppend.targetHostId || hostId,
            observedAt: appendReceipt.createdAt,
          },
          detail: 'stored_append_receipt',
        };
      }
    }
    return { status: 'missing', signal: 'unknown', detail: 'no_stored_append_receipt' };
  }

  const execSessionId = order.nodes?.[hostId]?.execSessionId || '';
  if (execSessionId && turnId && typeof store.getInsertedMessage === 'function') {
    const mainReceipt = await getMainReceipt(store, execSessionId, turnId);
    if (mainReceipt) {
      return {
        status: 'ok',
        receipt: {
          ...mainReceipt,
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          batchAttempt: generation.batchAttempt,
          turnId,
          hostId,
          observedAt: mainReceipt.createdAt,
        },
        detail: 'stored_main_receipt',
      };
    }
  }

  return { status: 'missing', signal: 'unknown', detail: 'no_stored_dispatch_or_terminal_receipt' };
}

async function defaultReadHostEvidence({ store, room, order, generation, hostMap, isHostOnline, nowMs }) {
  if (isUndispatchedStageAction(order)) {
    return { status: 'ok', signal: 'not_executed', zeroSideEffect: true, detail: 'stage_action_not_dispatched_to_host' };
  }
  const stage = activeExecutionStage(order);
  const runningAppend = stage === 'append' ? (order.appends || []).find((a) => a?.status === 'running') : null;
  let hostId = primaryTargetHostId(order);
  let execSessionId = order.nodes?.[hostId]?.execSessionId || '';
  if (stage === 'verifying') {
    hostId = String(order.verifierHostId || hostId);
    execSessionId = String(order.verifierSessionId || '');
  } else if (stage === 'verifying_serial') {
    hostId = String(order.verificationSerial?.hostId || (room?.isSuperMaster ? room.hostId : '') || '');
    execSessionId = String(order.verificationSerial?.sessionId || '');
  } else if (stage === 'append') {
    const activeAppend = runningAppend || (order.appends || []).find(isActiveAppend);
    if (activeAppend) ({ hostId, sessionId: execSessionId } = appendTarget(order, activeAppend));
  } else if (stage === 'triage') {
    hostId = String(order.triageParentHostId || (room?.isSuperMaster ? room.hostId : '') || '');
    execSessionId = order.verificationStatus === LEAD_TRIAGE_INCOMPLETE
      ? String(order.triageParentSessionId || '')
      : String(order.triageWakeSessionId || order.triageParentSessionId || '');
  }
  if (!hostId) return { status: 'missing', signal: 'unknown', detail: 'no_target_host' };
  const host = hostMap?.get(hostId) || null;
  if (!host) return { status: 'unreadable', signal: 'unknown', detail: 'host_record_unavailable', hostId };
  const online = typeof isHostOnline === 'function' ? Boolean(isHostOnline(host, nowMs)) : Boolean(host.online);
  const adapterType = String(host.adapterType || 'unknown');
  if (!online) {
    return { status: 'unreadable', signal: 'unknown', detail: `host_offline:${adapterType}`, hostId, adapterType };
  }

  const turnId = runningAppend?.turnId || generation.activeTurnIds[0] || '';
  const reported = reportedTurnState(host, turnId, nowMs, execSessionId);
  if (reported === 'stalled') {
    return { status: 'ok', signal: 'unknown', detail: `host_turn_stalled:${adapterType}`, hostId, adapterType };
  }
  if (reported === 'active') {
    return { status: 'ok', signal: 'in_flight', detail: `host_heartbeat_turn_active:${adapterType}`, hostId, adapterType };
  }
  if (execSessionId && turnId && typeof store.getSession === 'function') {
    const execSession = await store.getSession(execSessionId);
    if (execSession && runningAppend) {
      const reason = appendOrphanReason(runningAppend, host, nowMs, execSessionId);
      // A lost turn may already have produced side effects; this is not proof of non-execution.
      if (reason) return { status: 'ok', signal: 'unknown', detail: `append_orphaned:${reason}`, hostId, adapterType };
    }
    if (reported === 'unknown' && (execSession?.queueActiveTurns?.[turnId] || execSession?.superMasterActiveTurns?.[turnId])) {
      return { status: 'ok', signal: 'in_flight', detail: `host_turn_active:${adapterType}`, hostId, adapterType };
    }
  }
  return { status: 'ok', signal: 'unknown', detail: `host_online_turn_absent:${adapterType}`, hostId, adapterType };
}

async function defaultReadCiEvidence({ order, generation, nowMs, signal }) {
  const repo = order.mergeState?.repo
    || order.deliveryEvidence?.repo
    || order.verificationPrecheck?.prReady?.repo
    || '';
  const prNumber = Number(
    order.mergeState?.prNumber
    || order.deliveryEvidence?.prNumber
    || order.verificationPrecheck?.prReady?.prNumber
    || order.prNumber
    || 0,
  );
  const headSha = String(
    order.mergeState?.headSha
    || order.deliveryEvidence?.headSha
    || generation.headSha
    || '',
  );
  if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1 || !/^[0-9a-f]{40}$/i.test(headSha)) {
    return { status: 'not_applicable', signal: 'none', detail: 'no_bound_pr_or_sha' };
  }
  // Never issue live network reads if mergeState already owns GitHub merge reconciliation
  // or if no explicit PR/CI check is needed without an injected reader.
  if (order.mergeState && !currentInconclusiveState(order)) {
    return { status: 'not_applicable', signal: 'none', detail: 'delegated_to_merge_reconciler' };
  }
  const reader = createGitHubIssueReader(repo, { signal });
  if (order.mergeState?.dispatchedAt) {
    const receipt = await reader.readMergeReceipt({ prNumber, headSha, dispatchedAt: order.mergeState.dispatchedAt }, nowMs);
    if (receipt.mergeCommitSha) {
      return {
        status: 'ok',
        receipt: {
          roomId: order.roomId,
          workOrderId: order.workOrderId,
          batchAttempt: generation.batchAttempt,
          headSha,
          mergeCommitSha: receipt.mergeCommitSha,
          mergedAt: receipt.mergedAt,
          merged: true,
          outcome: 'completed',
        },
        detail: 'github_merge_confirmed',
      };
    }
    const unavailable = receipt.reason === 'github_unavailable';
    return {
      status: unavailable ? 'unreadable' : 'missing',
      signal: 'unknown',
      detail: receipt.reason || 'merge_unconfirmed',
    };
  }
  const check = await reader.verifyPremerge({ prNumber, headSha });
  if (check.status === 'pending') {
    return { status: 'ok', signal: 'in_flight', detail: 'github_ci_pending' };
  }
  if (check.status === 'passed') {
    return { status: 'ok', signal: 'ci_passed', detail: 'github_ci_passed' };
  }
  const unavailable = /unavailable|rate-limited/i.test(String(check.reason || ''));
  return {
    status: unavailable ? 'unreadable' : 'missing',
    signal: 'unknown',
    detail: redact(String(check.reason || 'ci_not_confirmed'), 120),
  };
}

async function probeWorkOrderEvidence({
  store,
  room,
  order,
  generation,
  hostMap,
  isHostOnline,
  evidenceReaders = {},
  nowMs = Date.now(),
  signal = null,
}) {
  const at = isoAt(nowMs);
  const sources = [
    {
      name: 'dispatch_queue',
      gap: 'dispatch_receipt',
      run: evidenceReaders.readDispatchEvidence || defaultReadDispatchEvidence,
    },
    {
      name: 'host_status',
      gap: 'host_execution_status',
      run: evidenceReaders.readHostEvidence || defaultReadHostEvidence,
    },
    {
      name: 'ci_status',
      gap: 'ci_status',
      run: evidenceReaders.readCiEvidence || (evidenceReaders.enableLiveGithubReads ? defaultReadCiEvidence : null),
    },
    {
      name: 'deployment_status',
      gap: 'deployment_status',
      run: evidenceReaders.readDeploymentEvidence || null,
    },
  ];

  const checkedSources = [];
  const rejectedReceipts = [];
  const gaps = [];
  let confirmedCompleted = false;
  let confirmedInFlight = false;
  let affirmativeNotExecuted = false;
  let anyUnreadableOrDenied = false;
  let anyExternalSideEffect = false;
  let anyConflictOrUnknown = false;
  let latestEventAt = '';
  let latestEventSeq = 0;
  let detectedAdapterType = '';
  let completedReceipt = null;
  let lastErrorReason = '';

  for (const src of sources) {
    if (typeof src.run !== 'function') continue;
    let outcome;
    try {
      outcome = await src.run({ store, room, order, generation, hostMap, isHostOnline, nowMs, signal });
    } catch (error) {
      if (roomSweepSignal()?.aborted) throw error;
      const isProbeTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const code = Number(error?.status || error?.statusCode || 0);
      const denied = !isProbeTimeout && (code === 401 || code === 403
        || /permission|forbidden|unauthorized|denied/i.test(String(error?.message || '')));
      anyUnreadableOrDenied = true;
      lastErrorReason = denied ? 'permission_denied' : 'source_unreadable';
      gaps.push(denied ? `${src.gap}:permission_denied` : src.gap);
      checkedSources.push({
        source: src.name,
        status: denied ? 'permission_denied' : 'unreadable',
        detail: isProbeTimeout ? 'probe_timeout' : redact(error?.message || String(error), 120),
        at,
      });
      continue;
    }

    if (!outcome || outcome.status === 'not_applicable') continue;
    if (outcome.adapterType && !detectedAdapterType) detectedAdapterType = String(outcome.adapterType);

    if (outcome.status === 'permission_denied' || outcome.permissionDenied === true) {
      anyUnreadableOrDenied = true;
      lastErrorReason = 'permission_denied';
      gaps.push(`${src.gap}:permission_denied`);
      checkedSources.push({
        source: src.name,
        status: 'permission_denied',
        detail: redact(String(outcome.detail || 'permission_denied'), 120),
        at,
      });
      continue;
    }

    if (outcome.status === 'unreadable' || outcome.unreadable === true) {
      anyUnreadableOrDenied = true;
      lastErrorReason = lastErrorReason || 'source_unreadable';
      gaps.push(src.gap);
      checkedSources.push({
        source: src.name,
        status: 'unreadable',
        detail: redact(String(outcome.detail || 'unreadable'), 120),
        at,
      });
      continue;
    }

    if (outcome.receipt) {
      const checked = validateReceiptGeneration(order, outcome.receipt, nowMs);
      if (!checked.trusted) {
        anyConflictOrUnknown = true;
        rejectedReceipts.push({
          turnId: redact(String(outcome.receipt.turnId || ''), 64),
          batchAttempt: Number(outcome.receipt.batchAttempt || 0),
          verificationRunId: redact(String(outcome.receipt.verificationRunId || ''), 64),
          reason: checked.reason,
          at,
        });
        gaps.push('current_generation_terminal_proof');
        checkedSources.push({
          source: src.name,
          status: 'stale_generation',
          detail: checked.reason,
          at,
        });
        continue;
      }
      if (checked.observedAt && (!latestEventAt || checked.observedAt > latestEventAt)) {
        latestEventAt = checked.observedAt;
      }
      if (checked.seq > latestEventSeq) latestEventSeq = checked.seq;
      if (checked.outcome === 'completed') {
        confirmedCompleted = true;
        completedReceipt = outcome.receipt;
      } else if (checked.outcome === 'in_flight') {
        confirmedInFlight = true;
      } else if (checked.outcome === 'not_executed') {
        affirmativeNotExecuted = true;
      } else {
        anyConflictOrUnknown = true;
        gaps.push(src.gap);
      }
      checkedSources.push({
        source: src.name,
        status: 'ok',
        detail: redact(String(outcome.detail || checked.outcome), 120),
        at,
      });
      continue;
    }

    const sig = String(outcome.signal || '').toLowerCase();
    if (sig === 'completed' || outcome.confirmedCompleted === true) {
      confirmedCompleted = true;
      completedReceipt = outcome;
    } else if (sig === 'in_flight' || sig === 'pending' || outcome.inFlight === true) {
      confirmedInFlight = true;
    } else if (sig === 'not_executed' || outcome.confirmedNotExecuted === true || outcome.zeroSideEffect === true) {
      affirmativeNotExecuted = true;
    } else if (sig === 'ci_passed' || sig === 'external_activity') {
      anyExternalSideEffect = true;
      gaps.push(src.gap);
    } else {
      anyConflictOrUnknown = true;
      gaps.push(src.gap);
    }

    checkedSources.push({
      source: src.name,
      status: outcome.status || 'ok',
      detail: redact(String(outcome.detail || sig || 'observed'), 120),
      at,
    });
  }

  let verdict = 'inconclusive';
  if (confirmedCompleted) {
    verdict = 'confirmed_completed';
  } else if (confirmedInFlight) {
    verdict = 'confirmed_in_flight';
  } else if (affirmativeNotExecuted && !anyUnreadableOrDenied && !anyExternalSideEffect
    && !anyConflictOrUnknown && gaps.length === 0) {
    verdict = 'confirmed_not_executed';
  }

  return {
    verdict,
    evidenceGaps: verdict === 'confirmed_completed' || verdict === 'confirmed_not_executed'
      ? []
      : mergeEvidenceGaps(
        verdict === 'confirmed_in_flight' ? ['terminal_outcome_pending'] : ['terminal_outcome_proof'],
        gaps,
      ),
    checkedSources: checkedSources.slice(-MAX_CHECKED_SOURCES),
    rejectedReceipts: rejectedReceipts.slice(-MAX_REJECTED_RECEIPTS),
    latestEventAt,
    latestEventSeq,
    detectedAdapterType,
    completedReceipt,
    errorReason: lastErrorReason,
  };
}

module.exports = {
  DEFAULT_INCONCLUSIVE_WINDOW_MS,
  DEFAULT_INCONCLUSIVE_MAX_ATTEMPTS,
  MAX_CHECKED_SOURCES,
  MAX_REJECTED_RECEIPTS,
  resolveWorkOrderOwner,
  buildCompletionSettlementPatch,
  enterInconclusiveState,
  recordIncomingWorkOrderReceipt,
  probeWorkOrderEvidence,
};
