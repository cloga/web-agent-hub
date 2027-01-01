'use strict';

const { hasHostRestartBoundary } = require('../hostRestartRecovery');
const { hasHumanBoundary } = require('../humanBoundaryGate');
const { reportedTurnState } = require('../turnLiveness');
const { findBoundMainNode, getMainReceipt } = require('../workOrderAppendLifecycle');
const { isTerminalExecutionReceipt } = require('../workOrderDeliveryEvidence');
const { activeExecutionStage, currentInconclusiveState, currentSlaRecovery, isClosedForSweep, INCONCLUSIVE_STATUSES } = require('./classify');

const SILENT_EXECUTION_MS = 30 * 60_000;

function missingAfterRestart(host, node, now) {
  const restarted = Date.parse(host?.startedAt);
  const observed = Date.parse(host?.lastSeenAt);
  return node?.turnId && node.execSessionId && now - Date.parse(node.startedAt) >= SILENT_EXECUTION_MS
    && restarted > Date.parse(node.startedAt) && restarted <= observed && observed <= now
    && host.status !== 'offline' && host.online !== false
    && reportedTurnState(host, node.turnId, now, node.execSessionId) === 'absent';
}

function canRecover(order, node) {
  if (order?.status !== 'running' || node?.status !== 'running' || node.backgroundWait || node.completedAt
    || node.resultPreview || activeExecutionStage(order) !== 'main' || isClosedForSweep(order)
    || hasHostRestartBoundary(order) || hasHumanBoundary(order)) return false;
  const recovery = currentSlaRecovery(order);
  return (!recovery || recovery.status === 'probing')
    && currentInconclusiveState(order)?.status !== INCONCLUSIVE_STATUSES.EXHAUSTED_UNCONFIRMED;
}

function silentRestartTarget(order, hostMap, now) {
  return order.status === 'running' && Object.keys(order.nodes || {}).find((hostId) => {
    const node = order.nodes[hostId];
    return missingAfterRestart(hostMap?.get(hostId), node, now) && canRecover(order, node);
  });
}

// Once a lost pre-restart turn is old enough for this check, do not fall through
// to the shorter generic orphan timeout if fresh activity or a safety fence wins.
async function reconcileSilentExecution(store, order, hostId, host, now, replay) {
  const node = order.nodes?.[hostId];
  if (!missingAfterRestart(host, node, now)) return null;
  if (!canRecover(order, node)) return order;
  const { turnId, execSessionId: sessionId } = node;
  const { roomId, workOrderId } = order;
  const [session, pending, receipt] = await Promise.all([
    store.getSession(sessionId), store.getPendingTurn(hostId, turnId), getMainReceipt(store, sessionId, turnId),
  ]);
  const active = session?.queueActiveTurns?.[turnId];
  if (!session || session.archivedAt || session.hostId !== hostId || session.workOrderId !== workOrderId
    || session.workOrderRoomId !== roomId || pending || receipt || session.superMasterActiveTurns?.[turnId]
    || (active && (active.hostId !== hostId || active.cancelRequestedAt || active.parentTurnIds?.length))
    || session.queueOutbox?.some((entry) => entry.turnId === turnId)) return order;

  const messages = await store.listMessages(sessionId, 100);
  const [latest, heartbeat] = await Promise.all([store.getWorkOrder(roomId, workOrderId), store.getHost(hostId)]);
  const current = findBoundMainNode(latest, hostId, sessionId, turnId);
  if (!canRecover(latest, current) || current.startedAt !== node.startedAt || heartbeat?.startedAt !== host.startedAt
    || !missingAfterRestart(heartbeat, current, now)) return order;
  let last = Math.max(Date.parse(current.startedAt), Date.parse(current.lastActivityAt || '') || 0,
    Date.parse(active?.deliveredAt || '') || 0);
  for (const message of messages) {
    if (message.role === 'user' || (message.turnId && message.turnId !== turnId)) continue;
    if (message.turnId === turnId && isTerminalExecutionReceipt(message)) return order;
    last = Math.max(last, Date.parse(message.createdAt));
  }
  const silentDurationMs = now - last;
  if (!(silentDurationMs >= SILENT_EXECUTION_MS)) return order;
  const result = await replay({ params: { sessionId }, json: async () => ({
    turnId, role: 'system', status: 'failed', failurePhase: 'orphan', zeroSideEffect: false,
    interruption: { reason: 'worker_restart', interruptedTurnId: turnId, hadToolExecution: null, recoverable: false },
    content: '宿主机重启后执行回合长期无进展，已转入有界恢复。',
  }) }, {
    authenticatedHost: { hostId }, orphanedAt: now, store,
    silentStall: { silentDurationMs, hostDraining: Boolean(heartbeat.drainingSessionIds?.includes(sessionId)) },
  });
  if (result.status >= 400) throw new Error(`Could not settle silent work order ${workOrderId}: ${result.status}`);
  return store.getWorkOrder(roomId, workOrderId);
}

module.exports = { reconcileSilentExecution, silentRestartTarget };
