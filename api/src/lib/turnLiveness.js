'use strict';

const { HOST_ONLINE_TTL_MS, isHostOnline } = require('./hostCapacity');

// Backstop for hosts that still report a turn after their local watchdog stopped responding.
const STALE_TURN_ACTIVITY_MS = 90 * 60_000;
const ORPHAN_RUNNING_MIN_AGE_MS = 180_000;
const ORPHAN_RUNNING_REASON = 'orphan_running_turn_lost';
const ORPHAN_RUNNING_SAMPLES = 3;
const MAX_INVENTORY_TURNS = 64;
const MAX_DRAIN_PROTECTION_MS = 60 * 60_000;

// Both bridges flag the inventory as partial while older runtimes own named sessions.
// The heartbeat validator rejects capped/malformed lists independently (activeTurnIds = null).
function hasScopedDrain(host) {
  return !host.draining && Array.isArray(host.drainingSessionIds) && host.drainingSessionIds.length > 0
    && Array.isArray(host.activeTurnIds) && host.drainingSessionIds.every((id) => host.activeSessionIds?.includes(id));
}

function drainProtectionExpired(startedAt, now) {
  return Number.isFinite(startedAt) && now - startedAt >= MAX_DRAIN_PROTECTION_MS;
}

function restartedPastDrain({ sessionId, drainingSessions, activeSessionSet, activeTurnSet,
  sessionListedActive, hostStartedMs, turnTs, now, graceMs }) {
  if (!(hostStartedMs > turnTs && hostStartedMs <= now)) return false;
  if (!sessionListedActive) return hostStartedMs - turnTs >= graceMs;
  return Boolean(drainingSessions.has(sessionId) && activeSessionSet?.has(sessionId) && activeTurnSet
    && drainProtectionExpired(hostStartedMs, now));
}

function canObserveAbsence(host, sessionId, now) {
  if (!host || host.draining || !Array.isArray(host.activeTurnIds)) return false;
  if (!host.drainingSessionIds?.length) return host.turnInventoryComplete !== false;
  return Boolean(sessionId && hasScopedDrain(host) && (!host.drainingSessionIds.includes(sessionId)
    || drainProtectionExpired(Date.parse(host.startedAt), now)));
}

function nextTurnInventory(host, previous, now) {
  const ids = host.activeTurnIds;
  if (!Number.isFinite(Date.parse(host.startedAt)) || !Array.isArray(ids) || ids.length > MAX_INVENTORY_TURNS
    || host.draining || (!hasScopedDrain(host) && (host.turnInventoryComplete === false || (host.busy === true && !ids.length)))) return null;
  const prior = previous.startedAt === host.startedAt && Array.isArray(previous.turnInventory)
    ? previous.turnInventory : [];
  const last = prior.at(-1);
  if (last?.at >= now) return null;
  return [
    ...(last && now - last.at < HOST_ONLINE_TTL_MS ? prior.slice(1 - ORPHAN_RUNNING_SAMPLES) : []),
    { at: now, ids },
  ];
}

function isWorkOrderTurnOrphaned(host, node, now) {
  const startedAt = Date.parse(node?.startedAt);
  const latestActivity = Math.max(startedAt, Date.parse(node?.lastActivityAt || '') || 0);
  const inventory = host?.turnInventory;
  if (!Array.isArray(inventory) || inventory.length !== ORPHAN_RUNNING_SAMPLES) return false;
  const newest = inventory.at(-1).at;
  return Boolean(node?.turnId && !node.backgroundWait && !node.completedAt && !node.resultPreview
    && node.status === 'running' && isHostOnline(host, now) && canObserveAbsence(host, node.execSessionId, now)
    && newest === Date.parse(host.lastSeenAt)
    && now >= newest && newest - latestActivity >= ORPHAN_RUNNING_MIN_AGE_MS
    && inventory.every(({ at, ids }) => at > latestActivity && !ids.includes(node.turnId)));
}

function hasRecentWorkOrderTurnActivity(messages, turnId, now, limit) {
  const cutoff = now - ORPHAN_RUNNING_MIN_AGE_MS;
  return (messages.length >= limit && Date.parse(messages[0]?.createdAt) > cutoff)
    || messages.some((message) => message.turnId === turnId && message.role !== 'user' && Date.parse(message.createdAt) > cutoff);
}

function normalizeTurnActivity(input, activeTurnIds, now) {
  if (!Array.isArray(input) || !activeTurnIds) return null;
  const rows = new Map();
  for (const sample of input.slice(0, 200)) {
    const { turnId, lastActivityAt, awaitingHuman } = sample || {};
    if (!activeTurnIds.has(turnId) || !Number.isSafeInteger(lastActivityAt)
      || lastActivityAt <= 0 || lastActivityAt > now + 30_000) continue;
    rows.set(turnId, { turnId, lastActivityAt, ...(awaitingHuman === true ? { awaitingHuman } : {}) });
  }
  return [...rows.values()];
}

function isStalledTurnActivity(sample, now) {
  return Number.isSafeInteger(sample?.lastActivityAt) && sample.awaitingHuman !== true
    && now - sample.lastActivityAt >= STALE_TURN_ACTIVITY_MS;
}

function reportedTurnState(host, turnId, now, sessionId) {
  if (!turnId || !isHostOnline(host, now) || !Array.isArray(host.activeTurnIds)) return 'unknown';
  if (!host.activeTurnIds.includes(turnId)) return canObserveAbsence(host, sessionId, now) ? 'absent' : 'unknown';
  const sample = host.turnActivity?.find((row) => row.turnId === turnId);
  return isStalledTurnActivity(sample, now) ? 'stalled' : 'active';
}

function normalizeDrainingSessions(drainingSessionIds, sanitizeId) {
  const list = drainingSessionIds instanceof Set
    ? [...drainingSessionIds]
    : (Array.isArray(drainingSessionIds) ? drainingSessionIds : []);
  return new Set(list.map((id) => sanitizeId(id)).filter(Boolean));
}

function evaluateDrainRecoveryState({
  sessionId,
  idle = false,
  activeSessionSet = null,
  activeTurnSet = null,
  turnActivity = null,
  drainingSessions = new Set(),
  hostIsDraining = false,
  incompleteActivity = false,
  turnInventoryComplete = undefined,
  interactive = false,
  stalledTurns = new Set(),
} = {}) {
  const inventoryIncomplete = Boolean(incompleteActivity || (turnInventoryComplete === false && !drainingSessions.size));
  const sessionDraining = drainingSessions.has(sessionId);
  const sessionListedActive = sessionDraining || (activeSessionSet !== null && activeSessionSet.has(sessionId));
  const unknownActivity = interactive && incompleteActivity;
  const sessionIdle = !unknownActivity && !sessionDraining && (activeSessionSet !== null ? !sessionListedActive : Boolean(idle));
  const canConfirmIdle = sessionIdle && !hostIsDraining && !inventoryIncomplete;
  const canConfirmAbsence = !sessionDraining && !hostIsDraining && !inventoryIncomplete
    && (sessionIdle || (turnActivity !== null && activeTurnSet));
  const turnUnavailable = (id) => !incompleteActivity && (stalledTurns.has(id)
    || (canConfirmAbsence && !activeTurnSet?.has(id)));
  return { sessionDraining, sessionListedActive, sessionIdle, canConfirmIdle, inventoryIncomplete, turnUnavailable };
}

module.exports = {
  canObserveAbsence, restartedPastDrain,
  normalizeTurnActivity, isStalledTurnActivity, reportedTurnState, nextTurnInventory, isWorkOrderTurnOrphaned,
  hasRecentWorkOrderTurnActivity, ORPHAN_RUNNING_REASON, normalizeDrainingSessions, evaluateDrainRecoveryState,
};
