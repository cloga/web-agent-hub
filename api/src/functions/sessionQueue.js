'use strict';

const {
  isStalledTurnActivity, reportedTurnState, isWorkOrderTurnOrphaned, hasRecentWorkOrderTurnActivity, ORPHAN_RUNNING_REASON,
} = require('../lib/turnLiveness');

const { isDeepStrictEqual } = require('node:util');
const { randomUUID } = require('node:crypto');
const { canRecoverRunningAppend } = require('../lib/dueWorkOrderSweep');
const {
  appendDispatchLeaseSeq, bindWorkOrderTurn, findBoundAppend, findBoundMainNode, findStoredAppendReceipt, getMainReceipt, isActiveAppend,
  isFencedAppendPending, matchesAppendRegistration, persistExecutionReceipt,
} = require('../lib/workOrderAppendLifecycle');
const { isTerminalExecutionReceipt } = require('../lib/workOrderDeliveryEvidence');
const { classifyTrustedDeliveryState } = require('../lib/criticAcceptance');
const { scheduleWorkOrderClaim } = require('../lib/workOrderClaim');
const { matchesSerialSource } = require('../lib/workOrderSerialVerification');
const { HOST_RESTART_CONTINUATION, appendOrphanReason } = require('../lib/hostRestartRecovery');
const { sameOrder } = require('../lib/workOrderContinuation');

const { app } = require('@azure/functions');
const { authenticateMemberRequest, canMemberAccessSession, canMemberDispatchHost, findMemberById, toPublicMember } = require('../lib/auth');
const { resolveSessionModelPreference } = require('../lib/chatPreferences');
const {
  activeCoordinatorProject, buildProjectContextBlock, buildProjectOrchestrationPrompt,
  matchingProjectWorkspaces, projectBackgroundWakeFields, projectOwnsOrder, resolveProjectOrderCoordinator, resolveProjectPhase,
} = require('../lib/projects');
const { authorizeStoredHostEnvelope } = require('../lib/authRouting');
const { getStore, pendingTurnDigest } = require('../lib/store');
const { sanitizeExternalSessionId, sanitizeTurnOptions } = require('../lib/storeShared');
const { EVENT_TYPES, EXECUTION_MODES, resolveDefaultExecutionMode, buildEnvelope, hostGroup, sessionGroup, sanitizeId, ROUTED_FOLLOWUP_ROLE } = require('../lib/protocol');
const { sendToGroup, sendToUser } = require('../lib/webPubSub');
const {
  createQueueService,
  queueRoutingBinding,
  queueSnapshot,
  queuePressureSnapshot,
  isInteractiveHumanSession,
  isQueueReceipt,
  isRestartReplayReceipt,
  findWakeReceipt,
  isNativeReplaySource,
  nativeWakeRegistration,
  QueueError,
  ORPHAN_GRACE_MS,
  ORPHAN_IDLE_GRACE_MS,
  ORPHAN_IDLE_CONFIRM_MS,
  DRAIN_RECOVERY_GRACE_MS,
} = require('../lib/sessionQueue');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { prepareCoordinatorIngress, withAutomaticPhase } = require('../lib/coordinatorPhase');
const { checkpointRecoveryNotice } = require('../lib/coordinatorContext');
const { buildSuperMasterSystemPrompt, isOrdinarySuperMaster, isInteractiveSuperMasterSession, MAX_RUNNER_EPOCH, runnerEpoch,
  isBackgroundWake, isNativeWakeReplay, nativeWakeOutboxId, superMasterRunnerPayload } = require('../lib/superMaster');
const {
  prepareSuperMasterHandover, checkpointPendingWakes, checkpointRetirement, retireCheckpointWakes, runnerTransitionPatch, postSuperMasterNotice,
} = require('../lib/superMasterSessions');
const { canReadPrimaryPhase } = require('../lib/superMasterHandover');
const { authorizeFollowupReplay, authorizeFollowupWake, isFollowupWakeMessage } = require('../lib/workOrderFollowup');
const { isDependencyStallWake, isDependencyStallWakeMessage, authorizeDependencyStallWake } = require('../lib/workOrderDependencyWake');
const { loadSuperMasterPolicy } = require('../lib/superMasterVerificationHandlers');
const { activeProjectForLead, canRequestProjectLeadLocalEdit, isInteractiveProjectLead, isProjectCoordinator } = require('../lib/projects');
const { projectCheckpointInputs, projectCheckpointPatch, projectHandoverContext } = require('../lib/projectCoordinator');
const { projectLocalEditForbidden } = require('./sessionTurnIngress');

const GLOBAL_OUTBOX_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const GLOBAL_OUTBOX_CLEANUP_LEASE_MS = 2 * 60 * 1000;
const GLOBAL_OUTBOX_SWEEP_LIMIT = 500;
const recoveryHousekeepingState = new WeakMap();

function getRecoveryHousekeeping(store) {
  let state = recoveryHousekeepingState.get(store);
  if (!state) {
    state = {
      nextGlobalOutboxCleanupAt: -Infinity,
      globalOutboxCleanupInFlight: false,
    };
    recoveryHousekeepingState.set(store, state);
  }
  return state;
}

async function runGlobalOutboxCleanup(store, now, { forceBlobCleanup = false, forceStaleSweep = false } = {}) {
  const housekeeping = getRecoveryHousekeeping(store);
  const forced = Boolean(forceBlobCleanup || forceStaleSweep);
  const localDue = forced
    || (!housekeeping.globalOutboxCleanupInFlight && now >= housekeeping.nextGlobalOutboxCleanupAt);
  if (!localDue) return;

  const prevInFlight = housekeeping.globalOutboxCleanupInFlight;
  if (!forced) housekeeping.globalOutboxCleanupInFlight = true;
  let claimedLeaseUntil = null;
  try {
    if (!forced && typeof store.claimQueueOutboxCleanup === 'function') {
      const leaseUntil = now + GLOBAL_OUTBOX_CLEANUP_LEASE_MS;
      const claim = await store.claimQueueOutboxCleanup(now, leaseUntil);
      if (!claim?.claimed) {
        if (Number.isFinite(claim?.notBefore) && claim.notBefore > now) {
          housekeeping.nextGlobalOutboxCleanupAt = Math.max(housekeeping.nextGlobalOutboxCleanupAt, claim.notBefore);
        }
        return;
      }
      claimedLeaseUntil = leaseUntil;
    }

    const before = now - ORPHAN_GRACE_MS;
    let allSucceeded = true;

    if ((!forced || forceStaleSweep) && typeof store.listAllQueueOutboxes === 'function') {
      try {
        const rows = await store.listAllQueueOutboxes({ limit: GLOBAL_OUTBOX_SWEEP_LIMIT });
        const agedSessionIds = new Set();
        for (const row of rows) {
          if (row?.sessionId && Date.parse(row.createdAt) < before) agedSessionIds.add(row.sessionId);
        }
        for (const sid of agedSessionIds) {
          try {
            await serviceFor(store).cleanupOutboxes(sid, { now });
          } catch (error) {
            allSucceeded = false;
            console.error('[session.queue] Global stale outbox row cleanup failed.', sid, error.message);
          }
        }
      } catch (error) {
        allSucceeded = false;
        console.error('[session.queue] Global stale outbox scan failed; will retry after lease.', error.message);
      }
    }

    if (!forced || forceBlobCleanup) {
      try {
        await store.cleanupQueueOutboxBlobs('', before);
      } catch (error) {
        allSucceeded = false;
        console.error('[session.queue] Abandoned payload Blob cleanup failed; will retry after lease.', error.message);
      }
    }

    if (allSucceeded) {
      const nextAt = now + GLOBAL_OUTBOX_CLEANUP_INTERVAL_MS;
      if (claimedLeaseUntil !== null && typeof store.finishQueueOutboxCleanup === 'function') {
        await store.finishQueueOutboxCleanup(claimedLeaseUntil, nextAt);
      }
      if (!forced) {
        housekeeping.nextGlobalOutboxCleanupAt = Math.max(housekeeping.nextGlobalOutboxCleanupAt, nextAt);
      }
    } else if (!forced) {
      housekeeping.nextGlobalOutboxCleanupAt = Math.max(
        housekeeping.nextGlobalOutboxCleanupAt,
        claimedLeaseUntil ?? (now + GLOBAL_OUTBOX_CLEANUP_LEASE_MS),
      );
    }
  } catch (error) {
    console.error('[session.queue] Global outbox cleanup lease check failed; heartbeat continues.', error.message);
    if (!forced) {
      housekeeping.nextGlobalOutboxCleanupAt = Math.max(
        housekeeping.nextGlobalOutboxCleanupAt,
        now + GLOBAL_OUTBOX_CLEANUP_LEASE_MS,
      );
    }
  } finally {
    if (!forced) housekeeping.globalOutboxCleanupInFlight = prevInFlight;
  }
}

async function publishQueuePressure(session, turnId, hostId) {
  if (!session || !isInteractiveSuperMasterSession(session) || session.hostId !== hostId) return;
  const active = session.queueActiveTurns?.[turnId];
  if (!active?.interactivePressure
    || active.hostId !== hostId || active.cancelRequestedAt) return;
  try {
    const result = await sendToUser({
      userId: `host:${hostId}`,
      signal: AbortSignal.timeout(2000),
      message: buildEnvelope(EVENT_TYPES.TURN_QUEUE_PRESSURE, queuePressureSnapshot(session),
        { sessionId: session.sessionId, turnId, hostId }),
    });
    if (!result.sent && result.reason !== 'pubsub_not_configured') {
      console.warn('[session.queue] Pressure signal not delivered.', result.reason || result.status);
    }
  } catch {
    console.warn('[session.queue] Pressure signal failed; turn retains its soft deadline.');
  }
}

function publishSuperMasterQueuePressure(session) {
  return Promise.all(Object.entries(session.queueActiveTurns || {})
    .filter(([, turn]) => turn.interactivePressure)
    .map(([turnId, turn]) => publishQueuePressure(session, turnId, turn.hostId)));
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

async function hasActiveProjectOrder(store, order) {
  return Boolean(await resolveProjectOrderCoordinator(store, order));
}

async function resolveQueueMember(store, memberId, session, targetHostId = '', envelope = null, allowLiveVerifier = false, appendCandidate = null) {
  if (await isReadonlyWatchSession(store, session)) return null;
  const { LEAD_TRIAGE, LEAD_TRIAGE_ROLE, LEAD_TRIAGE_CONTINUATION, canAccessLeadTriage,
    leadContinuationAuthorized, isLeadTriageHandbackMessage, isIncompleteForHandback,
    authorizeLeadTriageHandback } = require('../lib/leadTriage');
  const { canAccessContinuation, explicitContinuationAccess } = require('../lib/workOrderContinuation');
  let triageOrder = null;
  let workOrder = null;
  const appendId = envelope?.payload?.workOrderAppendId;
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
    if (workOrder.projectId && !await hasActiveProjectOrder(store, workOrder)) return null;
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
    if (workOrder.projectId && !await hasActiveProjectOrder(store, workOrder)) return null;
  }
  const member = findMemberById(memberId);
  if (!member) return null;
  if (isProjectCoordinator(session) && (session.memberId !== memberId || !await activeProjectForLead(store, session)
    || (envelope && (envelope.payload?.sessionRole !== session.sessionRole
      || envelope.payload.runnerEpoch !== runnerEpoch(session))))) return null;
  const nodes = await store.listAgentNodes();
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  // Some older rework execution sessions lack backlink fields. In that case,
  // require the envelope to match an actual append in the referenced ledger.
  const appendOrder = workOrder || (appendId && targetHostId && envelope.payload.workOrderRoomId
    && envelope.payload.workOrderId && await store.getWorkOrder(envelope.payload.workOrderRoomId, envelope.payload.workOrderId));
  // Only the pre-commit ACL probe supplies a candidate; delivery must resolve a persisted append.
  const append = appendOrder && (findBoundAppend(appendOrder, targetHostId, session.sessionId, envelope?.turnId)
    || (appendCandidate && appendCandidate.turnId === envelope?.turnId && appendCandidate.targetHostId === targetHostId
      && appendCandidate.execSessionId === session.sessionId ? appendCandidate : null));
  if (append || appendId) {
    if (!isActiveAppend(append) || (appendId && append.appendId !== appendId)
      || ((append.requestedBy?.memberId || append.orphanRecoveryAttempts)
        && append.requestedBy?.memberId !== member.memberId)
      || (append.orphanRecoveryAttempts && (!canRecoverRunningAppend(workOrder)
        || session.workOrderId !== workOrder.workOrderId || session.workOrderRoomId !== workOrder.roomId))) return null;
    const room = await store.getSession(appendOrder.roomId);
    if (!room || (!appendOrder.projectId && room.kind !== 'room' && !room.isSuperMaster)
      || !canMemberAccessSession(member, room, nodeMap.get(room.hostId) || null, nodeMap)
      || await isReadonlyWatchSession(store, room)) return null;
    if (room.archivedAt) {
      if (appendOrder.projectId) {
        const phase = await resolveProjectPhase(store, room);
        if (!phase || !projectOwnsOrder(phase.project, appendOrder, room)) return null;
      } else {
        if (!canReadPrimaryPhase(room, member, nodeMap)) return null;
        const phases = await store.listSessionsForMember(member.memberId);
        if (!phases.some((phase) => !phase.archivedAt && !phase.rolloverTargetId
          && canReadPrimaryPhase(phase, member, nodeMap))) return null;
      }
    }
    if (appendOrder.projectId && !workOrder) {
      const phase = await resolveProjectPhase(store, room);
      if (!phase || !projectOwnsOrder(phase.project, appendOrder, room)) return null;
    }
  }
  if (envelope?.turnId?.startsWith('t_triage_handback_')) {
    const source = await store.getMessage(session.sessionId, envelope.payload?.sourceMessageId);
    if (!isLeadTriageHandbackMessage(source)) return null;
    const meta = source.superMasterVerificationMeta;
    const order = await store.getWorkOrder(meta.roomId, meta.workOrderId);
    if (!isIncompleteForHandback(order)
      || !await authorizeLeadTriageHandback(store, session, order, meta, member, nodeMap)) return null;
  }
  if (isDependencyStallWake(envelope?.turnId)) {
    const payload = envelope.payload;
    const source = payload?.sourceMessageId && await store.getMessage(session.sessionId, payload.sourceMessageId);
    if (payload?.executionMode !== 'readonly' || payload.autoApprove !== false || payload.localEditPolicy !== 'orchestrate_only'
      || !await authorizeDependencyStallWake(store, session, member, source, envelope.turnId, nodeMap)) return null;
  }
  if (triageOrder && !await canAccessLeadTriage(store, member, session, triageOrder, nodeMap)) return null;
  if (appendOrder?.continuationOf) {
    const snapshot = appendOrder.configSnapshot?.nodes?.[targetHostId];
    if (!snapshot || (session.workspaceId || '') !== (snapshot.workspaceId || '')
      || (session.workspacePath || '') !== (snapshot.workspacePath || '')
      || !await canAccessContinuation(store, member, appendOrder.continuationOf, appendOrder.pivotRoot,
        { ...snapshot, kind: 'direct', hostId: targetHostId }, nodeMap, appendOrder,
        { ...explicitContinuationAccess(appendOrder), targetRoomId: appendOrder.roomId })) return null;
  }
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) return null;
  if (targetHostId && !canMemberAccessSession(member, { ...session, kind: 'direct', hostId: targetHostId },
    nodeMap.get(targetHostId) || null, nodeMap)) return null;
  if (isNativeWakeReplay(envelope?.turnId)) {
    const wakeTurnId = nativeWakeRegistration(session, envelope.turnId)?.followupWakeTurnId;
    const active = session.superMasterActiveTurns?.[envelope.turnId];
    if (!wakeTurnId || envelope.payload.runnerEpoch !== active.runnerEpoch
      || envelope.payload.sourceMessageId !== active.sourceMessageId) return null;
    const source = await store.getMessage(session.sessionId, active.sourceMessageId);
    if (isDependencyStallWake(wakeTurnId) && envelope.payload.localEditPolicy !== 'orchestrate_only') return null;
    if (!await authorizeNativeWakeSource(store, session, member, nodeMap, source, wakeTurnId)) return null;
  }
  if (targetHostId) {
    const host = (await store.listHosts()).find((host) => host.hostId === targetHostId);
    const node = nodeMap.get(targetHostId);
    if (!host || node?.enabled === false || (appendOrder?.projectId && !node)) return null;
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
      const tree = appendOrder?.projectId ? matchingProjectWorkspaces(host, appendOrder.configSnapshot?.projectRepo) : host.workspaceTree || [];
      const workspace = tree.find((ws) =>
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

function authorizeNativeWakeSource(store, session, member, nodeMap, source, turnId) {
  return isDependencyStallWake(turnId)
    ? authorizeDependencyStallWake(store, session, member, source, turnId, nodeMap)
    : authorizeFollowupReplay(store, session, member, nodeMap, source, turnId);
}

function serviceFor(store, overrides = {}) {
  return createQueueService({
    store,
    resolveMember: (...args) => resolveQueueMember(store, ...args),
    prepareNativeCheckpoint: async (session, member, retireTurnId = '') => {
      if (runnerEpoch(session) >= MAX_RUNNER_EPOCH || session.queueDispatch
        || Object.keys(session.queueActiveTurns || {}).some((id) => id !== retireTurnId)
        || Object.keys(session.superMasterActiveTurns || {}).some((id) => id !== retireTurnId)
        || (session.queueOutbox || []).some((entry) => entry.turnId !== retireTurnId)) return null;
      const { sessionId, hostId } = session;
      if (isInteractiveProjectLead(session)) {
        const { messages, activeWorkOrders } = await projectCheckpointInputs(store, session,
          session.superMasterActiveTurns?.[retireTurnId]?.sourceMessageId);
        const transition = projectCheckpointPatch(session, messages, activeWorkOrders);
        return session.superMasterLease?.expiresAt > Date.now() ? { transition, pending: [] } : null;
      }
      const [agentNodes, history] = await Promise.all([
        store.listAgentNodes(),
        store.listMessagePage(sessionId, { limit: 80 }),
      ]);
      const nodeMap = new Map(agentNodes.map((node) => [node.agentId, node]));
      if (retireTurnId && nodeMap.get(hostId)?.adapterType !== 'copilot-cli') return null;
      if (!canMemberAccessSession(member, session, nodeMap.get(hostId) || null, nodeMap)) return null;
      const pending = await checkpointPendingWakes(store, session, member, nodeMap, retireTurnId);
      if (!pending) return null;
      const transition = await runnerTransitionPatch(store, session, session, member, nodeMap, history.messages, {
        reason: 'native_checkpoint_recovery', pending,
      });
      return session.superMasterLease.expiresAt > Date.now() ? { transition, pending } : null;
    },
    prepareNativeWakeReplay: async (session, member, source, wake, turnId) => {
      const { sessionId, hostId } = session;
      const nodes = await store.listAgentNodes();
      const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
      if (!await authorizeNativeWakeSource(store, session, member, nodeMap, source, wake.turnId)) return null;
      const projectLead = isInteractiveProjectLead(session);
      const project = projectLead ? await activeCoordinatorProject(store, session) : null;
      if (projectLead && (!project || project.ownerMemberId !== member.memberId)) return null;
      const dependencyWake = isDependencyStallWake(wake.turnId);
      const [policy, history] = await Promise.all([
        loadSuperMasterPolicy(store, member, { orchestrateOnly: dependencyWake || projectLead }),
        projectLead ? Promise.resolve({ messages: [] }) : store.listMessagePage(sessionId, { limit: 80 }),
      ]);
      const handover = projectLead
        ? [buildProjectContextBlock(project), projectHandoverContext(session)].filter(Boolean).join('\n\n')
        : await prepareSuperMasterHandover(store, session, member, nodeMap, history.messages,
          dependencyWake ? { activeWorkOrders: [] } : undefined);
      const envelope = buildEnvelope(EVENT_TYPES.TURN_START, {
        ...(projectLead
          ? projectBackgroundWakeFields(project, session)
          : { ...superMasterRunnerPayload(session, { background: true }), workspacePath: session.workspacePath || undefined, isSuperMaster: true }),
        prompt: [handover, wake.prompt].filter(Boolean).join('\n'),
        member: toPublicMember(member),
        sourceMessageId: source.messageId,
        superMasterSystemPrompt: projectLead ? buildProjectOrchestrationPrompt(policy) : buildSuperMasterSystemPrompt(policy),
        hubMemoryContext: true,
        localEditPolicy: projectLead ? 'orchestrate_only' : (policy.localEditPolicy || 'orchestrate_only'),
        executionMode: 'readonly',
        autoApprove: false,
        queueManaged: true,
        deliveryMode: 'queue',
        reportFailureToHub: true,
        ...(source.superMasterVerificationMeta?.quietPolicy ? { quietPolicy: source.superMasterVerificationMeta.quietPolicy } : {}),
        ...(wake.model ? { model: wake.model, autoWakeModelRouting: wake.autoWakeModelRouting } : {}),
      }, { sessionId, turnId, hostId, sessionGroup: sessionGroup(sessionId) });
      envelope.payload.queueBinding = queueRoutingBinding(session, envelope);
      return envelope;
    },
    publish: broadcastQueue,
    publishPressure: publishSuperMasterQueuePressure,
    submit: (...args) => require('./sessions').submitTurnForMember(...args),
    dispatch: async (store, hostId, envelope, options) => {
      const delivery = await require('./sessions').dispatchTurnStartReliably(store, hostId, {
        ...envelope, payload: { ...envelope.payload, queueManaged: true },
      }, {
        ttlMs: 7 * 86400000, registerActive: false, ...options,
        ...(isProjectCoordinator(envelope.payload) ? { requireDurability: true } : {}),
      });
      if (delivery.sent && envelope.payload.queuePressure) {
        // Cover a queue mutation whose signal overtook turn.start during dispatch.
        try {
          const current = await store.getSession(envelope.sessionId);
          if (current?.queueVersion > envelope.payload.queuePressure.queueVersion) {
            await publishQueuePressure(current, envelope.turnId, hostId);
          }
        } catch {
          console.warn('[session.queue] Pressure snapshot unavailable after dispatch.');
        }
      }
      return delivery;
    },
    ...overrides,
  });
}

const isInternalHandbackTurn = (turnId) => String(turnId || '').startsWith('t_triage_handback_');
const isDependencyStallTurn = (session, turnId) => isDependencyStallWake(turnId)
  || isDependencyStallWake(session && nativeWakeRegistration(session, turnId)?.followupWakeTurnId);
const isSilentInternalWake = (session, turnId) => isInternalHandbackTurn(turnId) || isDependencyStallTurn(session, turnId);

async function settleSilentBackgroundTurn(store, sessionId, hostId, turnId, deniedRecord) {
  const { session, result } = await store.mutateSession(sessionId, async (latest) => {
    const active = { ...(latest.queueActiveTurns || {}) };
    const smActive = { ...(latest.superMasterActiveTurns || {}) };
    const wake = smActive[turnId];
    if (deniedRecord && (!wake || wake.sourceMessageId !== deniedRecord.envelope.payload.sourceMessageId
      || wake.runnerEpoch !== deniedRecord.envelope.payload.runnerEpoch || wake.deliveredAt || active[turnId]?.deliveredAt
      || await store.getPendingTurn(hostId, turnId))) return { abort: true };
    const outbox = latest.queueOutbox || [];
    const dropped = outbox.filter((entry) => entry.hostId === hostId && entry.turnId === turnId);
    const packetId = active[turnId]?.hostId === hostId && active[turnId].nativeWakeOutboxId
      || (wake?.hostId === hostId && wake.nativeWakeOutboxId);
    let changed = dropped.length > 0;
    if (active[turnId]?.hostId === hostId) { delete active[turnId]; changed = true; }
    if (smActive[turnId]?.hostId === hostId) { delete smActive[turnId]; changed = true; }
    if (!changed) return { abort: true, result: false };
    return {
      patch: { queueActiveTurns: active, superMasterActiveTurns: smActive, queueOutbox: outbox.filter((entry) => !dropped.includes(entry)) },
      result: { packetIds: [packetId, ...dropped.map((entry) => entry.outboxId)].filter(Boolean) },
    };
  });
  for (const packetId of result?.packetIds || []) await store.deleteQueueOutbox(sessionId, packetId);
  if (result && session) await broadcastQueue(queueSnapshot(session));
  return result;
}

// A poll can race a late ACK even after its queue registration was repaired.
// Check the original binding on every poll; only rebuild a missing index.
async function pendingWakeRegistration(store, session, record) {
  const { canWatchOrder, isCurrentWatchBatchWake, watchBatchParticipantId } = require('../lib/watchBatch');
  const { hostId, sessionId, turnId, envelope } = record;
  const wake = session.superMasterActiveTurns?.[turnId];
  const existing = session.queueActiveTurns?.[turnId];
  const payload = envelope?.payload;
  const watchWake = turnId.startsWith('t_followup_watch_');
  const routedWake = session.sessionRole === require('../lib/workOrderFollowupBatch').ROUTED_FOLLOWUP_ROLE
    && session.hidden && !session.archivedAt && payload?.scopedFollowupRunner === true;
  const projectLead = isInteractiveProjectLead(session);
  const validRolePayload = projectLead
    ? !payload?.isSuperMaster && payload?.sessionRole === session.sessionRole && payload.projectId === session.projectId
      && payload.turnProfile === 'project_coordinator_background'
    : payload?.isSuperMaster === true;
  if ((!routedWake && !isInteractiveSuperMasterSession(session) && !projectLead)
    || session.hostId !== hostId || wake?.hostId !== hostId
    || session.superMasterCompletedTurns?.[turnId] || session.superMasterLease?.expiresAt > Date.now()
    || wake.deliveredAt || existing?.deliveredAt
    || (existing && existing.hostId !== hostId)
    || envelope?.type !== EVENT_TYPES.TURN_START || envelope.hostId !== hostId
    || envelope.sessionId !== sessionId || envelope.turnId !== turnId
    || !validRolePayload || payload.queueManaged !== true
    || payload.executionMode !== (watchWake ? 'no_tools' : 'readonly') || payload.autoApprove !== false
    || payload.member?.memberId !== session.memberId || payload.runnerEpoch !== runnerEpoch(session)
    || payload.runnerEpoch !== wake.runnerEpoch || !wake.sourceMessageId || payload.sourceMessageId !== wake.sourceMessageId) return null;
  if (isNativeWakeReplay(turnId)) return nativeWakeRegistration(session, turnId);
  const registration = existing || { hostId, createdAt: wake.startedAt };
  if (isDependencyStallWake(turnId)) return { ...registration,
    ...(wake.nativeWakeOutboxId ? { nativeWakeOutboxId: wake.nativeWakeOutboxId } : {}) };
  if (!isInternalHandbackTurn(turnId)) {
    const member = findMemberById(session.memberId);
    const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
    const source = await store.getMessage(sessionId, wake.sourceMessageId);
    if (watchWake) {
      const authorize = (order) => canWatchOrder(store, session, member, order, nodes);
      return member && existing && payload.watchBatchReport === true && payload.participantId === watchBatchParticipantId(turnId)
        && await isCurrentWatchBatchWake(store, source, sessionId, turnId, { authorize }) ? existing : null;
    }
    if (!member || !await authorizeFollowupWake(store, session, member, nodes, source, turnId)) return null;
    if (existing) return existing;
    const outboxId = wake.nativeWakeOutboxId || nativeWakeOutboxId(turnId, wake.runnerEpoch);
    const retained = (await store.getQueueOutbox(sessionId, outboxId))?.nativeWake;
    if (retained?.sourceMessageId === wake.sourceMessageId && retained.turnId === turnId
      && retained.hostId === hostId && retained.runnerEpoch === wake.runnerEpoch) registration.nativeWakeOutboxId = outboxId;
  }
  return registration;
}

async function filterQueuePendingTurns(store, records, { forHostPoll = false } = {}) {
  const { isLeadTriageHandbackMessage, needsLeadTriageHandback } = require('../lib/leadTriage');
  const { filterProjectPatrolPendingTurn, isProjectPatrolTurn } = require('../lib/projectPatrolWake');
  const allowed = [];
  for (const record of records) {
    if (isProjectPatrolTurn(record.turnId)) {
      if (await filterProjectPatrolPendingTurn(store, record, { forHostPoll, resolveMember: (current) =>
        resolveQueueMember(store, record.envelope?.payload?.member?.memberId, current, record.hostId, record.envelope),
      })) allowed.push(record);
      continue;
    }
    const fencedAppend = isFencedAppendPending(record);
    const session = record.sessionId ? await store.getSession(record.sessionId) : null;
    if (session?.deferredBackgroundWake?.turnId === record.turnId) continue;
    const retired = checkpointRetirement(session, record);
    if (retired) {
      await retireCheckpointWakes(store, record.hostId, [retired]);
      continue;
    }
    if (session?.isSuperMaster && record.turnId?.startsWith('t_verify_')) {
      const source = await store.getMessage(session.sessionId, record.envelope?.payload?.sourceMessageId);
      const meta = source?.superMasterVerificationMeta;
      const order = meta && await store.getWorkOrder(meta.roomId, meta.workOrderId);
      if (order?.verificationStatus !== 'pending_verification' || order.verificationSerial?.turnId !== record.turnId
        || !matchesSerialSource(order, { superMasterSessionId: session.sessionId }, source)) continue;
    }
    let bound = await bindWorkOrderTurn(store, session, record.hostId, record.envelope);
    if (!bound || (bound.order && record.turnId !== bound.envelope.turnId)) {
      if (!fencedAppend) await store.ackPendingTurn(record.hostId, record.turnId);
      console.warn('[session.queue] Pending turn excluded by invalid or inactive work-order binding.', record.sessionId, record.turnId);
      continue;
    }
    if (fencedAppend && (!bound.append || appendDispatchLeaseSeq(bound.append) !== record.dispatchLeaseSeq)) continue;
    if (session && record.turnId?.startsWith('t_triage_handback_')) {
      const source = await store.getMessage(session.sessionId, record.envelope?.payload?.sourceMessageId);
      if (isLeadTriageHandbackMessage(source)) {
        const meta = source.superMasterVerificationMeta;
        const order = await store.getWorkOrder(meta.roomId, meta.workOrderId);
        // Do not let polling acknowledge an enqueue before the durable handback receipt exists.
        if (needsLeadTriageHandback(order) && Number(order.triageAttempts || 1) === meta.triageAttempts) continue;
      }
    }
    if (bound.append && await findStoredAppendReceipt(store, bound.order, bound.append)) continue;
    if (bound.node && (bound.node.backgroundWait || await getMainReceipt(store, record.sessionId, record.turnId))) continue;
    const ref = session?.queueOutbox?.find((item) => item.turnId === record.turnId && item.hostId === record.hostId);
    const active = session?.queueActiveTurns?.[record.turnId]?.hostId === record.hostId;
    const managed = fencedAppend || record.envelope?.payload?.queueManaged || ref || active || isBackgroundWake(record.turnId);
    if (managed) {
      const { result: authorized } = await store.mutateSession(record.sessionId, async (current) => {
        const currentRef = current.queueOutbox?.find((item) => item.turnId === record.turnId && item.hostId === record.hostId);
        const currentActive = current.queueActiveTurns?.[record.turnId]?.hostId === record.hostId;
        let restored = null;
        if (isBackgroundWake(record.turnId)) {
          restored = await pendingWakeRegistration(store, current, record);
          if (!restored) return { abort: true, result: 'stale' };
        }
        const liveVerifier = Boolean(current.verificationRunId
          && current.queueActiveTurns?.[record.turnId]?.serverVerifierRunId === current.verificationRunId);
        const steeredBy = currentRef?.steeredBy || current.queueActiveTurns?.[record.turnId]?.steeredBy;
        const permitted = (currentRef || currentActive || restored) && !currentRef?.deniedAt
          && !current.queueActiveTurns?.[record.turnId]?.cancelRequestedAt && await resolveQueueMember(store,
          currentRef?.memberId || bound.envelope?.payload?.member?.memberId, current, record.hostId, bound.envelope, liveVerifier)
          && (!steeredBy || await resolveQueueMember(store, steeredBy, current, record.hostId, record.envelope));
        if (restored) {
          if (permitted && await findWakeReceipt(store, record.sessionId, record.turnId, record.envelope.payload.sourceMessageId)) {
            return { abort: true, result: 'stale' };
          }
          const pending = await store.getPendingTurn(record.hostId, record.turnId);
          if (!isDeepStrictEqual(pending, record)) return { abort: true, result: 'stale' };
        }
        if (!permitted) return { abort: true };
        const queueActiveTurns = current.queueActiveTurns || {};
        if (restored && (!currentActive || forHostPoll)) {
          const registration = currentActive ? queueActiveTurns[record.turnId] : restored;
          // Exposure is irreversible even when the host has not sent its ACK yet.
          queueActiveTurns[record.turnId] = forHostPoll
            ? { ...registration, pollExposedAt: registration.pollExposedAt || new Date().toISOString() }
            : registration;
        }
        if (fencedAppend) {
          const activeTurn = queueActiveTurns[record.turnId];
          const pending = await store.getPendingTurn(record.hostId, record.turnId);
          if (!matchesAppendRegistration(activeTurn, record.hostId, record.dispatchLeaseSeq) || !pending
            || pendingTurnDigest(pending) !== pendingTurnDigest(record)) return { abort: true, result: 'stale' };
          const rebound = await bindWorkOrderTurn(store, current, record.hostId, record.envelope);
          if (!rebound?.append || appendDispatchLeaseSeq(rebound.append) !== record.dispatchLeaseSeq
            || await findStoredAppendReceipt(store, rebound.order, rebound.append)) return { abort: true, result: 'stale' };
          if (!forHostPoll) return { abort: true, result: { envelope: rebound.envelope } };
          const envelope = await authorizeStoredHostEnvelope(store, rebound.envelope, record.hostId);
          // Poll exposure and unsent withdrawal compete for the same session CAS.
          queueActiveTurns[record.turnId] = { ...activeTurn, deliveredAt: activeTurn.deliveredAt || new Date().toISOString() };
          return { patch: { queueActiveTurns }, result: { envelope } };
        }
        return { patch: { queueActiveTurns }, result: true };
      });
      if (authorized === 'stale') continue;
      if (!authorized) {
        if (fencedAppend && bound.append?.dispatchStatus === 'pending') continue;
        if (isSilentInternalWake(session, record.turnId)) {
          if (!fencedAppend) await store.ackPendingTurn(record.hostId, record.turnId, { expectedDigest: pendingTurnDigest(record) });
          if (!await store.getPendingTurn(record.hostId, record.turnId)) {
            await settleSilentBackgroundTurn(store, record.sessionId, record.hostId, record.turnId,
              isDependencyStallTurn(session, record.turnId) ? record : null);
          }
          console.warn('[session.queue] Pending background wake retired after authorization change.', record.sessionId, record.turnId);
          continue;
        }
        await serviceFor(store).denyPending(record.sessionId, record.hostId, record.turnId,
          ref?.memberId || record.envelope?.payload?.member?.memberId);
        console.warn('[session.queue] Pending delivery excluded by current authorization.', record.sessionId, record.turnId);
        continue;
      }
      if (fencedAppend) {
        allowed.push({ ...record, envelope: authorized.envelope });
        continue;
      }
      if (bound.order) {
        bound = await bindWorkOrderTurn(store, await store.getSession(record.sessionId), record.hostId, record.envelope);
        if (!bound) {
          await store.ackPendingTurn(record.hostId, record.turnId);
          console.warn('[session.queue] Work-order binding changed during pending authorization.', record.sessionId, record.turnId);
          continue;
        }
        if (bound.node && (bound.node.backgroundWait || await getMainReceipt(store, record.sessionId, record.turnId))) continue;
      }
    }
    if (bound.node && bound.order.automationMeta?.kind === HOST_RESTART_CONTINUATION) {
      // Pollers can see the enqueue before the recovery commits the handoff on the source.
      const ref = bound.order.continuationOf;
      const source = ref && await store.getWorkOrder(ref.roomId, ref.workOrderId);
      if (!source || source.stoppedAt || !sameOrder(source.supersededBy, bound.order)) continue;
    }
    allowed.push(bound.envelope?.payload?.turnProfile === 'super_master_interactive' && session
      ? { ...record, envelope: { ...bound.envelope, payload: {
        ...bound.envelope.payload, queuePressure: queuePressureSnapshot(session),
      } } }
      : (bound.envelope === record.envelope ? record : { ...record, envelope: bound.envelope }));
  }
  return allowed;
}

async function drainSessionQueue(store, sessionId, options = {}) {
  return serviceFor(store).drain(sessionId, options);
}

async function flushSessionOutbox(store, sessionId) {
  return serviceFor(store).flushOutbox(sessionId);
}

async function recoverNativeContextTurn(store, session, turnId, hostId) {
  const replay = await serviceFor(store).recoverNativeContext(session, turnId, hostId);
  if (replay?.visible) {
    try {
      await postSuperMasterNotice(store, replay.session, checkpointRecoveryNotice('native_checkpoint_recovery', runnerEpoch(replay.session)), {
        messageId: `m_checkpoint_${turnId}`, compactMeta: { reason: 'native_checkpoint_recovery', runnerEpoch: runnerEpoch(replay.session) },
      }, { insertOnly: true });
    } catch (error) {
      console.warn('[session.queue] Replay retained; checkpoint notice failed.', session.sessionId, turnId, error.message);
    }
  }
  return replay;
}

async function continueNativeContextReplay(store, sessionId, hostId, turnId, completedOutboxId) {
  await store.ackPendingTurn(hostId, turnId);
  try {
    await serviceFor(store).continueNativeContextReplay(sessionId, completedOutboxId);
  } catch (error) {
    console.error('[session.queue] Native context replay retained for heartbeat recovery.', sessionId, turnId, error.message);
  }
}

async function submitSessionTurn(store, sessionId, member, body, options) {
  try {
    return await serviceFor(store).submitImmediate(sessionId, member, body, options);
  } catch (error) {
    if (error instanceof QueueError) return errorResponse(error);
    throw error;
  }
}

function submittedQueueItemId(session, member, clientItemId) {
  return session.queueReceipts?.find((receipt) =>
    receipt.memberId === member.memberId && receipt.clientItemId === clientItemId)?.itemId;
}

async function queuedSubmissionBody(store, session, member, clientItemId, drained) {
  if (!session) throw new QueueError(404, 'Session not found.');
  const itemId = submittedQueueItemId(session, member, clientItemId);
  if (itemId) {
    const turnId = `t_${itemId}`;
    if (drained?.status === 202 && drained.jsonBody.turnId === turnId) return drained.jsonBody;
    if (session.queuedTurns?.some((item) => item.id === itemId)) {
      return { ...queueSnapshot(session), queued: true };
    }
    // Another drain (or the original request on a retry) may already have consumed this item.
    const message = await store.getMessage(session.sessionId, `m_${turnId}`);
    if (message?.role === 'user' && message.turnId === turnId) {
      return { turnId, message, realtimeDispatched: false };
    }
  }
  throw new QueueError(409, 'The submitted message is no longer queued and no saved turn was found.');
}

async function submitInteractiveSessionTurn(store, session, member, body) {
  const { submitTurnForMember } = require('./sessions');
  const clientItemId = String(body.clientItemId || randomUUID());
  const response = await submitTurnForMember(store, session, member, { ...body, clientItemId }, {
    queueIngress: true, superMasterLeaseWaitMs: 3000,
  });
  if (response.status !== 202 || !response.jsonBody.queued) return response;
  const { sessionId, session: successor, previousSession, notice, systemMessages } = response.jsonBody;
  let drained;
  try {
    drained = await drainSessionQueue(store, sessionId);
  } catch (error) {
    console.error('[session.queue] Drain failed after input was accepted.', sessionId, error.message);
  }
  try {
    const result = await queuedSubmissionBody(store, await store.getSession(sessionId), member, clientItemId, drained);
    return {
      ...response,
      jsonBody: {
        ...(successor ? { session: successor, previousSession, notice } : {}),
        ...result,
        ...(systemMessages?.length ? { systemMessages: [...systemMessages, ...(result.systemMessages || [])] } : {}),
      },
    };
  } catch (error) {
    return errorResponse(error);
  }
}

const TURN_ID_EPOCH_RE = /^t_(\d{13})_/;

function resolveActiveTurnCreatedMs(turnId, turn) {
  const created = turn?.createdAt ? Date.parse(turn.createdAt) : NaN;
  if (Number.isFinite(created)) return created;
  const match = TURN_ID_EPOCH_RE.exec(String(turnId || ''));
  return match ? Number(match[1]) : NaN;
}

function resolveActiveTurnTimestampMs(turnId, turn) {
  const delivered = Date.parse(turn?.deliveredAt);
  return Number.isFinite(delivered) ? delivered : resolveActiveTurnCreatedMs(turnId, turn);
}

function isPriorDirectOrphan(otherTurnId, otherTurn, parentTurnId, parentTurn) {
  if (!otherTurn || !parentTurn) return false;
  if (otherTurn.cancelRequestedAt) return false;
  if (otherTurn.parentTurnIds?.includes(parentTurnId)) return false;
  const otherTs = resolveActiveTurnCreatedMs(otherTurnId, otherTurn);
  const parentTs = resolveActiveTurnCreatedMs(parentTurnId, parentTurn);
  if (Number.isFinite(otherTs) && Number.isFinite(parentTs)) {
    return otherTs < parentTs;
  }
  return !Number.isFinite(otherTs) && Number.isFinite(parentTs);
}

async function settleSessionQueue(store, sessionId, turnIds, hostId, {
  receipt = null,
  claimReceipt = null,
  sourceMessage = null,
  now = Date.now(),
  preStartMaxAutoRetries,
  preStartRetryDelaysMs,
} = {}) {
  const overrides = {};
  if (preStartMaxAutoRetries !== undefined) overrides.preStartMaxAutoRetries = preStartMaxAutoRetries;
  if (preStartRetryDelaysMs !== undefined) overrides.preStartRetryDelaysMs = preStartRetryDelaysMs;
  const service = serviceFor(store, overrides);
  const parentTurnId = turnIds[0];
  const nativeContextStop = receipt?.role === 'system' && receipt.status === 'failed'
    && receipt.failurePhase === 'native_context' && receipt.zeroSideEffect === true;
  const backgroundNativeFailure = nativeContextStop && sourceMessage && !isNativeReplaySource(sourceMessage);
  const restartReplay = isRestartReplayReceipt(receipt);
  const priorOrphanTurns = new Map();
  let activeTurnSnapshot = null;
  let backgroundWake = isInternalHandbackTurn(parentTurnId);
  let isInternalHiddenRole = false;
  if (parentTurnId && hostId) {
    const current = await store.getSession(sessionId);
    if (current && (isOrdinarySuperMaster(current) || isProjectCoordinator(current))
      && (current.archivedAt || current.rolloverTargetId)) return;
    isInternalHiddenRole = Boolean(current && (
      current.sessionRole === VERIFIER_ROLE || current.sessionRole === 'super_master_lead_triage'
    ));
    if (current?.queueActiveTurns?.[parentTurnId]) {
      activeTurnSnapshot = { ...current.queueActiveTurns[parentTurnId] };
    }
    // An ACK removes the pending row before execution. A later Super Master
    // receipt is not evidence that an independent sibling stopped.
    const interactive = isInteractiveSuperMasterSession(current || {}) || isInteractiveProjectLead(current);
    backgroundWake ||= Boolean(current && (isOrdinarySuperMaster(current) || isProjectCoordinator(current)) && isBackgroundWake(parentTurnId));
    if (!receipt?.interruption && !interactive && current && current.kind !== 'room' && !current.workOrderId
      && current.queueActiveTurns?.[parentTurnId]?.hostId === hostId) {
      const parentTurn = current.queueActiveTurns[parentTurnId];
      const outboxSet = new Set(
        (current.queueOutbox || []).filter((entry) => entry.hostId === hostId).map((entry) => entry.turnId),
      );
      const handled = new Set(turnIds);
      for (const [otherId, otherTurn] of Object.entries(current.queueActiveTurns || {})) {
        if (handled.has(otherId) || otherTurn?.hostId !== hostId || outboxSet.has(otherId)) continue;
        if (!isPriorDirectOrphan(otherId, otherTurn, parentTurnId, parentTurn)) continue;
        priorOrphanTurns.set(otherId, otherTurn);
      }
    }
  }
  const shouldRecoverFailure = Boolean(
    (restartReplay || (receipt && receipt.role === 'system' && receipt.status === 'failed'))
    && parentTurnId && !backgroundWake && !backgroundNativeFailure && !isInternalHiddenRole,
  );
  const settled = await service.settle(sessionId, turnIds, hostId, {
    priorOrphans: { parent: activeTurnSnapshot, turns: priorOrphanTurns },
    ...(shouldRecoverFailure ? {
      failureRecovery: {
        turnId: parentTurnId,
        receipt,
        activeTurn: activeTurnSnapshot,
        now,
      },
    } : {}),
  });
  if (!settled?.session) return;
  if (settled.result?.releasedHostSlot && claimReceipt && isTerminalExecutionReceipt({ ...claimReceipt, role: receipt.role })) {
    const failed = classifyTrustedDeliveryState(claimReceipt).phase === 'failed_or_timed_out';
    void scheduleWorkOrderClaim(store, hostId, failed ? EVENT_TYPES.TURN_ERROR : EVENT_TYPES.TURN_DONE, `turn:${sessionId}:${parentTurnId}`);
  }
  if (isInternalHiddenRole && !(settled.session.queuedTurns || []).length
    && !(settled.session.queueOutbox || []).length && !settled.session.queueDispatch) {
    return;
  }
  // Host retrying a terminal report is safe: the successor was registered by the same CAS that consumed its item.
  try {
    await service.drain(sessionId, { now });
  } catch (error) {
    // The terminal report is already persisted; retrying it cannot repair a rejected queued send.
    console.error('[session.queue] Continuation failed; retained for heartbeat recovery.', sessionId, error.message);
  }
}

// Older queue-only orphan cleanup could leave a wake registered solely on
// Super Master. Observe both shapes without redispatching the hidden prompt.
async function reconcileBackgroundWake(store, session, turnId, { idle, now, graceMs, confirmMs, hostStartedMs, heartbeatSeenAt }) {
  const { isProjectPatrolSourceBinding, isProjectPatrolTurn } = require('../lib/projectPatrolWake');
  const patrol = isProjectPatrolTurn(turnId);
  const observed = session.superMasterActiveTurns[turnId];
  const { hostId, sessionId } = session;
  if (observed?.hostId !== hostId || observed.runnerEpoch !== runnerEpoch(session)
    || !observed.sourceMessageId || observed.steerParentTurnId) return;
  const started = Date.parse(observed.startedAt);
  const restartedSince = (time) => isDependencyStallTurn(session, turnId) && hostStartedMs > time && hostStartedMs <= now;
  if (!Number.isFinite(started) || (now - started < graceMs && !restartedSince(started)) || (!idle && !observed.idleObservedAt)) return;
  const { result } = await store.mutateSession(sessionId, async (latest) => {
    const wake = latest.superMasterActiveTurns?.[turnId];
    const queued = latest.queueActiveTurns?.[turnId];
    if (!(isInteractiveSuperMasterSession(latest) || isInteractiveProjectLead(latest)) || latest.hostId !== hostId
      || runnerEpoch(latest) !== observed.runnerEpoch || wake?.hostId !== hostId
      || wake.runnerEpoch !== observed.runnerEpoch || wake.startedAt !== observed.startedAt
      || wake.sourceMessageId !== observed.sourceMessageId || wake.idleObservedAt !== observed.idleObservedAt
      || latest.superMasterCompletedTurns?.[turnId] || wake.steerParentTurnId) {
      return { abort: true };
    }
    const active = { ...latest.superMasterActiveTurns };
    const lastActivity = patrol && wake.pollExposedAt && !wake.deliveredAt ? Date.parse(wake.pollExposedAt)
      : queued ? resolveActiveTurnTimestampMs(turnId, queued)
      : (wake.deliveredAt ? Date.parse(wake.deliveredAt) : started);
    if (!idle || !Number.isFinite(lastActivity) || (now - lastActivity < graceMs && !restartedSince(lastActivity))
      || latest.superMasterLease?.expiresAt > Date.now() || latest.queueDispatch
      || (queued && (queued.hostId !== hostId || queued.cancelRequestedAt || queued.parentTurnIds?.length))
      || latest.queueOutbox?.some((entry) => entry.turnId === turnId)
      || await store.getPendingTurn(hostId, turnId)) {
      if (!wake.idleObservedAt) return { abort: true };
      const { idleObservedAt, ...rest } = wake;
      active[turnId] = rest;
      return { patch: { superMasterActiveTurns: active } };
    }
    if (isNativeWakeReplay(turnId)) {
      // Rejoin the existing leased replay receipt path on the next heartbeat.
      const replay = nativeWakeRegistration(latest, turnId);
      if (queued || !replay) return { abort: true };
      const source = await store.getMessage(sessionId, wake.sourceMessageId);
      if (!source?.hidden || (!isFollowupWakeMessage(source)
        && !isDependencyStallWakeMessage(source, replay.followupWakeTurnId))) return { abort: true };
      return { patch: { queueActiveTurns: {
        ...latest.queueActiveTurns, [turnId]: { ...replay, idleObservedAt: new Date(now).toISOString() },
      } } };
    }
    const idleSince = Date.parse(wake.idleObservedAt);
    if (!Number.isFinite(idleSince) || idleSince < lastActivity) {
      active[turnId] = { ...wake, idleObservedAt: new Date(now).toISOString() };
      return { patch: { superMasterActiveTurns: active } };
    }
    // A terminal append can commit before its session bookkeeping. Never
    // retire against a receipt scan from an older version of the transcript.
    if (now - idleSince < confirmMs || latest.messageSeq !== session.messageSeq
      || latest.messageCount !== session.messageCount) return { abort: true };
    if ((patrol || isDependencyStallTurn(latest, turnId)) && heartbeatSeenAt
      && (await store.getHost(hostId))?.lastSeenAt !== heartbeatSeenAt) return { abort: true };
    const source = !patrol && await store.getMessage(sessionId, wake.sourceMessageId);
    // Urgent follow-up batches are visible system messages, not user input.
    const matchesSource = patrol ? isProjectPatrolSourceBinding(turnId, wake.sourceMessageId)
      : isInternalHandbackTurn(turnId)
      ? source?.hidden === true && require('../lib/leadTriage').isLeadTriageHandbackMessage(source)
      : isDependencyStallWake(turnId) ? isDependencyStallWakeMessage(source, turnId) : isFollowupWakeMessage(source);
    if (!matchesSource) return { abort: true };
    const queueActiveTurns = { ...latest.queueActiveTurns };
    delete queueActiveTurns[turnId];
    delete active[turnId];
    return { patch: {
      queueActiveTurns, superMasterActiveTurns: active,
      superMasterRetiredTurns: [...(latest.superMasterRetiredTurns || []), { hostId, turnId }].slice(-50),
      ...(latest.nativeContextSessionId ? { nativeContextSessionId: '', nativeContextNeedsCheckpoint: true } : {}),
    }, result: { packetId: queued?.nativeWakeOutboxId || wake.nativeWakeOutboxId } };
  }, { preserveUpdatedAt: true });
  if (result?.packetId) await store.deleteQueueOutbox(sessionId, result.packetId);
  if (result) console.warn('[session.queue] Retired idle background wake without terminal receipt.', sessionId, turnId);
}

async function recoverHostQueues(store, hostId, {
  idle = false,
  activeSessionIds = null,
  activeTurnIds = null,
  turnActivity = null,
  drainingSessionIds = [],
  heartbeatSeenAt = '',
  incompleteActivity = false,
  hostStartedAt = '',
  now = Date.now(),
  orphanIdleGraceMs = ORPHAN_IDLE_GRACE_MS,
  orphanIdleConfirmMs = ORPHAN_IDLE_CONFIRM_MS,
  forceBlobCleanup = false,
  forceStaleSweep = false,
} = {}) {
  await runGlobalOutboxCleanup(store, now, { forceBlobCleanup, forceStaleSweep });
  const activeSessionSet = activeSessionIds instanceof Set
    ? activeSessionIds
    : (Array.isArray(activeSessionIds) ? new Set(activeSessionIds.filter(Boolean).map(String)) : null);
  const activeTurnSet = activeTurnIds instanceof Set
    ? activeTurnIds
    : (Array.isArray(activeTurnIds) ? new Set(activeTurnIds.filter(Boolean).map(String)) : null);
  const stalledTurns = new Set((turnActivity || [])
    .filter((sample) => activeTurnSet?.has(sample.turnId) && isStalledTurnActivity(sample, now))
    .map((sample) => sample.turnId));
  const drainingSessions = new Set(drainingSessionIds);
  const hostStartedMs = hostStartedAt ? Date.parse(hostStartedAt) : NaN;
  const legacyPerSessionSweep = Boolean(forceStaleSweep && typeof store.listAllQueueOutboxes !== 'function');
  const sessions = await store.listSessionsForMember('', true);
  for (const session of sessions) {
    if ((isOrdinarySuperMaster(session) || isProjectCoordinator(session)) && (session.archivedAt || session.rolloverTargetId)) continue;
    const assigned = session.hostId === hostId || (session.kind === 'room'
      && (session.participants || []).some((pid) => (session.participantConfigs?.[pid]?.hostId || pid) === hostId));
    if (!assigned) continue;
    const superMaster = isInteractiveSuperMasterSession(session);
    const interactive = superMaster || isInteractiveProjectLead(session);
    const wakes = new Set(interactive ? Object.keys(session.superMasterActiveTurns || {}).filter((id) =>
      isBackgroundWake(id) && !session.queueActiveTurns?.[id]?.followupWakeTurnId) : []);
    const steers = interactive && Object.values(session.superMasterActiveTurns || {}).some((turn) => turn.steerParentTurnId);
    const hasQueueState = Boolean(
      wakes.size || steers || session.deferredBackgroundWake || (session.queuedTurns || []).length
      || (session.queueOutbox || []).length
      || session.queueDispatch?.inputOutboxId
      || session.queueDispatch?.outboxId
      || Object.keys(session.queueActiveTurns || {}).length,
    );
    if (!hasQueueState && !legacyPerSessionSweep) continue;
    try {
      await serviceFor(store).cleanupOutboxes(session.sessionId, { now });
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
                await store.deletePendingTurnsForSession(foreignHostId, session.sessionId,
                  interactive ? { beforeRunnerEpoch: runnerEpoch(cleaned) + 1 } : {});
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
        const unknownActivity = interactive && incompleteActivity;
        const sessionIdle = !unknownActivity && (activeSessionSet !== null ? !sessionListedActive : Boolean(idle));
        const canConfirmAbsence = sessionIdle || (turnActivity !== null && activeTurnSet && !drainingSessions.has(session.sessionId));
        const turnUnavailable = (id) => !incompleteActivity && (stalledTurns.has(id)
          || (canConfirmAbsence && !activeTurnSet?.has(id)));
        const activeForHost = Object.entries(session.queueActiveTurns || {}).filter(([, turn]) => turn.hostId === hostId);
        for (const [turnId, turn] of activeForHost) {
          if (turn.idleObservedAt && !turnUnavailable(turnId)) {
            await store.mutateSession(session.sessionId, (latest) => {
              const current = latest.queueActiveTurns?.[turnId];
              if (current?.hostId !== hostId || !current.idleObservedAt) return { abort: true };
              const { idleObservedAt, ...active } = current;
              return { patch: { queueActiveTurns: { ...latest.queueActiveTurns, [turnId]: active } } };
            });
          }
        }
        const trackedTurns = new Set(activeForHost.map(([id]) => id));
        for (const id of wakes) {
          const wake = session.superMasterActiveTurns[id];
          if (wake?.hostId === hostId && wake.runnerEpoch === runnerEpoch(session)) trackedTurns.add(id);
        }
        for (const turnId of trackedTurns) {
          const wake = session.superMasterActiveTurns?.[turnId];
          if (wake?.pendingAckDigest && wake.hostId === hostId && wake.runnerEpoch === runnerEpoch(session)) {
            // A crash between recording an ACK and deleting its row must not
            // block a checkpoint until TTL, or remove a replacement delivery.
            await store.ackPendingTurn(hostId, turnId, { expectedDigest: wake.pendingAckDigest });
          } else if (session.queueActiveTurns?.[turnId]?.hostId === hostId) {
            const pending = await store.getPendingTurn(hostId, turnId);
            if (pending) await filterQueuePendingTurns(store, [pending]);
          }
        }
        const messages = trackedTurns.size ? await store.listMessages(session.sessionId, 500) : [];
        const workOrderExecution = Boolean(session.workOrderId && session.workOrderRoomId);
        const receipts = new Map(messages
          .filter((m) => isQueueReceipt(m)
            && !(wakes.has(m.turnId) && m.messageId === session.superMasterActiveTurns[m.turnId].sourceMessageId)
            && (!workOrderExecution || isTerminalExecutionReceipt(m)))
          .map((m) => [m.turnId, m]));
        if (messages.length === 500 && interactive) {
          for (const turnId of trackedTurns) {
            const sourceId = session.superMasterActiveTurns?.[turnId]?.sourceMessageId;
            if (!sourceId || !isBackgroundWake(turnId) || receipts.has(turnId)
              || messages.some((m) => m.messageId === sourceId)) continue;
            const receipt = await findWakeReceipt(store, session.sessionId, turnId, sourceId);
            if (receipt) receipts.set(turnId, receipt);
          }
        }
        if (workOrderExecution) {
          for (const [turnId] of activeForHost) {
            const canonical = await getMainReceipt(store, session.sessionId, turnId);
            if (canonical) receipts.set(turnId, canonical);
          }
        }
        if (sessionIdle) {
          for (const [turnId, turn] of activeForHost) {
            if (activeTurnSet && activeTurnSet.has(turnId)) continue;
            if (turn.cancelRequestedAt && !receipts.has(turnId) && !await store.getPendingTurn(hostId, turnId)) {
              if (isSilentInternalWake(session, turnId)) {
                await settleSilentBackgroundTurn(store, session.sessionId, hostId, turnId);
                continue;
              }
              const receipt = await persistExecutionReceipt(store, session, hostId, {
                messageId: `m_cancel_${turnId}`, turnId, role: 'system', status: 'cancelled',
                content: '回合已取消（宿主机已确认空闲）。', createdAt: turn.cancelRequestedAt,
              });
              if (receipt) receipts.set(turnId, receipt);
            }
          }
        }
        for (const turnId of trackedTurns) {
          const receipt = receipts.get(turnId);
          if (receipt) {
            const result = await require('./sessions').handleAppendMessage({
              params: { sessionId: session.sessionId },
              json: async () => receipt,
            }, { authenticatedHost: { hostId }, persistedMessage: receipt, store });
            if (result.status >= 400) throw new QueueError(result.status, result.jsonBody.error);
          }
        }
        if (sessionIdle && !interactive && !isProjectCoordinator(session)) {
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
        for (const turnId of wakes) {
          if (receipts.has(turnId)) continue;
          await reconcileBackgroundWake(store, session, turnId, {
            idle: sessionIdle && !activeTurnSet?.has(turnId),
            now, graceMs: orphanIdleGraceMs, confirmMs: orphanIdleConfirmMs, hostStartedMs, heartbeatSeenAt,
          });
        }
        for (const [turnId, turn] of activeForHost) {
          if (wakes.has(turnId) || receipts.has(turnId) || turn.cancelRequestedAt || turn.parentTurnIds?.length) continue;
          const stalled = stalledTurns.has(turnId);
          const turnTs = resolveActiveTurnTimestampMs(turnId, turn);
          // A complete restart heartbeat includes draining workers. Still require the second idle observation.
          const restartObservedIdle = sessionIdle && !turn.followupWakeTurnId && activeSessionSet !== null && activeTurnSet !== null
            && hostStartedMs > turnTs && hostStartedMs <= now;
          const idleConfirmed = stalled || (
            restartObservedIdle || !Number.isFinite(turnTs) || (now - turnTs) >= orphanIdleGraceMs
          );
          const hostRestartedPastDrain = !incompleteActivity && !activeTurnSet?.has(turnId)
            && !(turn.followupWakeTurnId && turn.idleObservedAt)
            && Number.isFinite(hostStartedMs)
            && Number.isFinite(turnTs)
            && (hostStartedMs - turnTs) >= DRAIN_RECOVERY_GRACE_MS
            && !sessionListedActive;
          if (!turnUnavailable(turnId) && !hostRestartedPastDrain) continue;
          if (outboxTurnIds.has(turnId) || await store.getPendingTurn(hostId, turnId)) continue;
          const confirmedWorkerRestart = !stalled && (restartObservedIdle || hostRestartedPastDrain);
          let orphanedWorkOrder = null;
          if (workOrderExecution && !stalled) {
            const order = await store.getWorkOrder(session.workOrderRoomId, session.workOrderId);
            const append = findBoundAppend(order, hostId, session.sessionId, turnId);
            if (isActiveAppend(append) && !append.backgroundWait) {
              // Retire only the stale queue registration. The append ledger owns replay and its retry budget.
              if (!incompleteActivity && appendOrphanReason(append, await store.getHost(hostId), now)) {
                await store.mutateSession(session.sessionId, async (latest) => {
                  const current = latest.queueActiveTurns?.[turnId];
                  if (latest.archivedAt || latest.hostId !== hostId || !isDeepStrictEqual(current, turn)
                    || latest.queueOutbox?.some((entry) => entry.hostId === hostId && entry.turnId === turnId)
                    || await store.getPendingTurn(hostId, turnId)
                    || await findStoredAppendReceipt(store, order, append)) return { abort: true };
                  const { [turnId]: retired, ...queueActiveTurns } = latest.queueActiveTurns;
                  return { patch: { queueActiveTurns } };
                });
              }
              continue;
            }
            const node = findBoundMainNode(order, hostId, session.sessionId, turnId);
            if (node && !confirmedWorkerRestart && !(Date.parse(node.backgroundWait?.deadlineAt || '') <= now)) {
              if (!isWorkOrderTurnOrphaned(await store.getHost(hostId), node, now)
                || hasRecentWorkOrderTurnActivity(messages, turnId, now, 500)) continue;
              orphanedWorkOrder = node;
            }
          }
          if (!orphanedWorkOrder && !idleConfirmed && !hostRestartedPastDrain) continue;
          if (!orphanedWorkOrder && !hostRestartedPastDrain) {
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
          if (orphanedWorkOrder || heartbeatSeenAt) {
            const latestHost = await store.getHost(hostId);
            if (orphanedWorkOrder) {
              if (!isWorkOrderTurnOrphaned(latestHost, orphanedWorkOrder, now)) continue;
            } else if (latestHost?.lastSeenAt !== heartbeatSeenAt
              && (reportedTurnState(latestHost, turnId, Date.now()) !== (stalled ? 'stalled' : 'absent')
                || (confirmedWorkerRestart && latestHost?.startedAt !== hostStartedAt))) continue;
          }
          if (isSilentInternalWake(session, turnId)) {
            console.warn('[session.queue] Reclaiming orphaned active turn without terminal receipt.', session.sessionId, turnId);
            await settleSilentBackgroundTurn(store, session.sessionId, hostId, turnId);
            continue;
          }
          const pauseInteractiveQueue = !turn.followupWakeTurnId
            && isInteractiveHumanSession(session) && (session.queuedTurns || []).length > 0;
          const receipt = {
            messageId: `m_orphan_${turnId}`,
            turnId,
            role: 'system',
            status: 'failed',
            failurePhase: 'orphan',
            zeroSideEffect: false,
            ...(confirmedWorkerRestart ? {
              interruption: { reason: 'worker_restart', interruptedTurnId: turnId,
                hadToolExecution: null, recoverable: false },
            } : {}),
            content: orphanedWorkOrder ? `${ORPHAN_RUNNING_REASON}: 宿主机连续三次未报告此工单回合，已转入恢复。`
              : stalled ? '宿主机仍报告此回合，但长时间没有执行进展，已回收停滞回合。' : pauseInteractiveQueue
              ? '上一回合因宿主机重启或中断未返回结果，后续队列已暂停等待恢复或跳过。'
              : '上一回合因宿主机重启或中断未返回结果，已自动清理。',
            createdAt: new Date(now).toISOString(),
          };
          const result = await require('./sessions').handleAppendMessage({
            params: { sessionId: session.sessionId },
            json: async () => receipt,
          }, { authenticatedHost: { hostId }, orphanedAt: now, orphanSnapshot: interactive ? session : null, store });
          if (result.status >= 400) throw new QueueError(result.status, result.jsonBody.error);
          const saved = result.jsonBody?.message;
          if (saved?.failurePhase === 'orphan') {
            console.warn('[session.queue] Reclaiming orphaned active turn without terminal receipt.', session.sessionId, turnId);
            if (stalled) {
              const cancelled = await sendToGroup({
                group: hostGroup(hostId),
                message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, { reason: 'turn_stalled' }, {
                  sessionId: session.sessionId, turnId, hostId,
                }),
              });
              if (!cancelled.sent) console.warn('[session.queue] Could not signal stalled turn cancellation.', hostId, turnId, cancelled.reason);
            }
          }
        }
        if (interactive && (steers || activeForHost.some(([, turn]) => turn.parentTurnIds?.length))) {
          await serviceFor(store).reconcileSuperMasterSteers(session, hostId, {
            idle: sessionIdle, activeTurnIds: activeTurnSet, now, confirmMs: orphanIdleConfirmMs,
          });
        }
        const pendingConfirmItems = (session.queuedTurns || []).filter(
          (item) => item && item.awaitingSettleConfirm && item.retryOfTurnId,
        );
        if (pendingConfirmItems.length) {
          let sessionMessages = activeForHost.length ? messages : null;
          for (const item of pendingConfirmItems) {
            const itemCreatedMs = Date.parse(item.createdAt || '');
            const hostRestartedAfterItem = Number.isFinite(hostStartedMs)
              && Number.isFinite(itemCreatedMs)
              && hostStartedMs > itemCreatedMs;
            const confirmTimedOut = Number.isFinite(itemCreatedMs)
              && (now - itemCreatedMs) >= ORPHAN_GRACE_MS;
            if (!hostRestartedAfterItem && !confirmTimedOut) continue;
            if (!sessionMessages) {
              sessionMessages = await store.listMessages(session.sessionId, 500);
            }
            const failedReceipt = sessionMessages.find(
              (m) => m?.turnId === item.retryOfTurnId
                && ((m.role === 'system' && m.status === 'failed') || isRestartReplayReceipt(m)),
            ) || null;
            if (failedReceipt) {
              await settleSessionQueue(store, session.sessionId, [item.retryOfTurnId], hostId, {
                receipt: failedReceipt,
                now,
              });
            } else {
              const { session: cleared, result: clearedFlag } = await store.mutateSession(session.sessionId, (latest) => {
                const queue = Array.isArray(latest.queuedTurns) ? latest.queuedTurns : [];
                if (!queue.some((q) => q && q.retryOfTurnId === item.retryOfTurnId && q.awaitingSettleConfirm)) {
                  return { abort: true };
                }
                const nextQueue = queue.map((q) => {
                  if (!q || q.retryOfTurnId !== item.retryOfTurnId || !q.awaitingSettleConfirm) return q;
                  const { awaitingSettleConfirm, ...rest } = q;
                  return rest;
                });
                return { patch: { queuedTurns: nextQueue }, result: true };
              });
              if (clearedFlag && cleared) {
                await broadcastQueue(queueSnapshot(cleared));
              }
            }
          }
        }
        await drainSessionQueue(store, session.sessionId, { now });
      }
    } catch (error) {
      console.error('[session.queue] Host heartbeat recovery failed.', session.sessionId, error.message);
    }
  }
  const pendingBrief = sessions.find((session) => isInteractiveSuperMasterSession(session) && session.hostId === hostId
    && session.handoverBrief?.status === 'pending' && (!session.handoverBrief.leaseId || session.handoverBrief.leaseUntil <= now));
  if (pendingBrief) {
    await require('../lib/superMasterHandover').dispatchHandoverBrief(store, pendingBrief).catch(() => {
      console.warn('[super-master] Semantic Brief recovery deferred.');
    });
  }
}

async function authorizeQueue(request) {
  const member = authenticateMemberRequest(request);
  if (!member) throw new QueueError(401, 'Unauthorized');
  const sessionId = sanitizeId(request.params?.sessionId);
  if (!sessionId) throw new QueueError(400, 'Missing sessionId');
  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) throw new QueueError(404, 'Session not found');
  const nodes = await store.listAgentNodes();
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    throw new QueueError(403, 'Host not permitted.');
  }
  return { member, session, sessionId, store, nodeMap };
}

function sanitizeRelayReplyTo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim().slice(0, 128) : '';
  const role = typeof raw.role === 'string' ? raw.role.trim().slice(0, 32) : '';
  const senderName = typeof raw.senderName === 'string' ? raw.senderName.trim().slice(0, 80) : '';
  const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.trim().slice(0, 300) : '';
  if (!messageId && !excerpt) return null;
  return {
    ...(messageId ? { messageId } : {}),
    ...(role ? { role } : {}),
    ...(senderName ? { senderName } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

async function handleRelayOnlyQueueCommand({
  store,
  session,
  sessionId,
  member,
  method,
  itemId = '',
  body = null,
  targetHostRecord = null,
  nodeMap = null,
}) {
  if (session.kind === 'room' || session.isSuperMaster) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Relay-only mode is only supported for direct sessions.',
        code: 'RELAY_ONLY_DIRECT_ONLY',
      },
    };
  }
  const resolvedNodeMap = nodeMap || new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  const hostRecord = targetHostRecord || await store.getHost(session.hostId).catch(() => null);
  const sGroup = sessionGroup(sessionId);

  if (method === 'GET' || method === 'RECOVER') {
    await sendToGroup({
      group: hostGroup(session.hostId),
      message: buildEnvelope(
        EVENT_TYPES.SESSION_QUEUE_COMMAND,
        { operation: 'GET', relayOnly: true, sessionGroup: sGroup },
        { sessionId, hostId: session.hostId, sessionGroup: sGroup },
      ),
    }).catch(() => {});
    if (method === 'RECOVER') {
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: true, action: String(body?.action || ''), relayOnly: true },
      };
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        queuedTurns: [],
        queueVersion: -1,
        queueEditLock: null,
        queuePaused: null,
        relayOnly: true,
      },
    };
  }

  const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, resolvedNodeMap);
  if (!dispatchPerm || !dispatchPerm.allowed) {
    return {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: dispatchPerm?.reason || 'Host not permitted.' },
    };
  }

  const hostCaps = hostRecord?.capabilities || resolvedNodeMap.get(session.hostId)?.capabilities || null;
  if (hostCaps && hostCaps.allowQueue === false) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Turn queuing is disabled by this host.',
        code: 'HOST_QUEUE_DISABLED',
      },
    };
  }

  const payload = body && typeof body === 'object' ? body : {};
  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName || member.memberId,
    role: member.role,
    workspaceKey: member.workspaceKey || '',
  };

  let commandPayload;
  let turnId = '';
  let generatedItemId = itemId;

  if (method === 'POST') {
    if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          error: 'Cloud file attachments are disabled in relay-only mode. Use external URLs instead.',
          code: 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS',
        },
      };
    }
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { error: 'Prompt is required.' },
      };
    }
    const clientItemId = typeof payload.clientItemId === 'string' ? payload.clientItemId.trim().slice(0, 128) : '';
    generatedItemId = `q_${Date.now()}_${randomUUID().slice(0, 8)}`;
    turnId = `t_${generatedItemId}`;
    const resolvedModel = resolveSessionModelPreference({ session, host: hostRecord, bodyModel: payload.model });
    const model = typeof resolvedModel.effectiveModel === 'string' ? resolvedModel.effectiveModel.trim().slice(0, 120) : '';
    const turnOptions = sanitizeTurnOptions(payload);
    const externalSessionId = sanitizeExternalSessionId(payload.externalSessionId || session.dshSessionId || '');
    const rawExecMode = String(payload.executionMode || '').trim().toLowerCase();
    const executionMode = Object.values(EXECUTION_MODES).includes(rawExecMode)
      ? rawExecMode
      : resolveDefaultExecutionMode(member.role);
    const replyTo = sanitizeRelayReplyTo(payload.replyTo);
    const reasoningEffort = typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort.trim().slice(0, 32) : '';
    commandPayload = {
      operation: 'POST',
      itemId: generatedItemId,
      turnId,
      ...(clientItemId ? { clientItemId } : {}),
      prompt,
      ...(model ? { model } : {}),
      ...turnOptions,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(externalSessionId ? { externalSessionId, dshSessionId: externalSessionId } : {}),
      ...(replyTo ? { replyTo } : {}),
      workspacePath: session.workspacePath || '',
      executionMode,
      autoApprove: executionMode === EXECUTION_MODES.AUTOPILOT,
      member: memberPayload,
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'PATCH') {
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : undefined;
    const targetIndex = Number.isInteger(payload.targetIndex) ? payload.targetIndex : undefined;
    const order = Array.isArray(payload.order) ? payload.order.map((id) => sanitizeId(id)).filter(Boolean).slice(0, 100) : undefined;
    const editLock = typeof payload.editLock === 'string' && ['acquire', 'refresh', 'release'].includes(payload.editLock)
      ? payload.editLock
      : undefined;
    const lockToken = typeof payload.lockToken === 'string' ? payload.lockToken.trim().slice(0, 128) : undefined;
    commandPayload = {
      operation: 'PATCH',
      ...(itemId ? { itemId } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(targetIndex !== undefined ? { targetIndex } : {}),
      ...(order !== undefined ? { order } : {}),
      ...(editLock ? { editLock } : {}),
      ...(lockToken ? { lockToken } : {}),
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'DELETE') {
    const lockToken = typeof payload.lockToken === 'string' ? payload.lockToken.trim().slice(0, 128) : undefined;
    commandPayload = {
      operation: 'DELETE',
      ...(itemId ? { itemId } : {}),
      ...(lockToken ? { lockToken } : {}),
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else if (method === 'STEER') {
    if (!itemId) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { error: 'Missing itemId.' },
      };
    }
    commandPayload = {
      operation: 'STEER',
      itemId,
      member: memberPayload,
      sessionGroup: sGroup,
      relayOnly: true,
    };
  } else {
    return {
      status: 405,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: 'Unsupported queue operation.' },
    };
  }

  const delivery = await sendToGroup({
    group: hostGroup(session.hostId),
    message: buildEnvelope(
      EVENT_TYPES.SESSION_QUEUE_COMMAND,
      commandPayload,
      {
        sessionId,
        ...(turnId ? { turnId } : {}),
        hostId: session.hostId,
        sessionGroup: sGroup,
      },
    ),
  }).catch(() => ({ sent: false, reason: 'dispatch_exception' }));

  if (!delivery || !delivery.sent) {
    return {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        error: 'Relay host is offline or realtime transport unavailable.',
        code: 'RELAY_HOST_UNAVAILABLE',
      },
    };
  }

  if (method === 'POST') {
    return {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        queued: true,
        relayOnly: true,
        realtimeDispatched: true,
        sessionId,
        itemId: generatedItemId,
        turnId,
      },
    };
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      relayOnly: true,
      realtimeDispatched: true,
      sessionId,
      ...(itemId ? { itemId } : {}),
    },
  };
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
    jsonBody: {
      error: error instanceof QueueError ? error.message : 'Queue operation could not complete; refresh and retry with the same clientItemId.',
      ...(error instanceof QueueError && error.code ? { code: error.code } : {}),
    },
  };
}

async function handleSessionQueue(request, { operation, body: suppliedBody, steerOnEnqueue = false } = {}) {
  try {
    const { store, member, sessionId: requestedSessionId, session: requestedSession, nodeMap } = await authorizeQueue(request);
    let sessionId = requestedSessionId;
    let session = requestedSession;
    const service = serviceFor(store);
    const method = operation || request.method;
    if (method !== 'GET' && await isReadonlyWatchSession(store, session)) {
      throw new QueueError(403, 'Imported Copilot Desktop sessions are readonly watch sessions; create a new web session.');
    }
    if (method !== 'GET' && session.sessionRole === VERIFIER_ROLE) return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
    if (await require('../lib/cloudAgentSanitizers').isRelayOnlyTarget(store, session)) {
      const relayItemId = sanitizeId(request.params?.itemId);
      const relayBody = method === 'GET' ? null : (suppliedBody || await readBody(request, method === 'DELETE' || method === 'STEER'));
      return handleRelayOnlyQueueCommand({
        store,
        session,
        sessionId,
        member,
        method,
        itemId: relayItemId,
        body: relayBody,
        nodeMap,
      });
    }
    let phase;
    const postBody = method === 'POST' ? suppliedBody || await readBody(request) : null;
    if ((postBody?.prompt || postBody?.attachments?.length) && (isOrdinarySuperMaster(session) || isProjectCoordinator(session))) {
      const { nodeMap, hostMap } = await require('../lib/roomParticipants').loadNodeAndHostMaps(store);
      phase = await prepareCoordinatorIngress(store, session, member, nodeMap, hostMap, postBody.clientItemId);
      if (phase?.status === 409) return phase;
      if (phase?.session) {
        session = phase.session;
        sessionId = session.sessionId;
      }
    }
    if (postBody?.allowLocalEditOnce === true && !canRequestProjectLeadLocalEdit(session, member)) {
      return projectLocalEditForbidden();
    }
    if (method !== 'GET' && isProjectCoordinator(session) && !await activeProjectForLead(store, session)) {
      throw new QueueError(409, 'Open the current Project Lead chat before changing its queue.', 'PROJECT_SESSION_UNAVAILABLE');
    }
    if (method !== 'GET' && isOrdinarySuperMaster(session)) {
      if (session.memberId !== member.memberId) {
        throw new QueueError(403, 'Only the Super Master owner may modify this session queue.');
      }
      if (session.archivedAt || session.rolloverTargetId) {
        throw new QueueError(409, '此阶段已归档或正在交接，请打开当前 Super Master 后重试。', 'SUPER_MASTER_ARCHIVED');
      }
    }
    const itemId = sanitizeId(request.params?.itemId);
    if (method === 'GET') {
      return {
        status: 200, headers: { 'Cache-Control': 'no-store' },
        jsonBody: queueSnapshot(await store.getSession(sessionId)),
      };
    }
    if (method === 'STEER') {
      if (isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session)) {
        if (session.memberId !== member.memberId) throw new QueueError(403, 'Only the Super Master owner may send this session.');
        if (!session.queuedTurns?.some((item) => item.id === itemId)) throw new QueueError(404, 'Queued message not found.');
        const drained = await service.drain(sessionId, { steerItemId: itemId, member }) ?? await service.drain(sessionId);
        const receipt = drained?.jsonBody.turnId === `t_${itemId}` ? drained : null;
        const snapshot = queueSnapshot(await store.getSession(sessionId));
        return {
          status: receipt?.status ?? 202,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: { ...receipt?.jsonBody, ...snapshot, queued: snapshot.queuedTurns.some((item) => item.id === itemId) },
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
      });
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: true, action: body.action, ...snapshot },
      };
    }
    const body = postBody || suppliedBody || await readBody(request, method === 'DELETE');
    await service.mutate(sessionId, member, method, itemId, body);
    if (method === 'POST' && steerOnEnqueue) {
      const clientItemId = String(body.clientItemId);
      const current = await store.getSession(sessionId);
      const steerItemId = submittedQueueItemId(current, member, clientItemId);
      const steered = current.queuedTurns?.some((item) => item.id === steerItemId)
        ? await service.drain(sessionId, { steerItemId, member }) : null;
      const drained = steered ?? await service.drain(sessionId);
      return withAutomaticPhase({
        status: 202, headers: { 'Cache-Control': 'no-store' },
        jsonBody: await queuedSubmissionBody(store, await store.getSession(sessionId), member, clientItemId, drained),
      }, phase);
    }
    // Editing, clearing or sorting while idle can be the last event after the previous host turn ended.
    await service.drain(sessionId);
    return withAutomaticPhase({
      status: method === 'POST' ? 201 : 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: queueSnapshot(await store.getSession(sessionId)),
    }, phase);
  } catch (error) {
    return errorResponse(error);
  }
}

async function enqueueSessionTurn(request, body, { steer = false } = {}) {
  const response = await handleSessionQueue(request, { operation: 'POST', body, steerOnEnqueue: steer });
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
  handleSessionQueue, handleRelayOnlyQueueCommand, enqueueSessionTurn, submitSessionTurn, submitInteractiveSessionTurn, drainSessionQueue, flushSessionOutbox, settleSessionQueue, recoverHostQueues,
  filterQueuePendingTurns, resolveQueueMember, recoverNativeContextTurn, continueNativeContextReplay,
  broadcastSessionQueue: (session) => (session ? broadcastQueue(queueSnapshot(session)) : Promise.resolve()),
};
