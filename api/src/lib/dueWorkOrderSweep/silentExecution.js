'use strict';

const { hasHostRestartBoundary } = require('../hostRestartRecovery');
const { hasHumanBoundary } = require('../humanBoundaryGate');
const { reportedTurnState } = require('../turnLiveness');
const { findBoundMainNode, getMainReceipt } = require('../workOrderAppendLifecycle');
const { isTerminalExecutionReceipt, matchesExecutionReceipt } = require('../workOrderDeliveryEvidence');
const {
  activeExecutionStage, currentInconclusiveState, currentSlaRecovery, isClosedForSweep, INCONCLUSIVE_STATUSES, parseTimeMs,
} = require('./classify');

const SILENT_EXECUTION_MS = 30 * 60_000;

function missingAfterRestart(host, node, now) {
  const started = parseTimeMs(node?.startedAt);
  const restarted = parseTimeMs(host?.startedAt);
  const observed = parseTimeMs(host?.lastSeenAt);
  return node?.turnId && node.execSessionId && now - started >= SILENT_EXECUTION_MS
    && restarted > started && restarted <= observed && observed <= now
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

// Only a replay owns settlement. Declining a silent alert must not veto ordinary
// restart confirmation, wait expiry or three-heartbeat orphan recovery.
async function reconcileSilentExecution(store, order, hostId, host, now, replay) {
  const node = order.nodes?.[hostId];
  if (!missingAfterRestart(host, node, now) || isClosedForSweep(order) || node.status !== 'running') return null;
  const { turnId, execSessionId: sessionId } = node;
  const { roomId, workOrderId } = order;
  const [session, pending, receipt] = await Promise.all([
    store.getSession(sessionId), store.getPendingTurn(hostId, turnId), getMainReceipt(store, sessionId, turnId),
  ]);
  if (!session || session.archivedAt || session.hostId !== hostId || session.workOrderId !== workOrderId
    || session.workOrderRoomId !== roomId) return null;

  const messages = receipt ? [] : await store.listMessages(sessionId, 100);
  const [latest, heartbeat] = await Promise.all([store.getWorkOrder(roomId, workOrderId), store.getHost(hostId)]);
  const current = findBoundMainNode(latest, hostId, sessionId, turnId);
  if (current?.status !== 'running' || current.startedAt !== node.startedAt || isClosedForSweep(latest)
    || latest.status !== 'running' || activeExecutionStage(latest) !== 'main'
    || heartbeat?.startedAt !== host.startedAt || !missingAfterRestart(heartbeat, current, now)) return null;

  const settle = async (body, options) => {
    const result = await replay({ params: { sessionId }, json: async () => body }, { authenticatedHost: { hostId }, store, ...options });
    if (result.status >= 400) throw new Error(`Could not settle work order ${workOrderId}: ${result.status}`);
    if (result.status === 204) return null;
    return store.getWorkOrder(roomId, workOrderId);
  };
  const terminal = (message) => matchesExecutionReceipt(message, latest, sessionId, turnId) && isTerminalExecutionReceipt(message);
  if (receipt && !terminal(receipt)) return null;
  const stored = receipt || messages.findLast(terminal);
  if (stored) return settle(stored, { persistedMessage: stored });

  const active = session.queueActiveTurns?.[turnId];
  if (!canRecover(latest, current) || pending || session.superMasterActiveTurns?.[turnId]
    || (active && (active.hostId !== hostId || active.cancelRequestedAt || active.parentTurnIds?.length))
    || session.queueOutbox?.some((entry) => entry.turnId === turnId)) return null;
  let last = Math.max(parseTimeMs(current.startedAt), parseTimeMs(current.lastActivityAt) || 0,
    parseTimeMs(active?.deliveredAt) || 0);
  for (const message of messages) {
    if (message.role === 'user' || (message.turnId && message.turnId !== turnId)) continue;
    const at = parseTimeMs(message.createdAt);
    if (Number.isFinite(at)) last = Math.max(last, at);
  }
  const silentDurationMs = now - last;
  if (silentDurationMs < SILENT_EXECUTION_MS) return null;
  return settle({
    turnId, role: 'system', status: 'failed', failurePhase: 'orphan', zeroSideEffect: false,
    interruption: { reason: 'worker_restart', interruptedTurnId: turnId, hadToolExecution: null, recoverable: false },
    content: '宿主机重启后执行回合长期无进展，已转入有界恢复。',
  }, {
    orphanedAt: now,
    silentStall: { silentDurationMs, hostDraining: Boolean(heartbeat.drainingSessionIds?.includes(sessionId)) },
  });
}

module.exports = { reconcileSilentExecution, silentRestartTarget };
