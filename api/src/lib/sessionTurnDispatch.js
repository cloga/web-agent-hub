'use strict';

const { bindWorkOrderTurn, getMainReceipt } = require('./workOrderAppendLifecycle');
const { hostGroup, sanitizeId } = require('./protocol');
const { isBackgroundWake } = require('./superMaster');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { pendingTurnDigest } = require('./store');
const { sendToGroup, sendToUser } = require('./webPubSub');
const { prepareHostEnvelope } = require('./authRouting');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { prepareMemoryTurn } = require('./hubMemoryTurns');

const PENDING_TURN_TTL_MS = 15 * 60 * 1000;
const REALTIME_TURN_START_MAX_BYTES = 1500;

function isBackgroundTurn({ turnId, payload }) {
  return payload?.foregroundInteractive !== true && Boolean(
    payload?.workOrderId || payload?.sessionRole === VERIFIER_ROLE || payload?.sessionRole === 'super_master_lead_triage'
      || isBackgroundWake(turnId) || payload?.watchBatchReport || payload?.scopedFollowupRunner
      || payload?.quietPolicy?.hidden === true,
  );
}

function sendPendingTurnWakeup(hostId, { sessionId, turnId }, authorizeTransport) {
  const wakeup = { type: 'turn.pending', hostId, sessionId, turnId };
  return sendToUser({ userId: `host:${hostId}`, message: wakeup, authorizeTransport });
}

async function dispatchTurnStartReliably(store, targetHostId, envelope, {
  ttlMs = PENDING_TURN_TTL_MS, registerActive = true, requireDurability = false, authorizeDispatch, beforeSend,
  authorizeTransport, requireNewRegistration = false,
  dispatchLeaseUntil = 0, dispatchLeaseSeq = 0, dispatchLeaseToken = '', reportAcknowledged = false,
} = {}) {
  const safeHostId = sanitizeId(targetHostId);
  envelope = await prepareHostEnvelope(store, safeHostId, envelope);
  const turnId = envelope && envelope.turnId ? String(envelope.turnId) : '';
  if (envelope.payload?.workOrderId && envelope.payload?.workOrderRoomId && !envelope.payload?.workOrderAppendId) {
    const authorizeRoute = authorizeDispatch;
    authorizeDispatch = async () => {
      const session = await store.getSession(envelope.sessionId);
      const bound = await bindWorkOrderTurn(store, session, safeHostId, envelope);
      if (!bound?.node) {
        await clearWorkOrderTurnDispatch(store, { hostId: safeHostId, execSessionId: envelope.sessionId, turnId });
        return false;
      }
      return !bound.node.backgroundWait && !await getMainReceipt(store, envelope.sessionId, turnId)
        && (!authorizeRoute || await authorizeRoute() !== false);
    };
  }
  if (requireDurability && (!safeHostId || !turnId || typeof store?.enqueuePendingTurn !== 'function')) {
    throw new Error('Verification dispatch requires a valid durable pending-turn queue.');
  }
  const fenced = Number(dispatchLeaseUntil) > 0 || Number(dispatchLeaseSeq) > 0;
  let enqueuedPending = null;
  if (store && typeof store.enqueuePendingTurn === 'function' && safeHostId && turnId) {
    if (authorizeDispatch && await authorizeDispatch() === false) return { sent: false, reason: 'already_delivered' };
    if (registerActive) {
      const savedBinding = envelope.payload?.queueBinding;
      const { result: registered } = await store.mutateSession(envelope.sessionId, async (latest) => {
        if (requireNewRegistration && latest.queueActiveTurns?.[turnId]) return { abort: true };
        if (fenced && (latest.archivedAt || latest.superMasterCompletedTurns?.[turnId]
          || (Number(dispatchLeaseUntil) > 0 && Date.now() >= Number(dispatchLeaseUntil))
          || (authorizeDispatch && await authorizeDispatch() === false))) return { abort: true };
        envelope = { ...envelope, payload: {
          ...envelope.payload, queueManaged: true,
          queueBinding: savedBinding || require('./sessionQueue').queueRoutingBinding(latest, envelope),
        } };
        const serverVerifierRunId = latest.sessionRole === VERIFIER_ROLE && latest.verificationRunId
          && turnId === sanitizeId(`t_${latest.verificationRunId}`) && envelope.payload.executionMode === 'readonly'
          && envelope.payload.isSuperMaster === true && envelope.payload.autoApprove === false
          && envelope.payload.localEditPolicy === 'orchestrate_only' ? latest.verificationRunId : '';
        return { patch: { queueActiveTurns: {
          ...(latest.queueActiveTurns || {}),
          [turnId]: {
            ...latest.queueActiveTurns?.[turnId],
            hostId: safeHostId,
            createdAt: latest.queueActiveTurns?.[turnId]?.createdAt || new Date().toISOString(),
            ...(fenced && envelope.payload.workOrderAppendId ? { workOrderAppendLeaseSeq: dispatchLeaseSeq } : {}),
            ...(serverVerifierRunId ? { serverVerifierRunId } : {}),
          },
        } }, result: true };
      });
      if ((fenced || requireNewRegistration) && !registered) return { sent: false, reason: 'already_delivered' };
    }
    if (authorizeDispatch && await authorizeDispatch() === false) return { sent: false, reason: 'already_delivered' };
    envelope = await prepareMemoryTurn(store, safeHostId, envelope);
    enqueuedPending = await store.enqueuePendingTurn(safeHostId, turnId, envelope, {
      ttlMs, dispatchLeaseUntil, dispatchLeaseSeq, dispatchLeaseToken, reportAcknowledged,
    });
    if (fenced) {
      if (reportAcknowledged && enqueuedPending?.acknowledged) return { sent: false, reason: 'already_acknowledged' };
      if (!enqueuedPending) return { sent: false, reason: reportAcknowledged ? 'dispatch_not_reserved' : 'already_delivered' };
      envelope = enqueuedPending.envelope;
    }
  }
  const cleanupUnactivatedBackgroundPending = async () => {
    if (!enqueuedPending || fenced || registerActive || !isBackgroundWake(turnId)) return;
    const latest = await store.getSession(envelope.sessionId).catch(() => null);
    if (latest?.superMasterActiveTurns?.[turnId]) return;
    await store.ackPendingTurn(safeHostId, turnId, { expectedDigest: pendingTurnDigest(enqueuedPending) }).catch(() => {});
  };
  if (authorizeDispatch && await authorizeDispatch() === false) {
    await cleanupUnactivatedBackgroundPending();
    return { sent: false, reason: 'already_delivered' };
  }
  if (beforeSend && await beforeSend() === false) {
    await cleanupUnactivatedBackgroundPending();
    return { sent: false, reason: 'already_delivered' };
  }
  if (enqueuedPending && isBackgroundTurn(envelope)) {
    roomSweepSignal()?.throwIfAborted();
    if (authorizeTransport && !await authorizeTransport()) return { sent: false, reason: 'already_delivered' };
    return { sent: true, transport: 'http_pending_queue' };
  }
  // Steer must still reach a draining predecessor that owns the live turn but cannot poll.
  if (enqueuedPending && envelope.payload?.deliveryMode !== 'steer'
    && Buffer.byteLength(JSON.stringify(envelope)) > REALTIME_TURN_START_MAX_BYTES
    && typeof store.getHost === 'function') {
    const host = await store.getHost(safeHostId).catch((error) => {
      roomSweepSignal()?.throwIfAborted();
      console.warn('[turn.dispatch] Host capability lookup failed; preserving full realtime dispatch.', error?.name);
      return null;
    });
    if (host?.capabilities?.pendingTurnWakeup === true) {
      const delivery = sendPendingTurnWakeup(safeHostId, enqueuedPending, authorizeTransport);
      return authorizeTransport ? delivery : delivery.catch(() => ({ sent: false, reason: 'dispatch_exception' }));
    }
  }
  const delivery = envelope.payload?.queuePressure
    ? sendToUser({ userId: `host:${safeHostId}`, message: envelope, authorizeTransport })
    : (envelope.payload?.restartReplayEligible || envelope.payload?.foregroundInteractive)
      ? sendToUser({ userId: `host:${safeHostId}`, message: envelope, authorizeTransport })
      : sendToGroup({ group: hostGroup(safeHostId), message: envelope, authorizeTransport });
  if (authorizeTransport) return delivery;
  return delivery.catch(() => ({ sent: false, reason: 'dispatch_exception' }));
}

async function clearWorkOrderTurnDispatch(store, target) {
  await store.ackPendingTurn(target.hostId, target.turnId);
  await store.mutateSession(target.execSessionId, (session) => {
    const outbox = (session.queueOutbox || []).filter((entry) => entry.hostId !== target.hostId || entry.turnId !== target.turnId);
    const active = { ...session.queueActiveTurns };
    const activeForHost = active[target.turnId]?.hostId === target.hostId;
    if (!activeForHost && outbox.length === (session.queueOutbox || []).length) return { abort: true };
    if (activeForHost) delete active[target.turnId];
    return { patch: { queueActiveTurns: active, queueOutbox: outbox } };
  });
}

module.exports = {
  dispatchTurnStartReliably,
  clearWorkOrderTurnDispatch,
};
