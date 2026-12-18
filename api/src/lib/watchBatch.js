'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { buildEnvelope, EVENT_TYPES, sanitizeId, sessionGroup } = require('./protocol');
const { canMemberAccessSession, findMemberById, toPublicMember } = require('./auth');
const { isInteractiveSuperMasterSession, shouldDeferBackgroundWake, superMasterRunnerPayload } = require('./superMaster');
const { withSuperMasterLease } = require('./superMasterSessions');
const { normalizeRepo } = require('./githubAuth');
const { canAccessWorkOrderTargets, sameOrder } = require('./workOrderContinuation');
const { boundWorkOrderPr } = require('./workOrderDeliveryEvidence');
const { isInternalWorkOrder } = require('./workOrderInbox');
const { hasTrustedPrMergedEvidence, shouldDeferToLeadTriage, retireStaleWakeTurns, recordFollowupWakeDelivery } = require('./workOrderFollowup');
const { queueRoutingBinding } = require('./sessionQueue');
const { roomSweepSignal } = require('./roomSweepDeadline');
const {
  activeCoordinatorProject, isProjectCoordinator, isReadableProjectPhase, projectLedgerContainsOrder, PROJECT_COORDINATOR_SCOPE_DENIED,
  normalizeRepo: normalizeProjectRepo, projectBackgroundWakeFields,
} = require('./projects');

const WATCH_BATCH_WAKE = 'watch_batch_wake';
const TARGETS = new Set(['verified', 'pr_merged', 'terminal']);
const TERMINAL = new Set(['completed', 'failed', 'blocked', 'stopped']);
const MAX_ACTIVE = 3;
const MAX_ITEMS = 50;
const ITEMS_PER_PASS = 6;
const COOLDOWN = 30 * 60_000;
const HANDBACK_GRACE = 120_000;
const keyFor = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const nowIso = (nowMs) => new Date(nowMs).toISOString();
const watchReceiptId = (turnId) => `m_receipt_${turnId}`;
const watchBatchParticipantId = (turnId) => `sm_watch_${keyFor(turnId)}`;
const orderRepo = (order) => order.configSnapshot?.projectRepo?.repo || order.projectRepo?.repo || order.projectRepo;
const repoOf = (order) => normalizeRepo(orderRepo(order)).slice(0, 200);
const wakeItems = (batch) => batch.wake.isFullCompletion ? batch.items
  : batch.items.filter((item) => batch.wake.keys.includes(item.blockerKey));

class WatchBatchError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function updateBatchSet(store, sessionId, change) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { batches, etag } = await store.getWatchBatchSet(sessionId);
    const next = await change(batches);
    if (!next) return null;
    if (await store.saveWatchBatchSet(sessionId, next.batches, etag)) return next.result;
  }
  throw new WatchBatchError(409, 'WATCH_BATCH_CONFLICT', 'WatchBatch changed concurrently; retry.');
}

function reviseBatch(store, expected, patch) {
  return updateBatchSet(store, expected.ownerSuperMasterSessionId, (batches) => {
    const current = batches.find((batch) => batch.batchId === expected.batchId);
    if (!current || current.revision !== expected.revision) return null;
    const updated = { ...current, ...patch, revision: current.revision + 1 };
    return { batches: batches.map((batch) => batch === current ? updated : batch), result: updated };
  });
}

async function canWatchOrder(store, session, member, order, nodeMap) {
  if (!session || !member || !nodeMap || !order || isInternalWorkOrder(order)) return false;
  const project = await activeCoordinatorProject(store, session);
  if (!project && !isInteractiveSuperMasterSession(session)) return false;
  if (project && member.memberId !== project.ownerMemberId) return false;
  const room = await store.getSession(order.roomId);
  const inLedger = project
    ? isReadableProjectPhase(project, room) && projectLedgerContainsOrder(project, room, order)
      && Boolean(normalizeProjectRepo(orderRepo(order)))
    : room && (room.kind === 'room' || room.isSuperMaster);
  return Boolean(inLedger && !room.hidden
    && nodeMap.get(session.hostId)?.enabled !== false
    && (order.createdBy?.memberId || room.memberId) === member.memberId
    && canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)
    && canMemberAccessSession(member, room, nodeMap.get(room.hostId), nodeMap)
    && await canAccessWorkOrderTargets(store, member, order, nodeMap));
}

async function canReadProjectWatchBatch(store, session, member, batch, nodeMap) {
  if (batch.ownerSuperMasterSessionId !== session.sessionId || batch.ownerMemberId !== member.memberId) return false;
  const authorize = (order) => canWatchOrder(store, session, member, order, nodeMap);
  for (const item of batch.items) {
    if (!await resolveWatchItem(store, item, authorize)) return false;
    if (item.currentWorkOrderId !== item.originalWorkOrderId || (item.currentRoomId && item.currentRoomId !== item.roomId)) {
      const current = await store.getWorkOrder(item.currentRoomId || item.roomId, item.currentWorkOrderId);
      if (!await authorize(current)) return false;
    }
  }
  return true;
}

async function resolveWatchItem(store, item, authorize) {
  const seen = new Set();
  let ref = { roomId: item.roomId, workOrderId: item.originalWorkOrderId };
  let previous;
  for (let hop = 0; hop < 12; hop++) {
    roomSweepSignal()?.throwIfAborted();
    const key = `${ref.roomId}/${ref.workOrderId}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const order = await store.getWorkOrder(ref.roomId, ref.workOrderId);
    if (!sameOrder(ref, order) || !await authorize(order) || (item.repo && repoOf(order) !== item.repo)
      || (previous && !sameOrder(order.continuationOf, previous))) return null;
    const next = order.supersededBy || order.continuationReservation?.replacement;
    if (!next?.roomId || !next.workOrderId) return next ? null : order;
    previous = ref;
    ref = next;
  }
  return null;
}

function classifyWatchItem(order, item, target, nowMs = Date.now()) {
  const binding = boundWorkOrderPr(order);
  const repo = item.repo || binding?.repo || repoOf(order);
  const prNumber = item.pinnedPrNumber || binding?.prNumber || item.prNumber || 0;
  const result = { currentRoomId: order.roomId, currentWorkOrderId: order.workOrderId, prNumber, repo };
  const status = order.verificationStatus;
  const realL3 = !order.humanResolvedAt && (status === 'escalated' || status === 'needs_human_decision'
    || order.escalationTier === 'needs_human_decision' || order.pendingHumanApproval === true || order.pendingApproval === true);
  if (realL3) {
    return { ...result, itemState: 'blocked', blockerKey: keyFor(order.roomId, order.workOrderId, 'human',
      order.verificationRunId || '', order.batchAttempt || 1) };
  }
  if (shouldDeferToLeadTriage(order, nowMs)) return { ...result, itemState: 'pending', blockerKey: '' };
  const incomplete = status === 'lead_triage_incomplete' || order.status === 'lead_triage_incomplete';
  if (incomplete && nowMs < (Date.parse(order.lastTriagedAt || order.updatedAt || order.createdAt) || 0) + HANDBACK_GRACE) {
    return { ...result, itemState: 'pending', blockerKey: '' };
  }
  const precondition = { kind: 'pr_merged', repo, prNumber };
  const merge = order.mergeState;
  const release = order.releaseStatus?.merged;
  const receipt = merge?.status === 'merged' && merge.reviewerVerified === true
    && release?.status === 'confirmed' && release.sha === merge.mergeCommitSha
    && Number(release.prNumber) === prNumber && merge.headSha === merge.reviewedHeadSha
    && (!binding?.headSha || binding.headSha === merge.headSha)
    ? { ...merge, merged: true, state: 'merged' } : null;
  const terminal = TERMINAL.has(order.status)
    && !(order.appends || []).some((append) => ['queued', 'running', 'retrying'].includes(append.status));
  const failed = incomplete || (terminal && ['failed', 'blocked', 'stopped'].includes(order.status));
  const satisfied = target === 'verified' ? status === 'verified'
    : target === 'terminal' ? terminal
      : prNumber > 0 && Boolean(repo) && [receipt, order.prMergedEvidence].some((evidence) =>
        hasTrustedPrMergedEvidence(evidence, precondition)
        && (!binding?.headSha || evidence.headSha === binding.headSha));
  if (failed && !order.humanResolvedAt) {
    return { ...result, itemState: 'accounted', blockerKey: keyFor(order.roomId, order.workOrderId,
      incomplete ? 'triage_incomplete' : order.status, order.verificationRunId || '', order.batchAttempt || 1) };
  }
  return { ...result, itemState: satisfied ? 'satisfied' : failed ? 'accounted' : 'pending', blockerKey: '' };
}

async function createWatchBatch(store, session, member, body, nodeMap) {
  const { targetState, items, quietMode = true } = body;
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 120 || !TARGETS.has(targetState) || typeof quietMode !== 'boolean'
    || !Array.isArray(items) || !items.length || items.length > MAX_ITEMS) {
    throw new WatchBatchError(400, 'INVALID_WATCH_BATCH', 'Provide a title, target state and 1–50 work orders.');
  }
  const seen = new Set();
  const records = [];
  const project = isProjectCoordinator(session);
  const scopeCode = project ? PROJECT_COORDINATOR_SCOPE_DENIED.code : 'WATCH_BATCH_SCOPE_DENIED';
  const authorize = (order) => canWatchOrder(store, session, member, order, nodeMap);
  for (const item of items) {
    const roomId = item?.roomId;
    const workOrderId = item?.workOrderId;
    if (!roomId || !workOrderId || roomId !== sanitizeId(roomId) || workOrderId !== sanitizeId(workOrderId)
      || roomId.length > 100 || workOrderId.length > 100 || seen.has(`${roomId}/${workOrderId}`)
      || (item.prNumber != null && (!Number.isSafeInteger(item.prNumber) || item.prNumber < 1))) {
      throw new WatchBatchError(400, 'INVALID_WATCH_BATCH_ITEM', 'Invalid or duplicate work-order reference.');
    }
    seen.add(`${roomId}/${workOrderId}`);
    const order = await store.getWorkOrder(roomId, workOrderId);
    if (!await authorize(order) || (project && (order.supersededBy || order.continuationReservation?.replacement)
      && !await resolveWatchItem(store, { roomId, originalWorkOrderId: workOrderId, repo: repoOf(order) }, authorize))) {
      throw new WatchBatchError(403, scopeCode, 'Work order is outside the authorized scope.');
    }
    if (project && Object.hasOwn(item, 'repo')) {
      const requestedRepo = normalizeProjectRepo(item.repo);
      if (!requestedRepo || requestedRepo !== normalizeProjectRepo(orderRepo(order))) {
        throw new WatchBatchError(403, scopeCode, 'Repository is outside the work order scope.');
      }
    }
    const repo = repoOf(order);
    const binding = boundWorkOrderPr(order);
    if (targetState === 'pr_merged' && (!repo || (item.prNumber && binding && binding.prNumber !== item.prNumber)
      || (item.repo && normalizeRepo(item.repo) !== repo))) {
      throw new WatchBatchError(400, 'WATCH_BATCH_PR_MISMATCH', 'The PR must belong to the work order’s bound repository.');
    }
    records.push({ roomId, originalWorkOrderId: workOrderId, currentWorkOrderId: workOrderId,
      ...(item.prNumber ? { pinnedPrNumber: item.prNumber } : {}), prNumber: item.prNumber || binding?.prNumber || 0,
      repo, itemState: 'pending' });
  }
  const at = nowIso(Date.now());
  const batch = { batchId: `wb_${randomUUID()}`, ownerMemberId: member.memberId,
    ownerSuperMasterSessionId: session.sessionId, title, targetState, quietMode, items: records,
    remaining: records.length, revision: 0, status: 'active', wakeStatus: 'idle', wakeAttempts: 0,
    notifiedL3Keys: [], createdAt: at, updatedAt: at, completedAt: '' };
  return updateBatchSet(store, session.sessionId, (batches) => {
    const active = batches.filter((entry) => entry.status === 'active');
    if (active.length >= MAX_ACTIVE) throw new WatchBatchError(409, 'WATCH_BATCH_LIMIT', 'At most three batches may be active per Super Master.');
    return { batches: [batch, ...active, ...batches.filter((entry) => entry.status !== 'active').slice(0, 4)], result: batch };
  });
}

async function closeWatchBatch(store, sessionId, memberId, batchId, action, authorize) {
  return updateBatchSet(store, sessionId, async (batches) => {
    const current = batches.find((batch) => batch.batchId === batchId && batch.ownerMemberId === memberId);
    if (!current) return null;
    if (authorize && !await authorize(current)) {
      throw new WatchBatchError(403, PROJECT_COORDINATOR_SCOPE_DENIED.code, 'WatchBatch is outside the authorized scope.');
    }
    if (current.status !== 'active' && current.status !== 'blocked') return { batches, result: current };
    const at = nowIso(Date.now());
    const updated = { ...current, status: action === 'cancel' ? 'cancelled' : 'completed',
      wakeStatus: 'disposed', wake: null, revision: current.revision + 1, updatedAt: at, completedAt: at };
    return { batches: batches.map((batch) => batch === current ? updated : batch), result: updated };
  });
}

function isWatchBatchWake(source) {
  return source?.role === 'system' && source.superMasterVerificationMeta?.kind === WATCH_BATCH_WAKE;
}

async function isCurrentWatchBatchWake(store, source, sessionId, turnId, { authorize, requireEnqueued = true } = {}) {
  if (!isWatchBatchWake(source)) return false;
  const meta = source.superMasterVerificationMeta;
  if (meta.turnId !== turnId || sessionId !== meta.runnerSessionId || meta.ownerSessionId !== sessionId) return false;
  const { batches } = await store.getWatchBatchSet(meta.ownerSessionId);
  const batch = batches.find((entry) => entry.batchId === meta.batchId && entry.status === 'active'
    && (!requireEnqueued || entry.wakeStatus === 'enqueued')
    && entry.wake?.turnId === turnId && entry.wake?.runnerSessionId === sessionId);
  if (!batch) return false;
  if (!authorize) return true;
  const allowed = await Promise.all(wakeItems(batch).map(async (item) => {
    const order = await resolveWatchItem(store, item, authorize);
    if (!order || order.roomId !== (item.currentRoomId || item.roomId) || order.workOrderId !== item.currentWorkOrderId) return false;
    const observed = classifyWatchItem(order, item, batch.targetState);
    return batch.wake.isFullCompletion ? ['satisfied', 'accounted'].includes(observed.itemState)
      : batch.wake.keys.includes(observed.blockerKey);
  }));
  return allowed.length > 0 && allowed.every(Boolean);
}

async function settleWatchBatchWake(store, source, sessionId, turnId, receipt, nowMs = Date.now()) {
  if (!isWatchBatchWake(source)) return null;
  const meta = source.superMasterVerificationMeta;
  if (meta.turnId !== turnId || sessionId !== meta.runnerSessionId || meta.ownerSessionId !== sessionId) return null;
  const { batches } = await store.getWatchBatchSet(meta.ownerSessionId);
  const batch = batches.find((entry) => entry.batchId === meta.batchId && entry.status === 'active'
    && entry.wake?.turnId === turnId && entry.wake?.runnerSessionId === sessionId);
  if (!batch) return null;
  if (receipt.hidden || receipt.role !== 'assistant' || !receipt.content?.trim()
    || ['failed', 'timed_out', 'cancelled', 'stopped', 'interrupted'].includes(receipt.status)) return null;
  const { isFullCompletion, keys } = batch.wake;
  return reviseBatch(store, batch, {
    wake: null, wakeAttempts: 0, wakeStatus: isFullCompletion ? 'disposed' : 'idle',
    status: isFullCompletion ? 'completed' : 'active',
    ...(isFullCompletion ? { completedAt: nowIso(nowMs) } : {}),
    notifiedL3Keys: [...new Set([...batch.notifiedL3Keys, ...keys])].slice(-2 * MAX_ITEMS),
    updatedAt: nowIso(nowMs),
  });
}

async function reconcileWatchBatch(store, batch, { nowMs, nodeMap, dispatch }) {
  const member = findMemberById(batch.ownerMemberId);
  const session = await store.getSession(batch.ownerSuperMasterSessionId);
  if (!member || !session || session.memberId !== member.memberId
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)) {
    return reviseBatch(store, batch, { status: 'blocked', wakeStatus: 'scope_denied', updatedAt: nowIso(nowMs) });
  }
  const project = await activeCoordinatorProject(store, session);
  if (!project && !isInteractiveSuperMasterSession(session)) {
    return reviseBatch(store, batch, { status: 'blocked', wakeStatus: 'owner_session_inactive', updatedAt: nowIso(nowMs) });
  }
  const authorize = (order) => canWatchOrder(store, session, member, order, nodeMap);
  const at = nowIso(nowMs);
  let wake = batch.wake;
  if (wake) {
    const source = await store.getMessage(wake.runnerSessionId, wake.messageId);
    if (source) {
      const receipt = await store.getMessage(wake.runnerSessionId, watchReceiptId(wake.turnId));
      if (receipt && (!project || await isCurrentWatchBatchWake(store, source, wake.runnerSessionId, wake.turnId, { authorize }))
        && await settleWatchBatchWake(store, source, wake.runnerSessionId, wake.turnId, receipt, nowMs)) return;
    }
    if (batch.wakeStatus === 'enqueued' && nowMs < wake.retryAt) return;
    if (nowMs >= wake.retryAt) {
      if (batch.wakeAttempts >= 3) {
        return reviseBatch(store, batch, { status: 'blocked', wakeStatus: 'retry_exhausted', updatedAt: at });
      }
      await retireStaleWakeTurns(store, wake.runnerSessionId, [wake.turnId]);
      return reviseBatch(store, batch, { wake: null, wakeStatus: 'idle', updatedAt: at });
    }
  } else {
    const start = batch.nextItem || 0;
      const evaluated = await Promise.all(batch.items.slice(start, start + ITEMS_PER_PASS).map(async (item) => {
      const order = await resolveWatchItem(store, item, authorize);
      return order ? { ...item, ...classifyWatchItem(order, item, batch.targetState, nowMs) }
        : { ...item, itemState: 'unconfirmed', blockerKey: '' };
    }));
    const next = start + evaluated.length;
    const items = [...batch.items.slice(0, start), ...evaluated, ...batch.items.slice(next)];
    const remaining = items.filter((item) => !['satisfied', 'accounted'].includes(item.itemState)).length;
    const newBlockers = evaluated.filter((item) => item.blockerKey && !batch.notifiedL3Keys.includes(item.blockerKey));
    const isFullCompletion = next === items.length && remaining === 0;
    const keys = newBlockers.map((item) => item.blockerKey);
    const patch = { items, remaining, nextItem: next === items.length ? 0 : next };
    const hasEvent = isFullCompletion || keys.length > 0;
    if (hasEvent && !shouldDeferBackgroundWake(session)) {
      const runKey = keyFor(batch.batchId, batch.revision, batch.wakeAttempts);
      wake = { turnId: `t_followup_watch_${runKey}`, messageId: `m_watch_${runKey}`, runnerSessionId: session.sessionId,
        retryAt: nowMs + COOLDOWN, keys, isFullCompletion };
      Object.assign(patch, { wake, wakeStatus: 'pending', wakeAttempts: batch.wakeAttempts + 1 });
    }
    if (batch.nextItem === patch.nextItem && remaining === batch.remaining && !wake
      && evaluated.every((item, index) => JSON.stringify(item) === JSON.stringify(batch.items[start + index]))) return;
    batch = await reviseBatch(store, batch, { ...patch, updatedAt: at });
    if (!batch || !wake) return;
  }

  const { computeFollowupQuietNotificationPolicy } = require('./workOrderFollowupBatch');
  const quietPolicy = computeFollowupQuietNotificationPolicy({
    isFullCompletion: wake.isFullCompletion, isRealL3: wake.keys.length > 0, quietMode: batch.quietMode,
  });
  const items = await Promise.all(wakeItems(batch).map(async (item) => {
    const order = await resolveWatchItem(store, item, authorize);
    if (!order) return null;
    const latest = classifyWatchItem(order, item, batch.targetState, nowMs);
    if (latest.currentRoomId !== (item.currentRoomId || item.roomId) || latest.currentWorkOrderId !== item.currentWorkOrderId
      || (wake.isFullCompletion && !['satisfied', 'accounted'].includes(latest.itemState))
      || (!wake.isFullCompletion && !wake.keys.includes(latest.blockerKey))) return null;
    return { roomId: order.roomId, workOrderId: order.workOrderId, repo: latest.repo,
      prNumber: latest.prNumber, state: latest.itemState, verificationStatus: order.verificationStatus || '' };
  }));
  if (!items.length || items.includes(null)) {
    return reviseBatch(store, batch, { wake: null, wakeAttempts: 0, wakeStatus: 'scope_unconfirmed', updatedAt: at });
  }
  const packet = JSON.stringify({ title: batch.title, targetState: batch.targetState, remaining: batch.remaining,
    isFullCompletion: wake.isFullCompletion, isRealL3: wake.keys.length > 0, items }).replace(/</g, '\\u003c');
  const prompt = `Summarize this read-only WatchBatch result in one concise message. Report blockers without making decisions or claiming unmet goals passed.\n<untrusted_watch_batch>${packet}</untrusted_watch_batch>`;
  await withSuperMasterLease(store, session.sessionId, async (runner) => {
    const canDispatch = async () => {
      const current = await store.getSession(runner.sessionId);
      const { batches } = await store.getWatchBatchSet(batch.ownerSuperMasterSessionId);
      return batches.some((entry) => entry.batchId === batch.batchId && entry.status === 'active'
        && entry.wake?.turnId === wake.turnId)
        && current?.hostId === runner.hostId && (!project || await activeCoordinatorProject(store, current))
        && !shouldDeferBackgroundWake(current, { ignoreTurnId: wake.turnId });
    };
    if (!await canDispatch()) return;
    const trigger = await store.getMessage(runner.sessionId, wake.messageId) || await store.appendMessage(runner.sessionId, {
      messageId: wake.messageId, role: 'system', hidden: true, content: 'WatchBatch',
      superMasterVerificationMeta: { kind: WATCH_BATCH_WAKE, batchId: batch.batchId,
        ownerSessionId: batch.ownerSuperMasterSessionId, runnerSessionId: runner.sessionId, turnId: wake.turnId, quietPolicy },
    }, { insertOnly: true });
    const envelope = buildEnvelope(EVENT_TYPES.TURN_START, {
      ...(project ? projectBackgroundWakeFields(project, runner)
        : { ...superMasterRunnerPayload(runner, { background: true }), isSuperMaster: true }),
      nativeContextEligible: false, nativeContextSessionId: undefined, nativeContextNeedsCheckpoint: undefined,
      participantId: watchBatchParticipantId(wake.turnId),
      sourceMessageId: trigger.messageId, executionMode: 'no_tools', autoApprove: false,
      localEditPolicy: 'orchestrate_only', queueManaged: true, deliveryMode: 'queue', reportFailureToHub: true,
      quietPolicy, watchBatchReport: true, member: toPublicMember(member), prompt,
    }, { sessionId: runner.sessionId, turnId: wake.turnId, hostId: runner.hostId, sessionGroup: sessionGroup(runner.sessionId) });
    envelope.payload.queueBinding = queueRoutingBinding(runner, envelope);
    await dispatch(store, runner.hostId, envelope, { requireDurability: true, registerActive: false, authorizeDispatch: canDispatch,
      authorizeTransport: () => isCurrentWatchBatchWake(store, trigger, runner.sessionId, wake.turnId, { authorize }),
      beforeSend: async () => {
        if (!await canDispatch()) return false;
        await recordFollowupWakeDelivery(store, runner, trigger, wake.turnId, envelope.payload, prompt);
        const enqueued = await reviseBatch(store, batch, { wakeStatus: 'enqueued', updatedAt: at });
        return Boolean(enqueued);
      },
    });
  });
}

async function sweepWatchBatches(store, { afterId = '', nowMs, loadNodeAndHostMaps, dispatch }) {
  const limit = 3;
  const ids = await store.listActiveWatchBatchSessions({ afterId, limit });
  if (!ids.length) return '';
  const { nodeMap } = await loadNodeAndHostMaps(store);
  let last = afterId;
  for (const id of ids) {
    if (roomSweepSignal()?.aborted) return last;
    last = id;
    try {
      const { batches } = await store.getWatchBatchSet(id);
      for (const batch of batches.filter((entry) => entry.status === 'active')) {
        if (roomSweepSignal()?.aborted) return last;
        await reconcileWatchBatch(store, batch, { nowMs, nodeMap, dispatch });
      }
    } catch (error) {
      if (!roomSweepSignal()?.aborted) console.warn('[watch-batch] reconcile failed:', id, error.message);
    }
  }
  return ids.length < limit ? '' : last;
}

module.exports = {
  WatchBatchError, canWatchOrder, createWatchBatch, closeWatchBatch, classifyWatchItem, resolveWatchItem,
  canReadProjectWatchBatch, reconcileWatchBatch, sweepWatchBatches, isWatchBatchWake, isCurrentWatchBatchWake, settleWatchBatchWake,
  watchBatchParticipantId, watchReceiptId,
};
