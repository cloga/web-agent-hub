'use strict';

const { findBoundAppend, findStoredAppendReceipt, isActiveAppend, persistExecutionReceipt } = require('../lib/workOrderAppendLifecycle');
const { matchesSerialSource } = require('../lib/workOrderSerialVerification');

const { app } = require('@azure/functions');
const { authenticateMemberRequest, canMemberAccessSession, findMemberById } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { EVENT_TYPES, buildEnvelope, sessionGroup, sanitizeId } = require('../lib/protocol');
const { sendToGroup } = require('../lib/webPubSub');
const {
  createQueueService,
  queueSnapshot,
  isInteractiveHumanSession,
  rejectedModel,
  isRecoveryModelId,
  QueueError,
  ORPHAN_GRACE_MS,
  ORPHAN_IDLE_GRACE_MS,
  ORPHAN_IDLE_CONFIRM_MS,
  DRAIN_RECOVERY_GRACE_MS,
  STALE_ACTIVE_TURN_TTL_MS,
} = require('../lib/sessionQueue');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { isInteractiveSuperMasterSession, superMasterRunnerPayload } = require('../lib/superMaster');
const { prepareHostEnvelope, authorizeStoredHostEnvelope, sameHostAuthBinding } = require('../lib/authRouting');

async function validateModelRecovery(store, session, member, context, model, expectedRuntimeId) {
  if (!isRecoveryModelId(model) || !isInteractiveHumanSession(session) || session.kind === 'room'
    || session.archivedAt || session.rolloverTargetId || session.nativeContextNeedsCheckpoint
    || context.memberId !== member.memberId || Object.keys({
      ...session.superMasterActiveTurns, ...session.queueActiveTurns,
    }).some((id) => id !== session.queuePaused?.recoveryTurnId)) {
    throw new QueueError(409, 'This turn cannot be safely resumed in its original session.');
  }
  if (session.modelLocked && model !== session.preferredModel) {
    throw new QueueError(409, 'Model selection is locked by session policy. Skip the failed turn or ask the owner to review the lock.');
  }
  const [failed, original] = await Promise.all([
    context.failureMessageId && store.getMessage(session.sessionId, context.failureMessageId),
    context.sourceMessageId && store.getMessage(session.sessionId, context.sourceMessageId),
  ]);
  if (!failed?.seq || failed.role !== 'system' || failed.status !== 'failed'
    || failed.turnId !== session.queuePaused?.interruptedTurnId || !original?.seq
    || original.role !== 'user' || !context.sourceOutboxId) {
    throw new QueueError(409, 'The original prepared turn or failure receipt is no longer available.');
  }
  const history = await store.listMessages(session.sessionId, 500);
  if (history.some((entry) => entry.role === 'user' && Number(entry.seq) > Number(original.seq))
    || Number(session.messageSeq || 0) > Math.max(...history.map((entry) => Number(entry.seq) || 0), 0)) {
    throw new QueueError(409, 'A newer input already entered this session. Skip the older failure after inspecting the conversation.');
  }
  const sessionEpoch = session.isSuperMaster ? superMasterRunnerPayload(session).sessionEpoch : 0;
  if (session.hostId !== context.hostId || sessionEpoch !== context.sessionEpoch
    || (session.workspaceId || '') !== context.workspaceId || (session.workspacePath || '') !== context.workspacePath
    || (session.dshSessionId || '') !== context.dshSessionId) {
    throw new QueueError(409, 'The original runner or workspace binding changed; the turn was not sent.');
  }
  if (!await resolveQueueMember(store, member.memberId, session, session.hostId, {
    payload: { workspacePath: context.workspacePath, dshSessionId: context.dshSessionId },
  })) throw new QueueError(403, 'The original sender no longer has access to this runner or workspace.');
  const host = (await store.listHosts()).find((entry) => entry.hostId === session.hostId);
  if (host?.adapterType !== 'copilot-cli' || !host.askRuntimeId || !host.modelRecoveryCatalog) {
    throw new QueueError(409, 'This adapter or worker version does not support one-turn model recovery. Update the worker or skip.');
  }
  const catalog = host.modelRecoveryCatalog;
  if (catalog.disabled.includes(model)) {
    throw new QueueError(409, 'This model is disabled by the runtime policy. Choose another model.');
  }
  if (catalog.source !== 'live' || !catalog.models.includes(model) || host.draining
    || !(Date.now() - Date.parse(host.lastSeenAt) <= 90000)
    || (expectedRuntimeId && expectedRuntimeId !== host.askRuntimeId)) {
    throw new QueueError(409, 'The current runner has not confirmed this model. Refresh the catalog or skip; the turn was not sent.');
  }
  return { runtimeId: host.askRuntimeId };
}

const GLOBAL_BLOB_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const STALE_OUTBOX_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const RECENT_SESSION_WINDOW_MS = ORPHAN_GRACE_MS + 5 * 60 * 1000;
const recoveryHousekeepingState = new WeakMap();

function getRecoveryHousekeeping(store) {
  let state = recoveryHousekeepingState.get(store);
  if (!state) {
    state = {
      lastBlobCleanupAt: -Infinity,
      blobCleanupInFlight: false,
      lastHostStaleSweepAt: new Map(),
    };
    recoveryHousekeepingState.set(store, state);
  }
  return state;
}

async function broadcastQueue(snapshot) {
  const result = await sendToGroup({
    group: sessionGroup(snapshot.sessionId),
    message: buildEnvelope(EVENT_TYPES.SESSION_QUEUE_UPDATED, snapshot, { sessionId: snapshot.sessionId }),
  });
  if (!result.sent) console.warn('[session.queue] Realtime broadcast unavailable; clients will reconcile by polling.', result.reason || result.status);
}

async function isReadonlyWatchSession(store, session) {
  if (!session.dshSessionId || session.kind === 'room') return false;
  const host = (await store.listHosts()).find((item) => item.hostId === session.hostId);
  return host?.adapterType === 'copilot-cli' && (host.workspaceTree || []).some((workspace) =>
    (workspace.sessions || []).some((item) => item.sessionId === session.dshSessionId));
}

async function resolveQueueMember(store, memberId, session, targetHostId = '', envelope = null, allowLiveVerifier = false) {
  if (await isReadonlyWatchSession(store, session)) return null;
  const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, LEAD_TRIAGE_CONTINUATION, canAccessLeadTriage,
    leadContinuationAuthorized, isLeadTriageHandbackMessage, isIncompleteForHandback,
    authorizeLeadTriageHandback } = require('../lib/leadTriage');
  const { canAccessContinuation } = require('../lib/workOrderContinuation');
  let triageOrder = null;
  let workOrder = null;
  if (session.sessionRole === LEAD_TRIAGE_ROLE) {
    if (session.archivedAt || !session.isSuperMaster || envelope?.turnId !== `t_${session.sessionId}`
      || envelope?.payload?.executionMode !== 'readonly' || envelope.payload.autoApprove !== false
      || envelope.payload.localEditPolicy !== 'orchestrate_only' || envelope.payload.isSuperMaster !== true) return null;
    triageOrder = await store.getWorkOrder(session.targetWorkOrderRoomId, session.targetWorkOrderId);
    if (triageOrder?.triageState !== LEAD_TRIAGE || triageOrder.verificationStatus !== LEAD_TRIAGE
      || triageOrder.triageWakeSessionId !== session.sessionId || triageOrder.stoppedAt || triageOrder.humanResolvedAt
      || triageOrder.supersededBy || triageOrder.pendingHumanApproval) return null;
  }
  if (session.workOrderRoomId && session.workOrderId && targetHostId) {
    workOrder = await store.getWorkOrder(session.workOrderRoomId, session.workOrderId);
    if (!workOrder) return null;
    if (workOrder?.automationMeta?.kind === LEAD_TRIAGE_CONTINUATION
      && !await leadContinuationAuthorized(store, workOrder.automationMeta, targetHostId, workOrder)) return null;
  }
  if (session.sessionRole === VERIFIER_ROLE) {
    if (!allowLiveVerifier || session.archivedAt || !session.isSuperMaster || !session.verificationRunId
      || envelope?.turnId !== sanitizeId(`t_${session.verificationRunId}`)
      || envelope?.payload?.executionMode !== 'readonly' || envelope.payload.autoApprove !== false
      || envelope.payload.localEditPolicy !== 'orchestrate_only' || envelope.payload.isSuperMaster !== true) return null;
    const workOrder = await store.getWorkOrder(session.targetWorkOrderRoomId, session.targetWorkOrderId);
    if (!workOrder || workOrder.verificationRunId !== session.verificationRunId
      || workOrder.verifierSessionId !== session.sessionId || workOrder.verifierHostId !== targetHostId
      || !['preparing', 'verifying'].includes(workOrder.verificationStatus)) return null;
  }
  const member = findMemberById(memberId);
  if (!member) return null;
  const nodes = await store.listAgentNodes();
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  if (envelope?.turnId?.startsWith('t_triage_handback_')) {
    const source = await store.getMessage(session.sessionId, envelope.payload?.sourceMessageId);
    if (!isLeadTriageHandbackMessage(source)) return null;
    const meta = source.superMasterVerificationMeta;
    const order = await store.getWorkOrder(meta.roomId, meta.workOrderId);
    if (!isIncompleteForHandback(order)
      || !await authorizeLeadTriageHandback(store, session, order, meta, member, nodeMap)) return null;
  }
  if (triageOrder && !await canAccessLeadTriage(store, member, session, triageOrder, nodeMap)) return null;
  if (workOrder?.continuationOf) {
    const snapshot = workOrder.configSnapshot?.nodes?.[targetHostId];
    if (!snapshot || (session.workspaceId || '') !== (snapshot.workspaceId || '')
      || (session.workspacePath || '') !== (snapshot.workspacePath || '')
      || !await canAccessContinuation(store, member, workOrder.continuationOf, workOrder.pivotRoot,
        { ...snapshot, kind: 'direct', hostId: targetHostId }, nodeMap, workOrder)) return null;
  }
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) return null;
  if (targetHostId && !canMemberAccessSession(member, { ...session, kind: 'direct', hostId: targetHostId },
    nodeMap.get(targetHostId) || null, nodeMap)) return null;
  if (targetHostId) {
    const host = (await store.listHosts()).find((host) => host.hostId === targetHostId);
    const node = nodeMap.get(targetHostId);
    if (!host || node?.enabled === false) return null;
    if (envelope?.type === EVENT_TYPES.TURN_MODEL_RECOVERY) {
      const catalog = host.modelRecoveryCatalog;
      const { model, modelRecoveryRuntimeId } = envelope.payload;
      if (session.queuePaused?.recoveryTurnId !== envelope.turnId || session.archivedAt || session.rolloverTargetId
        || session.hostId !== targetHostId || session.nativeContextNeedsCheckpoint
        || (session.modelLocked && model !== session.preferredModel) || host.askRuntimeId !== modelRecoveryRuntimeId
        || host.adapterType !== 'copilot-cli' || host.draining || !(Date.now() - Date.parse(host.lastSeenAt) <= 90000)
        || (session.isSuperMaster ? superMasterRunnerPayload(session).sessionEpoch : 0) !== (envelope.payload.sessionEpoch || 0)
        || catalog?.source !== 'live' || !catalog.models.includes(model) || catalog.disabled.includes(model)) return null;
      if (!sameHostAuthBinding(envelope, await prepareHostEnvelope(store, targetHostId, { ...envelope }))) return null;
    }
    const pid = envelope?.payload?.participantId;
    const target = session.kind === 'room' ? session.participantConfigs?.[pid] || {} : session;
    if (session.kind === 'room' && (!pid || !session.participants?.includes(pid)
      || (target.hostId || pid) !== targetHostId)) return null;
    if (session.kind !== 'room' && session.hostId !== targetHostId) return null;
    const path = envelope?.payload?.workspacePath || '';
    const binding = envelope?.payload?.queueBinding;
    if (binding && (binding.workspaceId !== (target.workspaceId || '')
      || binding.workspacePath !== (target.workspacePath || '')
      || binding.dshSessionId !== (session.kind === 'room' ? '' : session.dshSessionId || ''))) return null;
    const currentTarget = binding && session.kind === 'room'
      ? require('./sessions').buildParticipantInfos([pid], new Map([[targetHostId, host]]), nodeMap,
        session.participantConfigs, { projectRepo: session.projectRepo, member })[0] : target;
    const workspaceId = currentTarget.workspaceId || '';
    if (workspaceId === '__ungrouped__' && session.kind !== 'room' && session.dshSessionId
      && envelope?.payload?.dshSessionId === session.dshSessionId && !path && !target.workspacePath) return member;
    if (path !== (currentTarget.workspacePath || '')) return null;
    if (path || workspaceId || currentTarget.workspacePath) {
      const workspace = (host.workspaceTree || []).find((ws) =>
        (!workspaceId || ws.workspaceId === workspaceId)
        && (!path || ws.path === path)
        && (!currentTarget.workspacePath || ws.path === currentTarget.workspacePath));
      if (!workspace || !canMemberAccessSession(member, {
        ...session, kind: 'direct', hostId: targetHostId, workspaceId: workspace.workspaceId,
      }, node || null, nodeMap)) return null;
    }
  }
  return member;
}

async function authorizeRecoveryPendingTurn(store, session, pending) {
  if (!session) return null;
  const { result } = await store.mutateSession(session.sessionId, async (current) => {
    const turn = current.queueActiveTurns?.[pending.turnId];
    const denied = current.queueOutbox?.some((ref) => ref.hostId === pending.hostId && ref.turnId === pending.turnId && ref.deniedAt);
    if (!turn || denied || turn.hostId !== pending.hostId || turn.cancelRequestedAt || !turn.modelRecovery
      || !isInteractiveHumanSession(current)
      || !await resolveQueueMember(store, turn.memberId, current, pending.hostId, pending.envelope)) return { abort: true };
    const authorized = await authorizeStoredHostEnvelope(store, pending.envelope, pending.hostId);
    if (!sameHostAuthBinding(pending.envelope, authorized)) return { abort: true };
    return {
      patch: { queueActiveTurns: {
        ...current.queueActiveTurns,
        [pending.turnId]: { ...turn, recoveryAuthorizedAt: turn.recoveryAuthorizedAt || new Date().toISOString() },
      } },
      result: authorized,
    };
  });
  return result || null;
}

function serviceFor(store, overrides = {}) {
  return createQueueService({
    store,
    resolveMember: (...args) => resolveQueueMember(store, ...args),
    validateModelRecovery: (...args) => validateModelRecovery(store, ...args),
    publish: broadcastQueue,
    submit: (...args) => require('./sessions').submitTurnForMember(...args),
    dispatch: (store, hostId, envelope, options) => require('./sessions').dispatchTurnStartReliably(store, hostId, {
      ...envelope, payload: { ...envelope.payload, queueManaged: true },
    }, { ttlMs: 7 * 86400000, registerActive: false, ...options }),
    ...overrides,
  });
}

const isInternalHandbackTurn = (turnId) => String(turnId || '').startsWith('t_triage_handback_');

async function settleSilentHandbackTurn(store, sessionId, hostId, turnId) {
  const { session, result } = await store.mutateSession(sessionId, (latest) => {
    const active = { ...(latest.queueActiveTurns || {}) };
    const smActive = { ...(latest.superMasterActiveTurns || {}) };
    const outbox = (latest.queueOutbox || []).filter((entry) => entry.hostId !== hostId || entry.turnId !== turnId);
    let changed = outbox.length !== (latest.queueOutbox || []).length;
    if (active[turnId]?.hostId === hostId) { delete active[turnId]; changed = true; }
    if (smActive[turnId]?.hostId === hostId) { delete smActive[turnId]; changed = true; }
    if (!changed) return { abort: true, result: false };
    return {
      patch: { queueActiveTurns: active, superMasterActiveTurns: smActive, queueOutbox: outbox },
      result: true,
    };
  });
  if (result && session) await broadcastQueue(queueSnapshot(session));
  return result;
}

async function filterQueuePendingTurns(store, records) {
  const { isLeadTriageHandbackMessage, needsLeadTriageHandback } = require('../lib/leadTriage');
  const allowed = [];
  for (const record of records) {
    const session = record.sessionId ? await store.getSession(record.sessionId) : null;
    if (session?.isSuperMaster && record.turnId?.startsWith('t_verify_')) {
      const source = await store.getMessage(session.sessionId, record.envelope?.payload?.sourceMessageId);
      const meta = source?.superMasterVerificationMeta;
      const order = meta && await store.getWorkOrder(meta.roomId, meta.workOrderId);
      if (order?.verificationStatus !== 'pending_verification' || order.verificationSerial?.turnId !== record.turnId
        || !matchesSerialSource(order, { superMasterSessionId: session.sessionId }, source)) continue;
    }
    if (record.envelope?.payload?.workOrderAppendId && session?.workOrderId && session.workOrderRoomId) {
      const order = await store.getWorkOrder(session.workOrderRoomId, session.workOrderId);
      const append = findBoundAppend(order, record.hostId, session.sessionId, record.turnId);
      if (append?.appendId !== record.envelope.payload.workOrderAppendId || !isActiveAppend(append)) {
        await store.ackPendingTurn(record.hostId, record.turnId);
        continue;
      }
      if (await findStoredAppendReceipt(store, order, append)) continue;
    }
    if (session && record.turnId?.startsWith('t_triage_handback_')) {
      const source = await store.getMessage(session.sessionId, record.envelope?.payload?.sourceMessageId);
      if (isLeadTriageHandbackMessage(source)) {
        const meta = source.superMasterVerificationMeta;
        const order = await store.getWorkOrder(meta.roomId, meta.workOrderId);
        // Do not let polling acknowledge an enqueue before the durable handback receipt exists.
        if (needsLeadTriageHandback(order) && Number(order.triageAttempts || 1) === meta.triageAttempts) continue;
      }
    }
    const ref = session?.queueOutbox?.find((item) => item.turnId === record.turnId && item.hostId === record.hostId);
    const active = session?.queueActiveTurns?.[record.turnId]?.hostId === record.hostId;
    const managed = record.envelope?.payload?.queueManaged || ref || active;
    if (managed) {
      const { result: authorized } = await store.mutateSession(record.sessionId, async (current) => {
        const currentRef = current.queueOutbox?.find((item) => item.turnId === record.turnId && item.hostId === record.hostId);
        const currentActive = current.queueActiveTurns?.[record.turnId]?.hostId === record.hostId;
        const liveVerifier = Boolean(current.verificationRunId
          && current.queueActiveTurns?.[record.turnId]?.serverVerifierRunId === current.verificationRunId);
        const steeredBy = currentRef?.steeredBy || current.queueActiveTurns?.[record.turnId]?.steeredBy;
        if ((!currentRef && !currentActive) || currentRef?.deniedAt
          || current.queueActiveTurns?.[record.turnId]?.cancelRequestedAt || !await resolveQueueMember(store,
          currentRef?.memberId || record.envelope?.payload?.member?.memberId, current, record.hostId, record.envelope, liveVerifier)
          || (steeredBy && !await resolveQueueMember(store, steeredBy, current, record.hostId, record.envelope))) {
          return { abort: true };
        }
        return { patch: { queueActiveTurns: current.queueActiveTurns || {} }, result: true };
      });
      if (!authorized) {
        if (isInternalHandbackTurn(record.turnId)) {
          await store.ackPendingTurn(record.hostId, record.turnId);
          if (!await store.getPendingTurn(record.hostId, record.turnId)) {
            await settleSilentHandbackTurn(store, record.sessionId, record.hostId, record.turnId);
          }
          console.warn('[session.queue] Pending handback delivery silently settled after authorization change.', record.sessionId, record.turnId);
          continue;
        }
        await serviceFor(store).denyPending(record.sessionId, record.hostId, record.turnId,
          ref?.memberId || record.envelope?.payload?.member?.memberId);
        console.warn('[session.queue] Pending delivery excluded by current authorization.', record.sessionId, record.turnId);
        continue;
      }
    }
    allowed.push(record);
  }
  return allowed;
}

async function drainSessionQueue(store, sessionId, options = {}) {
  return serviceFor(store).drain(sessionId, options);
}

async function submitSessionTurn(store, sessionId, member, body, options) {
  try {
    return await serviceFor(store).submitImmediate(sessionId, member, body, options);
  } catch (error) {
    if (error instanceof QueueError) return errorResponse(error);
    throw error;
  }
}

const TURN_ID_EPOCH_RE = /^t_(\d{13})_/;

function resolveActiveTurnTimestampMs(turnId, turn) {
  const delivered = turn?.deliveredAt ? Date.parse(turn.deliveredAt) : NaN;
  if (Number.isFinite(delivered)) return delivered;
  const created = turn?.createdAt ? Date.parse(turn.createdAt) : NaN;
  if (Number.isFinite(created)) return created;
  const match = TURN_ID_EPOCH_RE.exec(String(turnId || ''));
  return match ? Number(match[1]) : NaN;
}

function isPriorDirectOrphan(otherTurnId, otherTurn, parentTurnId, parentTurn) {
  if (!otherTurn || !parentTurn) return false;
  if (otherTurn.cancelRequestedAt) return false;
  if (otherTurn.parentTurnIds?.includes(parentTurnId)) return false;
  const otherTs = resolveActiveTurnTimestampMs(otherTurnId, otherTurn);
  const parentTs = resolveActiveTurnTimestampMs(parentTurnId, parentTurn);
  if (Number.isFinite(otherTs) && Number.isFinite(parentTs)) {
    return otherTs < parentTs;
  }
  return !Number.isFinite(otherTs) && Number.isFinite(parentTs);
}

async function settleSessionQueue(store, sessionId, turnIds, hostId, {
  receipt = null,
  now = Date.now(),
  preStartMaxAutoRetries,
  preStartRetryDelaysMs,
} = {}) {
  const overrides = {};
  if (preStartMaxAutoRetries !== undefined) overrides.preStartMaxAutoRetries = preStartMaxAutoRetries;
  if (preStartRetryDelaysMs !== undefined) overrides.preStartRetryDelaysMs = preStartRetryDelaysMs;
  const service = serviceFor(store, overrides);
  const parentTurnId = turnIds[0];
  const priorOrphanTurnIds = [];
  let activeTurnSnapshot = null;
  if (parentTurnId && hostId) {
    const current = await store.getSession(sessionId);
    if (current?.queueActiveTurns?.[parentTurnId]) {
      activeTurnSnapshot = { ...current.queueActiveTurns[parentTurnId] };
    }
    if (current && current.kind !== 'room' && current.queueActiveTurns?.[parentTurnId]?.hostId === hostId) {
      const parentTurn = current.queueActiveTurns[parentTurnId];
      const outboxSet = new Set(
        (current.queueOutbox || []).filter((entry) => entry.hostId === hostId).map((entry) => entry.turnId),
      );
      const handled = new Set(turnIds);
      for (const [otherId, otherTurn] of Object.entries(current.queueActiveTurns || {})) {
        if (handled.has(otherId) || otherTurn?.hostId !== hostId || outboxSet.has(otherId)) continue;
        if (!isPriorDirectOrphan(otherId, otherTurn, parentTurnId, parentTurn)) continue;
        if (await store.getPendingTurn(hostId, otherId)) continue;
        priorOrphanTurnIds.push(otherId);
      }
    }
  }
  const failed = receipt?.role === 'system' && receipt.status === 'failed' && parentTurnId && !isInternalHandbackTurn(parentTurnId);
  const modelFailure = failed && (activeTurnSnapshot?.modelRecovery || rejectedModel(receipt.error || receipt.content));
  if (modelFailure && activeTurnSnapshot?.hostId === hostId) {
    // Keep the active fence in place until the model pause has committed.
    await service.applyFailureRecovery(sessionId, { turnId: parentTurnId, receipt, activeTurn: activeTurnSnapshot, now });
  }
  await service.settle(sessionId, turnIds, hostId, { priorOrphanTurnIds, receipt });
  if (failed && !modelFailure) {
    try {
      await service.applyFailureRecovery(sessionId, {
        turnId: parentTurnId,
        receipt,
        activeTurn: activeTurnSnapshot,
        now,
      });
    } catch (error) {
      console.error('[session.queue] Failure recovery state transition failed.', sessionId, parentTurnId, error.message);
    }
  }
  // Host retrying a terminal report is safe: the successor was registered by the same CAS that consumed its item.
  try {
    await service.drain(sessionId, { now });
  } catch (error) {
    // The terminal report is already persisted; retrying it cannot repair a rejected queued send.
    console.error('[session.queue] Continuation failed; retained for heartbeat recovery.', sessionId, error.message);
  }
}

async function recoverHostQueues(store, hostId, {
  idle = false,
  activeSessionIds = null,
  activeTurnIds = null,
  hostStartedAt = '',
  now = Date.now(),
  orphanIdleGraceMs = ORPHAN_IDLE_GRACE_MS,
  orphanIdleConfirmMs = ORPHAN_IDLE_CONFIRM_MS,
  forceBlobCleanup = false,
  forceStaleSweep = false,
} = {}) {
  const housekeeping = getRecoveryHousekeeping(store);
  const blobCleanupDue = forceBlobCleanup
    || (!housekeeping.blobCleanupInFlight && (now - housekeeping.lastBlobCleanupAt) >= GLOBAL_BLOB_CLEANUP_INTERVAL_MS);
  if (blobCleanupDue) {
    housekeeping.blobCleanupInFlight = true;
    try {
      await store.cleanupQueueOutboxBlobs('', now - ORPHAN_GRACE_MS);
      housekeeping.lastBlobCleanupAt = now;
    } catch (error) {
      console.error('[session.queue] Abandoned payload Blob cleanup failed; heartbeat will retry.', error.message);
    } finally {
      housekeeping.blobCleanupInFlight = false;
    }
  }
  const activeSessionSet = activeSessionIds instanceof Set
    ? activeSessionIds
    : (Array.isArray(activeSessionIds) ? new Set(activeSessionIds.filter(Boolean).map(String)) : null);
  const activeTurnSet = activeTurnIds instanceof Set
    ? activeTurnIds
    : (Array.isArray(activeTurnIds) ? new Set(activeTurnIds.filter(Boolean).map(String)) : null);
  const hostStartedMs = hostStartedAt ? Date.parse(hostStartedAt) : NaN;
  const lastHostSweepAt = housekeeping.lastHostStaleSweepAt.get(hostId) ?? -Infinity;
  const shouldSweepStaleSessions = forceStaleSweep
    || (now - lastHostSweepAt) >= STALE_OUTBOX_SWEEP_INTERVAL_MS;
  const sessions = await store.listSessionsForMember('', true);
  let sweptStaleSessions = true;
  for (const session of sessions) {
    const assigned = session.hostId === hostId || (session.kind === 'room'
      && (session.participants || []).some((pid) => (session.participantConfigs?.[pid]?.hostId || pid) === hostId));
    if (!assigned) continue;
    const hasQueueState = Boolean(
      (session.queuedTurns || []).length
      || (session.queueOutbox || []).length
      || session.queueDispatch?.inputOutboxId
      || session.queueDispatch?.outboxId
      || Object.keys(session.queueActiveTurns || {}).length,
    );
    const updatedMs = session.updatedAt ? Date.parse(session.updatedAt) : NaN;
    const isRecentSession = !Number.isFinite(updatedMs) || (now - updatedMs) <= RECENT_SESSION_WINDOW_MS;
    if (!hasQueueState && !isRecentSession && !shouldSweepStaleSessions) continue;
    try {
      await serviceFor(store).cleanupOutboxes(session.sessionId);
      if (hasQueueState) {
        if (session.kind !== 'room' && session.hostId === hostId) {
          const hasForeignActive = Object.values(session.queueActiveTurns || {}).some((turn) => turn?.hostId !== hostId);
          const hasForeignOutbox = (session.queueOutbox || []).some((entry) => entry?.hostId !== hostId);
          if (hasForeignActive || hasForeignOutbox) {
            const { session: cleaned, result: reclaimed } = await store.mutateSession(session.sessionId, (latest) => {
              if (latest.kind === 'room' || latest.hostId !== hostId) return { abort: true, result: null };
              const nextActive = {};
              const removedTurns = [];
              const foreignHosts = new Set();
              for (const [id, turn] of Object.entries(latest.queueActiveTurns || {})) {
                if (turn?.hostId === hostId) nextActive[id] = turn;
                else {
                  removedTurns.push(id);
                  if (turn?.hostId) foreignHosts.add(turn.hostId);
                }
              }
              const nextOutbox = [];
              const droppedOutboxIds = [];
              for (const entry of latest.queueOutbox || []) {
                if (entry?.hostId === hostId) nextOutbox.push(entry);
                else {
                  if (entry?.outboxId) droppedOutboxIds.push(entry.outboxId);
                  if (entry?.hostId) foreignHosts.add(entry.hostId);
                }
              }
              if (!removedTurns.length && !droppedOutboxIds.length) return { abort: true, result: null };
              return {
                patch: {
                  queueActiveTurns: nextActive,
                  queueOutbox: nextOutbox,
                  queueVersion: Number(latest.queueVersion || 0) + 1,
                },
                result: { removedTurns, droppedOutboxIds, foreignHosts: [...foreignHosts] },
              };
            });
            if (reclaimed) {
              console.warn('[session.queue] Reclaimed foreign-host orphaned active turns after host switch.', session.sessionId, reclaimed.removedTurns);
              for (const foreignHostId of reclaimed.foreignHosts) {
                await store.deletePendingTurnsForSession(foreignHostId, session.sessionId).catch(() => {});
              }
              if (typeof store.deleteQueueOutbox === 'function') {
                for (const outboxId of reclaimed.droppedOutboxIds) {
                  await store.deleteQueueOutbox(session.sessionId, outboxId).catch(() => {});
                }
              }
              await broadcastQueue(queueSnapshot(cleaned));
            }
          }
        }
        const sessionListedActive = activeSessionSet !== null && activeSessionSet.has(session.sessionId);
        const sessionIdle = activeSessionSet !== null ? !sessionListedActive : Boolean(idle);
        const activeForHost = Object.entries(session.queueActiveTurns || {}).filter(([, turn]) => turn.hostId === hostId);
        for (const [turnId, turn] of activeForHost) {
          if (turn.idleObservedAt && (!sessionIdle || activeTurnSet?.has(turnId))) {
            await store.mutateSession(session.sessionId, (latest) => {
              const current = latest.queueActiveTurns?.[turnId];
              if (current?.hostId !== hostId || !current.idleObservedAt) return { abort: true };
              const { idleObservedAt, ...active } = current;
              return { patch: { queueActiveTurns: { ...latest.queueActiveTurns, [turnId]: active } } };
            });
          }
        }
        for (const [turnId] of activeForHost) {
          const pending = await store.getPendingTurn(hostId, turnId);
          if (pending) await filterQueuePendingTurns(store, [pending]);
        }
        const messages = activeForHost.length ? await store.listMessages(session.sessionId, 500) : [];
        const receipts = new Map(messages.filter((m) => m.role === 'assistant' || m.role === 'system').map((m) => [m.turnId, m]));
        if (sessionIdle) {
          for (const [turnId, turn] of activeForHost) {
            if (activeTurnSet && activeTurnSet.has(turnId)) continue;
            if (turn.cancelRequestedAt && !receipts.has(turnId) && !await store.getPendingTurn(hostId, turnId)) {
              if (isInternalHandbackTurn(turnId)) {
                await settleSilentHandbackTurn(store, session.sessionId, hostId, turnId);
                continue;
              }
              const receipt = await persistExecutionReceipt(store, session, hostId, {
                messageId: `m_cancel_${turnId}`, turnId, role: 'system', status: 'cancelled',
                content: '回合已取消（宿主机已确认空闲）。', createdAt: turn.cancelRequestedAt,
              });
              receipts.set(turnId, receipt);
            }
          }
        }
        for (const [turnId] of activeForHost) {
          const receipt = receipts.get(turnId);
          if (receipt) {
            const result = await require('./sessions').handleAppendMessage({
              params: { sessionId: session.sessionId },
              json: async () => receipt,
            }, { authenticatedHost: { hostId }, persistedMessage: receipt, store });
            if (result.status >= 400) throw new QueueError(result.status, result.jsonBody.error);
          }
        }
        if (sessionIdle) {
          const candidates = Object.entries(session.queueActiveTurns || {}).filter(([turnId, turn]) =>
            turn.hostId === hostId && turn.parentTurnIds?.length && !(activeTurnSet && activeTurnSet.has(turnId)));
          if (candidates.length) {
            const terminal = new Set(receipts.keys());
            const settledSteers = [];
            for (const [turnId, turn] of candidates) {
              if (turn.parentTurnIds.every((parent) => terminal.has(parent))
                && !await store.getPendingTurn(hostId, turnId)) settledSteers.push(turnId);
            }
            if (settledSteers.length) {
              console.warn('[session.queue] Idle host confirmed steering ended without a separate terminal receipt.', session.sessionId);
              // Replay the parent receipt through the shared room and queue terminal path.
              for (const [parentId, receipt] of receipts) {
                const steeredTurnIds = settledSteers.filter((id) =>
                  session.queueActiveTurns[id].parentTurnIds.includes(parentId));
                if (!steeredTurnIds.length) continue;
                const result = await require('./sessions').handleAppendMessage({
                  params: { sessionId: session.sessionId },
                  json: async () => ({ ...receipt, steeredTurnIds }),
                }, { authenticatedHost: { hostId }, persistedMessage: receipt, store });
                if (result.status >= 400) throw new QueueError(result.status, result.jsonBody.error);
              }
            }
          }
        }
        const outboxTurnIds = new Set(
          (session.queueOutbox || []).filter((entry) => entry.hostId === hostId).map((entry) => entry.turnId),
        );
        for (const [turnId, turn] of activeForHost) {
          if (receipts.has(turnId) || turn.cancelRequestedAt || turn.parentTurnIds?.length) continue;
          if (outboxTurnIds.has(turnId)) continue;
          if (activeTurnSet && activeTurnSet.has(turnId)) continue;
          if (await store.getPendingTurn(hostId, turnId)) continue;
          const turnTs = resolveActiveTurnTimestampMs(turnId, turn);
          const idleConfirmed = sessionIdle && (
            !Number.isFinite(turnTs) || (now - turnTs) >= orphanIdleGraceMs
          );
          const hostRestartedPastDrain = Number.isFinite(hostStartedMs)
            && Number.isFinite(turnTs)
            && (hostStartedMs - turnTs) >= DRAIN_RECOVERY_GRACE_MS
            && !sessionListedActive;
          const stalePastHardLimit = Number.isFinite(turnTs)
            && (now - turnTs) >= STALE_ACTIVE_TURN_TTL_MS;
          if (!idleConfirmed && !hostRestartedPastDrain && !stalePastHardLimit) continue;
          if (idleConfirmed && !hostRestartedPastDrain && !stalePastHardLimit) {
            const observedMs = Date.parse(turn.idleObservedAt || '');
            if (!Number.isFinite(observedMs)) {
              await store.mutateSession(session.sessionId, (latest) => {
                const current = latest.queueActiveTurns?.[turnId];
                if (current?.hostId !== hostId || current.cancelRequestedAt || current.parentTurnIds?.length
                  || Number.isFinite(Date.parse(current.idleObservedAt || ''))
                  || latest.queueOutbox?.some((entry) => entry.hostId === hostId && entry.turnId === turnId)) {
                  return { abort: true };
                }
                return { patch: { queueActiveTurns: {
                  ...latest.queueActiveTurns, [turnId]: { ...current, idleObservedAt: new Date(now).toISOString() },
                } } };
              });
              continue;
            }
            if (now - observedMs < orphanIdleConfirmMs) continue;
            const latest = await store.getSession(session.sessionId);
            const current = latest?.queueActiveTurns?.[turnId];
            if (current?.hostId !== hostId || current.cancelRequestedAt
              || current.idleObservedAt !== turn.idleObservedAt
              || await store.getPendingTurn(hostId, turnId)) continue;
          }
          console.warn('[session.queue] Reclaiming orphaned active turn without terminal receipt.', session.sessionId, turnId);
          if (isInternalHandbackTurn(turnId)) {
            await settleSilentHandbackTurn(store, session.sessionId, hostId, turnId);
            continue;
          }
          const pauseInteractiveQueue = isInteractiveHumanSession(session) && (session.queuedTurns || []).length > 0;
          const receipt = await persistExecutionReceipt(store, session, hostId, {
            messageId: `m_orphan_${turnId}`,
            turnId,
            role: 'system',
            status: 'failed',
            failurePhase: 'orphan',
            zeroSideEffect: false,
            content: pauseInteractiveQueue
              ? '上一回合因宿主机重启或中断未返回结果，后续队列已暂停等待恢复或跳过。'
              : '上一回合因宿主机重启或中断未返回结果，已自动清理。',
            createdAt: new Date(now).toISOString(),
          });
          receipts.set(turnId, receipt);
          const result = await require('./sessions').handleAppendMessage({
            params: { sessionId: session.sessionId },
            json: async () => receipt,
          }, { authenticatedHost: { hostId }, persistedMessage: receipt, store });
          if (result.status >= 400) throw new QueueError(result.status, result.jsonBody.error);
        }
        await drainSessionQueue(store, session.sessionId, { now });
      }
    } catch (error) {
      sweptStaleSessions = false;
      console.error('[session.queue] Host heartbeat recovery failed.', session.sessionId, error.message);
    }
  }
  if (shouldSweepStaleSessions && sweptStaleSessions) {
    housekeeping.lastHostStaleSweepAt.set(hostId, now);
  }
}

async function authorizeQueue(request) {
  const member = authenticateMemberRequest(request);
  if (!member) throw new QueueError(401, 'Unauthorized');
  const sessionId = sanitizeId(request.params?.sessionId);
  if (!sessionId) throw new QueueError(400, 'Missing sessionId');
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) throw new QueueError(404, 'Session not found');
  const nodes = await store.listAgentNodes();
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    throw new QueueError(403, 'Host not permitted.');
  }
  return { member, session, sessionId, store };
}

async function readBody(request, optional = false) {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid object');
    return body;
  } catch {
    if (optional && !request.body) return {};
    throw new QueueError(400, 'Invalid JSON body.');
  }
}

function errorResponse(error) {
  if (!(error instanceof QueueError)) console.error('[session.queue] Operation failed.', error.message);
  return {
    status: error instanceof QueueError ? error.status : 503,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { error: error instanceof QueueError ? error.message : 'Queue operation could not complete; refresh and retry with the same clientItemId.' },
  };
}

async function handleSessionQueue(request, { operation, body: suppliedBody } = {}) {
  try {
    const { store, member, sessionId, session } = await authorizeQueue(request);
    const service = serviceFor(store);
    const method = operation || request.method;
    if (method !== 'GET' && await isReadonlyWatchSession(store, session)) {
      throw new QueueError(403, 'Imported Copilot Desktop sessions are readonly watch sessions; create a new web session.');
    }
    if (method !== 'GET' && session.sessionRole === VERIFIER_ROLE) {
      return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
    }
    const itemId = sanitizeId(request.params?.itemId);
    if (method === 'GET') {
      return {
        status: 200, headers: { 'Cache-Control': 'no-store' },
        jsonBody: queueSnapshot(await store.getSession(sessionId)),
      };
    }
    if (method === 'STEER') {
      if (isInteractiveSuperMasterSession(session)) {
        if (session.memberId !== member.memberId) throw new QueueError(403, 'Only the Super Master owner may send this session.');
        if (!session.queuedTurns?.some((item) => item.id === itemId)) throw new QueueError(404, 'Queued message not found.');
        await service.drain(sessionId);
        const snapshot = queueSnapshot(await store.getSession(sessionId));
        return {
          status: 202,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: { ...snapshot, queued: snapshot.queuedTurns.some((item) => item.id === itemId) },
        };
      }
      const response = await service.drain(sessionId, { steerItemId: itemId, member });
      if (!response) throw new QueueError(409, 'Queue is being edited or dispatched in another window.');
      return {
        ...response,
        jsonBody: { ...response.jsonBody, ...queueSnapshot(await store.getSession(sessionId)) },
      };
    }
    if (method === 'RECOVER') {
      const body = suppliedBody || await readBody(request);
      const snapshot = await service.recover(sessionId, member, {
        action: body.action,
        turnId: body.turnId,
        model: body.model,
      });
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: true, action: body.action, ...snapshot },
      };
    }
    const body = suppliedBody || await readBody(request, method === 'DELETE');
    await service.mutate(sessionId, member, method, itemId, body);
    // Editing, clearing or sorting while idle can be the last event after the previous host turn ended.
    await service.drain(sessionId);
    return {
      status: method === 'POST' ? 201 : 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: queueSnapshot(await store.getSession(sessionId)),
    };
  } catch (error) {
    return errorResponse(error);
  }
}

async function enqueueSessionTurn(request, body) {
  const response = await handleSessionQueue(request, { operation: 'POST', body });
  return response.status === 201
    ? { ...response, status: 202, jsonBody: { ...response.jsonBody, queued: true } } : response;
}

app.http('sessionQueue', {
  methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/queue',
  handler: handleSessionQueue,
});
app.http('sessionQueueItem', {
  methods: ['PATCH', 'DELETE'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/queue/{itemId}',
  handler: handleSessionQueue,
});
app.http('sessionQueueSteer', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/queue/{itemId}/steer',
  handler: (request) => handleSessionQueue(request, { operation: 'STEER' }),
});
app.http('sessionQueueRecover', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/queue/recover',
  handler: (request) => handleSessionQueue(request, { operation: 'RECOVER' }),
});

module.exports = {
  authorizeRecoveryPendingTurn,
  handleSessionQueue, enqueueSessionTurn, submitSessionTurn, drainSessionQueue, settleSessionQueue, recoverHostQueues,
  filterQueuePendingTurns, resolveQueueMember,
};
