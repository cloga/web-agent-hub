'use strict';

const { inspectVerifierExit, reconcileVerificationRun } = require('./superMasterVerifier');
const { hasHandbackBoundary, isIncompleteForHandback, resolveLeadTriageParent, canAccessLeadTriage,
  handbackIds, handbackDelivery, handbackAttempt, isLeadTriageHandbackMessage } = require('./leadTriage');
const { loadMembers } = require('./auth');
const { shouldDeferBackgroundWake } = require('./superMaster');
const { roomSweepSignal } = require('./roomSweepDeadline');

const INTERVAL = 15 * 60000;
const PAGE_SIZE = 32;

function canSweepHandoffs(room) {
  return !room.archivedAt || (room.isSuperMaster && Boolean(room.nextSessionId));
}

function beginHandoffPage(room, nowMs) {
  if (!canSweepHandoffs(room) || room.handoffSweep?.nextAt > nowMs) return null;
  return { afterOrderId: room.handoffSweep?.afterOrderId || '', remaining: PAGE_SIZE };
}

async function finishHandoffPage(store, room, nowMs, afterOrderId) {
  await store.mutateSession(room.sessionId, (current) => {
    if (!canSweepHandoffs(current) || current.handoffSweep?.nextAt > nowMs) return { abort: true };
    return { patch: { handoffSweep: { nextAt: nowMs + INTERVAL, afterOrderId } } };
  }, { preserveUpdatedAt: true });
}

function eligible(order) {
  return order && !hasHandbackBoundary(order) && !order.humanApprovedAt
    && !order.continuationReservation && !order.supersededByWorkOrderId
    && !['running', 'queued', 'retrying'].includes(order.status)
    && !order.appends?.some(a => ['running', 'queued', 'retrying'].includes(a.status))
    && !order.verificationReworkPending && (!order.verificationAutoRestartPending
      || (order.verificationRestartOfRunId && order.verificationRunId !== order.verificationRestartOfRunId
        && ['preparing', 'verifying'].includes(order.verificationStatus)));
}

function missedExit(order, nowMs) {
  return eligible(order) && ['preparing', 'verifying'].includes(order.verificationStatus)
    && order.verificationRunId && order.verifierSessionId && order.verificationDeliveryKey
    && Date.parse(order.verificationLeaseUntil) <= nowMs
    && !order.verificationHistory?.some(h => h.verificationRunId === order.verificationRunId && h.verdict);
}

function isDeliveredHandbackDue(order, nowMs) {
  const attempt = handbackAttempt(order);
  return typeof order.triageParentHandbackLeaseUntil === 'number'
    && order.triageParentHandbackAttempt === attempt
    && order.triageParentHandbackLeaseUntil <= nowMs
    && order.triageParentDelivery === handbackDelivery(order)
    && Date.parse(order.triageParentHandbackAt) + 2 * INTERVAL <= nowMs;
}

function isUndeliveredHandbackDue(order, nowMs) {
  const attempt = handbackAttempt(order);
  if (typeof order.triageParentHandbackLeaseUntil !== 'number') return false;
  const leaseUntil = order.triageParentHandbackLeaseUntil;
  if (leaseUntil > nowMs) return false;
  const neverDelivered = Number(order.triageParentHandbackAttempt || 0) < attempt;
  if (!neverDelivered) return false;
  if (leaseUntil > 0 && leaseUntil <= nowMs) return true;
  const anchorMs = Date.parse(order.lastTriagedAt || order.updatedAt || order.createdAt || '');
  return Number.isFinite(anchorMs) && anchorMs + INTERVAL <= nowMs;
}

function dueHandback(order, nowMs) {
  return Boolean(eligible(order) && isIncompleteForHandback(order) && handbackAttempt(order) > 0
    && !order.handoffRecovery?.pendingAttempt && !order.handoffRecovery?.exhaustedAt
    && (isDeliveredHandbackDue(order, nowMs) || isUndeliveredHandbackDue(order, nowMs)));
}

async function recover({ store, order, nowMs, loadNodeAndHostMaps, wakeTriage, resumePreparation, send }) {
  const parent = await resolveLeadTriageParent(store, order);
  const member = parent && loadMembers().find(m => m.memberId === parent.memberId);
  if (!member) return;
  const authorized = async (session) => {
    const { nodeMap, hostMap } = await loadNodeAndHostMaps(store);
    return hostMap.has(session.hostId) && await canAccessLeadTriage(store, member, session, order, nodeMap);
  };
  if (missedExit(order, nowMs)) {
    const exit = await inspectVerifierExit(store, order);
    if (!exit) return;
    const { child, ended } = exit;
    if (child && (child.memberId !== member.memberId || !await authorized(child))) return;
    if (!await authorized(parent)) return;
    const preparationExpired = order.verificationStatus === 'preparing' && Date.parse(order.verificationDeadlineAt) <= nowMs;
    if (!ended && !preparationExpired && order.verificationStatus === 'preparing') {
      const preparationGuard = (current, lease = order.verificationLeaseUntil, expectedRun = order) =>
        eligible(current) && current.verificationStatus === 'preparing' && current.verificationLeaseUntil === lease
        && current.verificationRunId === expectedRun.verificationRunId
        && current.verifierSessionId === expectedRun.verifierSessionId && current.verifierHostId === order.verifierHostId
        && handbackDelivery(current) === handbackDelivery(expectedRun)
        && !current.verificationHistory?.some(h => h.verificationRunId === expectedRun.verificationRunId && h.verdict);
      await resumePreparation(store, order.roomId, order, { preparationGuard });
      return;
    }
    if (!ended && !preparationExpired) return;
    await reconcileVerificationRun({ store, workOrder: order, hosts: [], nowMs, send, endedWithoutVerdict: ended,
      guard: latest => missedExit(latest, nowMs) && handbackDelivery(latest) === handbackDelivery(order)
        && latest.verificationLeaseUntil === order.verificationLeaseUntil
        && latest.verifierSessionId === order.verifierSessionId && latest.verifierHostId === order.verifierHostId,
      wakeTriage: updated => wakeTriage(store, updated) });
    return;
  }
  if (shouldDeferBackgroundWake(parent)) return;
  const { turnId, messageId } = handbackIds(order);
  if ((order.triageParentSessionId && parent.sessionId !== order.triageParentSessionId)
    || (order.triageParentTurnId && order.triageParentTurnId !== turnId)
    || parent.queueActiveTurns?.[turnId] || parent.superMasterActiveTurns?.[turnId]) return;
  const attempt = handbackAttempt(order);
  if (isUndeliveredHandbackDue(order, nowMs)) {
    if (await store.getPendingTurn(parent.hostId, turnId) || !await authorized(parent)) return;
    const at = new Date(nowMs).toISOString();
    const claim = await store.mutateWorkOrder(order.roomId, order.workOrderId, latest => {
      if (!isUndeliveredHandbackDue(latest, nowMs) || !dueHandback(latest, nowMs)
        || handbackIds(latest).turnId !== turnId || handbackAttempt(latest) !== attempt) return { abort: true };
      const count = latest.handoffRecovery?.count ?? 0;
      if (count >= 3) return { patch: { triageParentHandbackLeaseUntil: 0,
        handoffRecovery: { count, exhaustedAt: at },
        triageReason: 'Parent handback unresolved after three recovery attempts.' } };
      return { patch: { triageParentHandbackLeaseUntil: 0,
        handoffRecovery: { count: count + 1, reservedAt: at, pendingAttempt: attempt } },
        result: true };
    });
    if (claim.result) await wakeTriage(store, claim.workOrder);
    return;
  }
  const completed = parent.superMasterCompletedTurns?.[turnId];
  const retired = parent.superMasterRetiredTurns?.find(t => t.turnId === turnId);
  const hostId = completed?.hostId || retired?.hostId;
  if (!hostId || (order.triageParentHostId && hostId !== order.triageParentHostId)
    || (completed && completed.sourceMessageId !== messageId) || await store.getPendingTurn(hostId, turnId)) return;
  const source = await store.getMessage(parent.sessionId, messageId);
  const meta = source?.superMasterVerificationMeta;
  if (!isLeadTriageHandbackMessage(source) || meta.roomId !== order.roomId || meta.workOrderId !== order.workOrderId
    || meta.delivery !== order.triageParentDelivery || meta.triageAttempts !== attempt || !await authorized(parent)) return;
  const at = new Date(nowMs).toISOString();
  const claim = await store.mutateWorkOrder(order.roomId, order.workOrderId, latest => {
    if (!dueHandback(latest, nowMs) || handbackIds(latest).turnId !== turnId
      || handbackAttempt(latest) !== attempt || latest.triageParentDelivery !== order.triageParentDelivery) return { abort: true };
    const count = latest.handoffRecovery?.count ?? 0;
    if (count >= 3) return { patch: { triageParentHandbackLeaseUntil: 0, handoffRecovery: { count, exhaustedAt: at },
      triageReason: 'Parent handback unresolved after three recovery attempts.' } };
    return { patch: { triageParentHandbackLeaseUntil: 0, handoffRecovery: { count: count + 1, reservedAt: at, pendingAttempt: attempt } },
      result: true };
  });
  if (claim.result) await wakeTriage(store, claim.workOrder);
}

function isMissedHandoffDue(order, nowMs, room) {
  if (room?.archivedAt) return Boolean(canSweepHandoffs(room) && missedExit(order, nowMs));
  return Boolean(missedExit(order, nowMs) || dueHandback(order, nowMs));
}

async function reconcileMissedHandoff({ store, room, order, nowMs, onReadError, ...deps }) {
  if (!isMissedHandoffDue(order, nowMs, room)) return;
  try {
    await recover({ store, order, nowMs, ...deps });
  } catch (error) {
    if (roomSweepSignal()?.aborted) throw error;
    console.warn('[handoff] Recovery deferred', error.name);
    if (typeof onReadError === 'function') {
      await onReadError(error);
    }
  }
}

module.exports = { beginHandoffPage, finishHandoffPage, isMissedHandoffDue, reconcileMissedHandoff };
