'use strict';

const { pendingTurnDigest } = require('./storeShared');
const { withRoomSweepCleanup } = require('./roomSweepDeadline');
const { ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const DEFAULT_HUMAN_COOLDOWN_MS = 45000;
const RECLAIMABLE_WAKE_RE = /^t_(?:followup_(?:batch_)?[a-f0-9]{24}|triage_handback_[a-f0-9]{24})$/;

function isUrgentBackgroundWake(order) {
  return order?.escalationTier === 'needs_human_decision' || order?.pendingHumanApproval === true
    || order?.pendingApproval === true || order?.verificationStatus === 'escalated';
}

function isUrgentFollowupTrigger(order, hook = order?.followupHook) {
  return Boolean(order && hook && (hook.urgent === true || order.automationMeta?.kind === 'ledger_wave'
    || isUrgentBackgroundWake(order)));
}

function deferBackgroundWakeForHuman(session, { urgent = false, nowMs = Date.now(), ...options } = {}) {
  const { shouldDeferBackgroundWake } = require('./superMaster');
  if (shouldDeferBackgroundWake(session, options)) return true;
  if (urgent) return false;
  if (session?.deferredBackgroundWake) return true;
  const configured = process.env.HUB_BACKGROUND_WAKE_HUMAN_COOLDOWN_MS?.trim();
  const ms = configured ? Number(configured) : DEFAULT_HUMAN_COOLDOWN_MS;
  const cooldown = Number.isSafeInteger(ms) && ms >= 0 ? ms : DEFAULT_HUMAN_COOLDOWN_MS;
  return nowMs - Date.parse(session?.lastHumanActivityAt) < cooldown && cooldown > 0;
}

function hasActiveBackgroundWake(session) {
  const { isBackgroundWake, isInteractiveSuperMasterSession } = require('./superMaster');
  const { isInteractiveProjectLead } = require('./projects');
  return (isInteractiveSuperMasterSession(session) || isInteractiveProjectLead(session))
    && [session.queueActiveTurns, session.superMasterActiveTurns].some((turns) => Object.keys(turns || {}).some(isBackgroundWake));
}

function isFollowupTargetDefinitivelyDead(order, hook, ref, nowMs) {
  const { FOLLOWUP_STATUSES, TERMINAL_FOLLOWUP_STATUSES, isOrderStoppedOrSuperseded } = require('./workOrderFollowup');
  if (!order || isOrderStoppedOrSuperseded(order)) return true;
  if (!hook || hook.followupId !== ref.followupId || TERMINAL_FOLLOWUP_STATUSES.has(hook.status)) return true;
  const leased = Number(hook.wakeLeaseUntil || 0) > nowMs;
  if (hook.status === FOLLOWUP_STATUSES.REGISTERED || hook.status === FOLLOWUP_STATUSES.WAKE_PENDING) {
    return !leased;
  }
  if (hook.status === FOLLOWUP_STATUSES.ENQUEUED || hook.status === FOLLOWUP_STATUSES.RECEIVED) {
    return hook.wakeTurnId !== ref.turnId || hook.wakeMessageId !== ref.sourceMessageId
      || hook.wakeSessionId !== ref.sessionId || hook.wakeHostId !== ref.hostId
      || Boolean(ref.wakeEventKey && hook.wakeEventKey !== ref.wakeEventKey);
  }
  return false;
}

async function deadBackgroundWakeReclaimPlan(store, session, pending, { source = null, nowMs = Date.now() } = {}) {
  if (!session || !pending) return null;
  const { turnId, hostId, sessionId } = pending;
  if (!RECLAIMABLE_WAKE_RE.test(String(turnId || '')) || session.sessionId !== sessionId || session.hostId !== hostId) return null;
  const { isInteractiveSuperMasterSession, runnerEpoch } = require('./superMaster');
  const { isInteractiveProjectLead } = require('./projects');
  const routed = session.sessionRole === ROUTED_FOLLOWUP_ROLE && session.hidden && !session.archivedAt;
  if (!routed && !isInteractiveSuperMasterSession(session) && !isInteractiveProjectLead(session)) return null;
  if (session.superMasterLease?.expiresAt > nowMs || session.superMasterCompletedTurns?.[turnId]) return null;
  const wake = session.superMasterActiveTurns?.[turnId];
  const active = session.queueActiveTurns?.[turnId];
  if (wake?.hostId !== hostId || (active && active.hostId !== hostId)
    || wake.runnerEpoch !== runnerEpoch(session)
    || [wake, active].some((item) => item?.pollExposedAt || item?.deliveredAt || item?.cancelRequestedAt)) return null;
  const payload = pending.envelope?.payload;
  if (!payload || payload.sourceMessageId !== wake.sourceMessageId || payload.runnerEpoch !== wake.runnerEpoch
    || payload.executionMode !== 'readonly' || payload.deliveryMode !== 'queue') return null;
  const msg = source || await store.getMessage(sessionId, wake.sourceMessageId);
  if (!msg) return null;
  const { findWakeReceipt } = require('./sessionQueue');
  if (await findWakeReceipt(store, sessionId, turnId, msg.messageId)) return null;

  const { isLeadTriageHandbackMessage, needsLeadTriageHandback, handbackAttempt, handbackDelivery } = require('./leadTriage');
  const {
    isFollowupWakeMessage, followupWakeTargets, ownsFollowupDelivery, isOrderStoppedOrSuperseded,
  } = require('./workOrderFollowup');
  if (isLeadTriageHandbackMessage(msg)) {
    const meta = msg.superMasterVerificationMeta || {};
    const order = meta.roomId && meta.workOrderId ? await store.getWorkOrder(meta.roomId, meta.workOrderId) : null;
    if (!order || isOrderStoppedOrSuperseded(order)) return { dead: true, rearmTargets: [] };
    const handbackRecorded = Boolean(
      order.triageParentHandbackAt && order.triageParentTurnId === turnId
      && order.triageParentSessionId === sessionId && order.triageParentHostId === hostId,
    );
    const currentAttemptMatches = handbackAttempt(order) === meta.triageAttempts
      && (order.handoffRecovery?.count || 0) === (meta.recoveryCount || 0)
      && (!meta.delivery || meta.delivery === handbackDelivery(order));
    const blockedUncharged = needsLeadTriageHandback(order) && currentAttemptMatches
      && !(Number(order.triageParentHandbackLeaseUntil || 0) > nowMs);
    if (!currentAttemptMatches || blockedUncharged || (!needsLeadTriageHandback(order) && !handbackRecorded)) {
      return { dead: true, rearmTargets: [] };
    }
    return null;
  }
  if (!isFollowupWakeMessage(msg)) return null;
  const targets = followupWakeTargets(msg.superMasterVerificationMeta);
  if (!targets.length) return null;
  let anyDead = false;
  const rearmTargets = [];
  for (const target of targets) {
    const order = target.roomId && target.workOrderId ? await store.getWorkOrder(target.roomId, target.workOrderId) : null;
    const hook = order?.followupHook;
    const ref = {
      sessionId, hostId, turnId, sourceMessageId: msg.messageId,
      followupId: target.followupId, wakeEventKey: target.wakeEventKey || '',
    };
    if (isFollowupTargetDefinitivelyDead(order, hook, ref, nowMs)) {
      anyDead = true;
    } else if (hook && ownsFollowupDelivery(hook, { sessionId, hostId, turnId, sourceMessageId: msg.messageId }, {
      roomId: target.roomId, workOrderId: target.workOrderId, followupId: target.followupId, wakeLeaseSeq: hook.wakeLeaseSeq,
    })) {
      rearmTargets.push({
        roomId: target.roomId, workOrderId: target.workOrderId, followupId: target.followupId, wakeLeaseSeq: hook.wakeLeaseSeq,
      });
    }
  }
  return anyDead ? { dead: true, rearmTargets } : null;
}

async function pendingWakeYieldPatch(store, session, { nowMs = Date.now() } = {}) {
  if (!hasActiveBackgroundWake(session) || session.deferredBackgroundWake || session.queueOutbox?.length
    || session.superMasterLease?.expiresAt > nowMs) return null;
  const ids = new Set([...Object.keys(session.queueActiveTurns || {}), ...Object.keys(session.superMasterActiveTurns || {})]);
  if (ids.size !== 1) return null;
  const [turnId] = ids;
  if (!RECLAIMABLE_WAKE_RE.test(turnId)) return null;
  const { runnerEpoch } = require('./superMaster');
  const { hostId, sessionId } = session;
  const wake = session.superMasterActiveTurns?.[turnId];
  const active = session.queueActiveTurns?.[turnId];
  if (wake?.hostId !== hostId || (active && active.hostId !== hostId)
    || wake.runnerEpoch !== runnerEpoch(session) || session.superMasterCompletedTurns?.[turnId]
    || [wake, active].some((item) => item?.pollExposedAt || item?.deliveredAt || item?.cancelRequestedAt)) return null;
  const pending = await store.getPendingTurn(hostId, turnId);
  const payload = pending?.envelope?.payload;
  if (!payload || pending.sessionId !== sessionId || payload.sourceMessageId !== wake.sourceMessageId
    || payload.runnerEpoch !== wake.runnerEpoch || payload.executionMode !== 'readonly'
    || payload.deliveryMode !== 'queue') return null;
  const source = await store.getMessage(sessionId, wake.sourceMessageId);
  if (!source || (await store.listMessages(sessionId, 50)).some((msg) => msg.turnId === turnId)) return null;
  let targets = null;
  if (payload.quietPolicy?.hidden !== false && source.hidden === true) {
    const { isLeadTriageHandbackMessage, leadTriageYieldTarget } = require('./leadTriage');
    const target = isLeadTriageHandbackMessage(source)
      ? await leadTriageYieldTarget(store, { sessionId, hostId, turnId }, source) : null;
    targets = target ? [target] : await require('./workOrderFollowup').followupYieldTargets(store,
      { sessionId, hostId, turnId }, source);
  }
  if (!targets?.length) {
    const dead = await deadBackgroundWakeReclaimPlan(store, session, pending, { source, nowMs });
    if (!dead) return null;
    targets = dead.rearmTargets;
  }
  const { [turnId]: queued, ...queueActiveTurns } = session.queueActiveTurns || {};
  const { [turnId]: registered, ...superMasterActiveTurns } = session.superMasterActiveTurns;
  const outboxId = queued?.nativeWakeOutboxId || registered?.nativeWakeOutboxId || '';
  // The host poll and this removal compete on the same session CAS. Keep a durable
  // intent until the work-order receipts and pending row have both been reconciled.
  return { queueActiveTurns, superMasterActiveTurns, deferredBackgroundWake: {
    turnId, hostId, sourceMessageId: wake.sourceMessageId, digest: pendingTurnDigest(pending), targets,
    ...(outboxId ? { outboxId } : {}),
  } };
}

async function reconcileDeferredBackgroundWake(store, session) {
  const wake = session?.deferredBackgroundWake;
  if (!wake) return;
  const { sessionId } = session;
  for (const target of wake.targets) {
    if (target.handbackAt) {
      await require('./leadTriage').rearmYieldedLeadTriage(store, { ...wake, sessionId }, target);
    } else {
      await require('./workOrderFollowup').rearmYieldedFollowup(store, { ...wake, sessionId }, target);
    }
  }
  const pending = await store.getPendingTurn(wake.hostId, wake.turnId);
  if (pending && pendingTurnDigest(pending) === wake.digest
    && !await store.ackPendingTurn(wake.hostId, wake.turnId, { expectedDigest: wake.digest, retireUnsent: true })) {
    const remaining = await store.getPendingTurn(wake.hostId, wake.turnId);
    if (remaining && pendingTurnDigest(remaining) === wake.digest) {
      throw new Error('Pending background wake still exists after retirement.');
    }
  }
  if (wake.outboxId && typeof store.deleteQueueOutbox === 'function') {
    await store.deleteQueueOutbox(sessionId, wake.outboxId).catch(() => {});
  }
  await store.mutateSession(sessionId, (current) => current.deferredBackgroundWake?.digest === wake.digest
    ? { patch: { deferredBackgroundWake: null } } : { abort: true });
}

async function reclaimDeadBackgroundWake(store, session, record, { nowMs = Date.now() } = {}) {
  if (!session || !record?.turnId || !RECLAIMABLE_WAKE_RE.test(record.turnId)) return false;
  if (session.hostId !== record.hostId || session.deferredBackgroundWake || session.superMasterLease?.expiresAt > nowMs) return false;
  const preWake = session.superMasterActiveTurns?.[record.turnId];
  const preActive = session.queueActiveTurns?.[record.turnId];
  if (!preWake || [preWake, preActive].some((item) => item?.pollExposedAt || item?.deliveredAt || item?.cancelRequestedAt)) return false;
  const expectedDigest = pendingTurnDigest(record);
  const { session: updated, result } = await store.mutateSession(record.sessionId, async (latest) => {
    if (!latest || latest.deferredBackgroundWake || latest.superMasterLease?.expiresAt > nowMs) return { abort: true };
    const pending = await store.getPendingTurn(record.hostId, record.turnId);
    if (!pending || pendingTurnDigest(pending) !== expectedDigest) return { abort: true };
    const dead = await deadBackgroundWakeReclaimPlan(store, latest, pending, { nowMs });
    if (!dead) return { abort: true };
    const { [record.turnId]: queued, ...queueActiveTurns } = latest.queueActiveTurns || {};
    const { [record.turnId]: registered, ...superMasterActiveTurns } = latest.superMasterActiveTurns || {};
    const outboxId = queued?.nativeWakeOutboxId || registered?.nativeWakeOutboxId || '';
    return {
      patch: {
        queueActiveTurns,
        superMasterActiveTurns,
        deferredBackgroundWake: {
          turnId: record.turnId, hostId: record.hostId, sourceMessageId: registered.sourceMessageId,
          digest: expectedDigest, targets: dead.rearmTargets,
          ...(outboxId ? { outboxId } : {}),
        },
      },
      result: true,
    };
  }, { preserveUpdatedAt: true });
  if (!result || !updated) return false;
  await reconcileDeferredBackgroundWake(store, updated).catch((error) => {
    console.warn('[session.queue] Deferred dead background wake cleanup will finish on next drain.', record.sessionId, record.turnId, error.message);
  });
  return true;
}

async function rollbackUnactivatedHandback(store, runner, turnId, messageId, { roomId = '', workOrderId = '' } = {}) {
  return withRoomSweepCleanup(async () => {
    const { runnerEpoch } = require('./superMaster');
    const { needsLeadTriageHandback } = require('./leadTriage');
    const expectedToken = runner?.superMasterLease?.token;
    if (!expectedToken) return false;
    const expectedEpoch = runnerEpoch(runner);
    const pending = await store.getPendingTurn(runner.hostId, turnId);
    if (pending && (pending.sessionId !== runner.sessionId || pending.envelope?.payload?.sourceMessageId !== messageId)) return false;
    const { result } = await store.mutateSession(runner.sessionId, async (latest) => {
      const lease = latest.superMasterLease;
      if (!lease || lease.token !== expectedToken || !(lease.expiresAt > Date.now())
        || latest.hostId !== runner.hostId || runnerEpoch(latest) !== expectedEpoch) return { abort: true };
      const queued = latest.queueActiveTurns?.[turnId];
      const active = latest.superMasterActiveTurns?.[turnId];
      if (!queued && !active) return { abort: true };
      if ((active && (active.hostId !== runner.hostId || active.runnerEpoch !== expectedEpoch
        || active.sourceMessageId !== messageId || active.deliveredAt || active.pollExposedAt))
        || (queued && (queued.hostId !== runner.hostId || queued.deliveredAt || queued.pollExposedAt))
        || latest.superMasterCompletedTurns?.[turnId]) return { abort: true };
      if (roomId && workOrderId) {
        const order = await store.getWorkOrder(roomId, workOrderId);
        const committed = Boolean(
          order?.triageParentHandbackAt && order.triageParentTurnId === turnId
          && order.triageParentSessionId === runner.sessionId && order.triageParentHostId === runner.hostId
          && !needsLeadTriageHandback(order),
        );
        if (committed) return { abort: true };
      }
      const { [turnId]: _q, ...queueActiveTurns } = latest.queueActiveTurns || {};
      const { [turnId]: _a, ...superMasterActiveTurns } = latest.superMasterActiveTurns || {};
      return { patch: { queueActiveTurns, superMasterActiveTurns }, result: true };
    });
    if (!result) return false;
    if (pending) {
      await store.ackPendingTurn(runner.hostId, turnId, { expectedDigest: pendingTurnDigest(pending), retireUnsent: true }).catch(() => {});
    }
    return true;
  }).catch(() => false);
}

module.exports = {
  isUrgentBackgroundWake, isUrgentFollowupTrigger, deferBackgroundWakeForHuman, hasActiveBackgroundWake,
  deadBackgroundWakeReclaimPlan, pendingWakeYieldPatch, reconcileDeferredBackgroundWake,
  reclaimDeadBackgroundWake, rollbackUnactivatedHandback,
};
