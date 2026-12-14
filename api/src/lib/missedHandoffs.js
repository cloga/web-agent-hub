'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { inspectVerifierExit, reconcileVerificationRun } = require('./superMasterVerifier');
const { hasHandbackBoundary, isIncompleteForHandback, resolveLeadTriageParent, canAccessLeadTriage,
  handbackIds, handbackDelivery, isLeadTriageHandbackMessage } = require('./leadTriage');
const { canMemberAccessSession, loadMembers } = require('./auth');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { appendTarget, findStoredAppendReceipt } = require('./workOrderAppendLifecycle');

const INTERVAL = 15 * 60000;
const PAGE_SIZE = 32;
const SILENCE = 2 * INTERVAL;
const WORK_ORDER_PAYLOAD_BUDGET = 28000;
const nonterminal = (status) => ['running', 'queued', 'retrying'].includes(status);
const stamp = (value) => Date.parse(value || '') || 0;

function executionOpen(order, nowMs) {
  return order && !hasHandbackBoundary(order) && !order.humanApprovedAt && !order.pausedAt
    && !order.supersededByWorkOrderId && !order.continuationReservation
    && !(order.continuationDispatchLease?.until > nowMs)
    && !['stopped', 'superseded'].includes(order.verificationStatus)
    && !order.verificationAutoRestartPending && !order.verificationReworkPending
    && (nonterminal(order.status) || order.appends?.some(a => nonterminal(a?.status)));
}

function executionRoutes(order) {
  const nodes = order.nodes || {};
  const appends = (order.appends || []).filter(a => nonterminal(a?.status)).map(a => {
    const { hostId, sessionId } = appendTarget(order, a);
    return { hostId, sessionId, turnId: a.turnId, status: a.status, since: a.startedAt || a.createdAt, append: a };
  });
  const legacyTurns = new Set(appends.filter(r => !r.append.execSessionId).map(r => r.turnId));
  const routes = Object.entries(nodes).filter(([, n]) => nonterminal(n?.status) && !legacyTurns.has(n.turnId))
    .map(([hostId, n]) => ({ hostId, sessionId: n.execSessionId, turnId: n.turnId, status: n.status, since: n.startedAt }));
  if (!routes.length && !appends.length && nonterminal(order.status)) {
    return (order.targetHostIds || [order.targetHostId]).map(hostId => ({ hostId, status: order.status }));
  }
  return routes.concat(appends);
}

function executionGeneration(order) {
  return createHash('sha256').update(JSON.stringify([
    order.roomId, order.workOrderId, order.createdBy?.memberId, order.batchAttempt,
    Object.keys(order.nodes || {}).sort().map(id => {
      const n = order.nodes[id];
      return [id, n?.execSessionId, n?.turnId, n?.attempt];
    }),
    order.targetHostIds, order.targetHostId,
    order.appends?.length, order.appends?.at(-1)?.appendId, order.appends?.at(-1)?.turnId,
  ])).digest('hex').slice(0, 32);
}

const routeKey = ({ hostId, sessionId, turnId, append }) => JSON.stringify([hostId, sessionId, turnId, append?.appendId]);
const paused = (session, nowMs) => session.archivedAt || session.queuePaused || session.rolloverTargetId
  || session.superMasterLease?.expiresAt > nowMs;

function saveExecutionCheck(order, check, result) {
  const patch = { executionHandoffCheck: check };
  // The store trims execution data above this budget. Telemetry must not trigger that trimming.
  if (JSON.stringify({ ...order, ...patch, updatedAt: new Date().toISOString() }).length > WORK_ORDER_PAYLOAD_BUDGET) {
    const error = new Error('Work order has no space for an execution handoff check.');
    error.name = 'HandoffBudgetExceeded';
    throw error;
  }
  return { patch, result };
}

async function observeExecution(store, order, route, roomMemberId, nowMs) {
  const { hostId, sessionId, turnId, append } = route;
  if (!hostId) return null;
  const [room, execution, host] = await Promise.all([
    store.getSession(order.roomId), sessionId ? store.getSession(sessionId) : null, store.getHost(hostId),
  ]);
  const lastSeen = stamp(host?.lastSeenAt);
  if (!room || room.memberId !== roomMemberId || paused(room, nowMs)
    || !lastSeen || nowMs - lastSeen >= HOST_ONLINE_TTL_MS) return null;
  const memberId = Object.hasOwn(order, 'createdBy') ? order.createdBy?.memberId : room.memberId;
  const member = loadMembers().find(m => m.memberId === memberId);
  if (!member) return null;
  const frozen = order.configSnapshot?.nodes?.[hostId];
  const target = { hostId, workspaceId: frozen?.workspaceId || execution?.workspaceId };
  const ids = new Set([hostId, room.hostId, ...(room.participants || []).map(id => room.participantConfigs?.[id]?.hostId || id)]);
  ids.delete(undefined);
  ids.delete('');
  const nodeMap = new Map(await Promise.all([...ids].map(async id => [id, await store.getAgentNode(id, { readOnly: true })])));
  if (nodeMap.get(hostId)?.enabled === false || !canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap)
    || !canMemberAccessSession(member, target, nodeMap.get(hostId))) return null;
  if (execution && (paused(execution, nowMs) || !canMemberAccessSession(member, execution, nodeMap.get(hostId)))) return null;
  const since = stamp(route.since || order.createdAt);
  if (!since || nowMs - since < SILENCE) return null;
  if (!execution || execution.kind === 'room' || execution.sessionId !== sessionId || execution.hostId !== hostId
    || execution.memberId !== member.memberId || execution.workOrderRoomId !== order.roomId || execution.workOrderId !== order.workOrderId
    || (frozen?.workspaceId && execution.workspaceId !== frozen.workspaceId)
    || (frozen?.workspacePath && execution.workspacePath !== frozen.workspacePath) || !turnId) {
    return { member, state: 'unconfirmed' };
  }
  const active = execution.queueActiveTurns?.[turnId];
  if (active?.cancelRequestedAt) return null;
  const pending = await store.getPendingTurn(hostId, turnId);
  if ((active && active.hostId !== hostId) || (pending && (pending.hostId !== hostId
    || pending.sessionId !== sessionId || pending.turnId !== turnId
    || pending.envelope?.sessionId !== sessionId || pending.envelope?.turnId !== turnId
    || pending.envelope?.hostId !== hostId))) return { member, state: 'unconfirmed' };

  const node = order.nodes?.[hostId];
  if (append?.execSessionId && append.targetHostId === hostId && node?.execSessionId === sessionId) {
    const receipt = await findStoredAppendReceipt(store, order, append);
    if (receipt) {
      const receivedAt = stamp(receipt.createdAt);
      const terminal = receipt.failurePhase !== 'orphan' && !receipt.timedOut
        && Number.isFinite(receipt.durationMs) && ((receipt.role === 'assistant' && ['', 'completed', 'blocked'].includes(receipt.status || ''))
          || (['assistant', 'system'].includes(receipt.role) && receipt.status === 'failed'));
      if (!terminal || receipt.sessionId !== sessionId || receipt.turnId !== turnId
        || receipt.peerMessageId || (receipt.senderHostId && receipt.senderHostId !== hostId)
        || (receipt.senderId && receipt.senderId !== hostId)
        || receivedAt < since || receivedAt > nowMs || stamp(append.createdAt) < stamp(node.startedAt)) {
        return { member, state: 'unconfirmed' };
      }
      // Running orders already go through the normal receipt handler later in the minute sweep.
      // Other statuses have no guarded replay interface that also preserves normal completion effects.
      return order.status === 'running' ? null : { member, state: 'terminal_receipt' };
    }
  }

  const idleHost = host.busy === false && host.activeTurnsCount === 0 && !(host.queuedTurnsCount > 0);
  // The host's per-turn list isn't durable. Capacity can only make an ACK ambiguous, not prove execution.
  const mayBeRunning = (turn) => turn?.hostId === hostId && !turn.cancelRequestedAt && stamp(turn.deliveredAt)
    && !idleHost && stamp(turn.idleObservedAt) < stamp(turn.deliveredAt);
  if (route.status === 'queued' && executionRoutes(order).some(r => r.sessionId === sessionId
    && r.turnId !== turnId && r.status === 'running' && mayBeRunning(execution.queueActiveTurns?.[r.turnId]))) return null;
  if (mayBeRunning(active) || nowMs - Math.max(stamp(active?.deliveredAt), stamp(active?.createdAt), stamp(pending?.createdAt)) < SILENCE) return null;
  return { member, state: active?.deliveredAt ? 'claimed' : pending ? 'awaiting_claim' : active ? 'registered' : 'unconfirmed' };
}

async function reconcileExecution({ store, order, room, nowMs, nextCheckAt }) {
  const key = executionGeneration(order);
  const diagnosticClaimed = (check) => check?.key === key && (check.recorded || check.leaseUntil > nowMs);
  const canUpdateReceipt = (check) => check?.key === key && check.recorded && check.state !== 'terminal_receipt';
  for (const route of executionRoutes(order)) {
    const since = stamp(route.since || order.createdAt);
    if (!since || nowMs - since < SILENCE) continue;
    if (diagnosticClaimed(order.executionHandoffCheck)
      && !(route.append && canUpdateReceipt(order.executionHandoffCheck))) continue;
    const observation = await observeExecution(store, order, route, room.memberId, nowMs);
    if (!observation || (diagnosticClaimed(order.executionHandoffCheck) && observation.state !== 'terminal_receipt')) continue;
    const currentRoute = (latest) => {
      if (!executionOpen(latest, nowMs) || latest.roomId !== room.sessionId || executionGeneration(latest) !== key) return null;
      return executionRoutes(latest).find(r => routeKey(r) === routeKey(route));
    };
    const refresh = (latest) => {
      const current = currentRoute(latest);
      return current ? observeExecution(store, latest, current, room.memberId, nowMs) : null;
    };
    const token = randomUUID();
    const ownsCheck = (latest) => latest?.executionHandoffCheck?.token === token && currentRoute(latest);
    const { result } = await store.mutateWorkOrder(order.roomId, order.workOrderId, async latest => {
      const evidence = await refresh(latest);
      if (!evidence || evidence.member.memberId !== observation.member.memberId) return { abort: true };
      const prior = latest.executionHandoffCheck;
      if (canUpdateReceipt(prior) && evidence.state === 'terminal_receipt') {
        return saveExecutionCheck(latest, { ...prior, state: evidence.state, checkedAt: nowMs, nextCheckAt });
      }
      if (diagnosticClaimed(prior)) return { abort: true };
      const retry = prior?.key === key;
      const check = {
        key, token, observedAt: retry ? prior.observedAt : nowMs, leaseUntil: nowMs + INTERVAL,
      };
      return saveExecutionCheck(latest, check, { check, retry });
    });
    if (!result?.check) continue;
    const source = `handoff_sweep:${key}`;
    // Only an expired publication claim needs a readback. The inbox write can commit before reporting an error.
    const published = result.retry && (await store.listAnomalies()).some(
      a => a.source === source && a.sessionId === order.roomId && a.workOrderId === order.workOrderId,
    );
    const latest = await store.getWorkOrder(order.roomId, order.workOrderId);
    if (!ownsCheck(latest)) continue;
    const evidence = await refresh(latest);
    if (!evidence || evidence.member.memberId !== observation.member.memberId) continue;
    if (!ownsCheck(await store.getWorkOrder(order.roomId, order.workOrderId)) || Date.now() >= result.check.leaseUntil) continue;
    if (!published) await store.recordAnomaly({
      category: 'work_order_failure', severity: 'warning', source,
      message: 'Work order execution needed verification. See the work order for the latest check.',
      memberId: evidence.member.memberId, hostId: route.hostId, sessionId: order.roomId, workOrderId: order.workOrderId,
      sample: { state: evidence.state, observedAt: new Date(result.check.observedAt).toISOString(), nextCheckAt },
    }, nowMs);
    await store.mutateWorkOrder(order.roomId, order.workOrderId, latest => ownsCheck(latest)
      ? saveExecutionCheck(latest, { key, recorded: true, state: evidence.state, checkedAt: nowMs, nextCheckAt })
      : { abort: true });
    return;
  }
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

function dueHandback(order, nowMs) {
  return eligible(order) && isIncompleteForHandback(order) && order.triageAttempts && !order.handoffRecovery?.pendingAttempt
    && order.triageParentHandbackAttempt === order.triageAttempts && order.triageParentHandbackLeaseUntil === 0
    && order.triageParentDelivery === handbackDelivery(order)
    && !order.handoffRecovery?.exhaustedAt && Date.parse(order.triageParentHandbackAt) + 2 * INTERVAL <= nowMs;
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
    if (!ended && order.verificationStatus === 'preparing') {
      const preparationGuard = (current, lease = order.verificationLeaseUntil) =>
        eligible(current) && current.verificationStatus === 'preparing' && current.verificationLeaseUntil === lease
        && current.verifierSessionId === order.verifierSessionId && current.verifierHostId === order.verifierHostId
        && handbackDelivery(current) === handbackDelivery(order)
        && !current.verificationHistory?.some(h => h.verificationRunId === order.verificationRunId && h.verdict);
      await resumePreparation(store, order.roomId, order, { preparationGuard });
      return;
    }
    if (!ended) return;
    await reconcileVerificationRun({ store, workOrder: order, hosts: [], nowMs, send, endedWithoutVerdict: true,
      guard: latest => missedExit(latest, nowMs) && handbackDelivery(latest) === handbackDelivery(order)
        && latest.verifierSessionId === child.sessionId && latest.verifierHostId === child.hostId,
      wakeTriage: updated => wakeTriage(store, updated) });
    return;
  }
  const { turnId, messageId } = handbackIds(order);
  if ((order.triageParentSessionId && parent.sessionId !== order.triageParentSessionId)
    || (order.triageParentTurnId && order.triageParentTurnId !== turnId)
    || parent.queueActiveTurns?.[turnId] || parent.superMasterActiveTurns?.[turnId]) return;
  const completed = parent.superMasterCompletedTurns?.[turnId];
  const retired = parent.superMasterRetiredTurns?.find(t => t.turnId === turnId);
  const hostId = completed?.hostId || retired?.hostId;
  if (!hostId || (order.triageParentHostId && hostId !== order.triageParentHostId)
    || (completed && completed.sourceMessageId !== messageId) || await store.getPendingTurn(hostId, turnId)) return;
  const source = await store.getMessage(parent.sessionId, messageId);
  const meta = source?.superMasterVerificationMeta;
  if (!isLeadTriageHandbackMessage(source) || meta.roomId !== order.roomId || meta.workOrderId !== order.workOrderId
    || meta.delivery !== order.triageParentDelivery || meta.triageAttempts !== order.triageAttempts || !await authorized(parent)) return;
  const at = new Date(nowMs).toISOString();
  const claim = await store.mutateWorkOrder(order.roomId, order.workOrderId, latest => {
    if (!dueHandback(latest, nowMs) || handbackIds(latest).turnId !== turnId
      || latest.triageAttempts !== order.triageAttempts || latest.triageParentDelivery !== order.triageParentDelivery) return { abort: true };
    const count = latest.handoffRecovery?.count ?? 0;
    if (count >= 3) return { patch: { handoffRecovery: { count, exhaustedAt: at },
      triageReason: 'Parent handback unresolved after three recovery attempts.' } };
    return { patch: { handoffRecovery: { count: count + 1, reservedAt: at, pendingAttempt: latest.triageAttempts } },
      result: true };
  });
  if (claim.result) await wakeTriage(store, claim.workOrder);
}

// Page the existing minute sweep's snapshot. Never start another historical store scan.
async function reconcileMissedHandoffs({ store, room, orders, nowMs, ...deps }) {
  if (room.archivedAt || room.handoffSweep?.nextAt > nowMs) return;
  if (!orders.length) return;
  const { result } = await store.mutateSession(room.sessionId, current => {
    if (current.archivedAt || current.handoffSweep?.nextAt > nowMs) return { abort: true };
    const start = (current.handoffSweep?.offset || 0) % orders.length;
    const end = Math.min(start + PAGE_SIZE, orders.length);
    return { patch: { handoffSweep: { nextAt: nowMs + INTERVAL, offset: end % orders.length } },
      result: { start, end } };
  }, { preserveUpdatedAt: true });
  if (!result) return;
  const nextCheckAt = new Date(nowMs + Math.ceil(orders.length / PAGE_SIZE) * INTERVAL).toISOString();
  for (const order of orders.slice(result.start, result.end)) {
    try {
      if (order?.roomId === room.sessionId && executionOpen(order, nowMs)) {
        await reconcileExecution({ store, order, room, nowMs, nextCheckAt });
      } else if (missedExit(order, nowMs) || dueHandback(order, nowMs)) {
        await recover({ store, order, nowMs, ...deps });
      }
    } catch (error) {
      console.warn('[handoff] Recovery deferred', error.name);
    }
  }
}

module.exports = { reconcileMissedHandoffs };
