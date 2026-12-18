'use strict';

const { pendingTurnDigest } = require('./storeShared');
const DEFAULT_HUMAN_COOLDOWN_MS = 45000;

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

async function pendingWakeYieldPatch(store, session) {
  if (!hasActiveBackgroundWake(session) || session.deferredBackgroundWake || session.queueOutbox?.length
    || session.superMasterLease?.expiresAt > Date.now()) return null;
  const ids = new Set([...Object.keys(session.queueActiveTurns || {}), ...Object.keys(session.superMasterActiveTurns || {})]);
  if (ids.size !== 1) return null;
  const [turnId] = ids;
  if (!/^t_(?:followup_(?:batch_)?[a-f0-9]{24}|triage_handback_[a-f0-9]{24})$/.test(turnId)) return null;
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
    || payload.deliveryMode !== 'queue' || payload.quietPolicy?.hidden === false) return null;
  const source = await store.getMessage(sessionId, wake.sourceMessageId);
  if (source?.hidden !== true || (await store.listMessages(sessionId, 50)).some((msg) => msg.turnId === turnId)) return null;
  const { isLeadTriageHandbackMessage, leadTriageYieldTarget } = require('./leadTriage');
  const target = isLeadTriageHandbackMessage(source)
    ? await leadTriageYieldTarget(store, { sessionId, hostId, turnId }, source) : null;
  const targets = target ? [target] : await require('./workOrderFollowup').followupYieldTargets(store,
    { sessionId, hostId, turnId }, source);
  if (!targets?.length) return null;
  const { [turnId]: queued, ...queueActiveTurns } = session.queueActiveTurns || {};
  const { [turnId]: registered, ...superMasterActiveTurns } = session.superMasterActiveTurns;
  // The host poll and this removal compete on the same session CAS. Keep a durable
  // intent until the work-order receipts and pending row have both been reconciled.
  return { queueActiveTurns, superMasterActiveTurns, deferredBackgroundWake: {
    turnId, hostId, sourceMessageId: wake.sourceMessageId, digest: pendingTurnDigest(pending), targets,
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
  await store.mutateSession(sessionId, (current) => current.deferredBackgroundWake?.digest === wake.digest
    ? { patch: { deferredBackgroundWake: null } } : { abort: true });
}

module.exports = {
  isUrgentBackgroundWake, isUrgentFollowupTrigger, deferBackgroundWakeForHuman, hasActiveBackgroundWake,
  pendingWakeYieldPatch, reconcileDeferredBackgroundWake,
};
