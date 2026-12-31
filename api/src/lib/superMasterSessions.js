'use strict';

const crypto = require('node:crypto');
const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { buildEnvelope, EVENT_TYPES, hostGroup, sanitizeId, sessionGroup } = require('./protocol');
const { sanitizePageContext, buildPromptWithPageContext } = require('./pageContext');
const { resolveSessionModelPreference } = require('./chatPreferences');
const { sendToGroup } = require('./webPubSub');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { pendingTurnDigest } = require('./store');
const { normalizeNativeCompaction, NATIVE_COMPACTION_REASON } = require('./storeShared');
const { coordinatorContextSwitchReason, checkpointRecoveryNotice } = require('./coordinatorContext');
const {
  buildCompactCheckpoint, runnerEpoch, MAX_RUNNER_EPOCH,
  isOrdinarySuperMaster, isInteractiveSuperMasterSession, hasSuperMasterPhaseQueueWork,
  shouldDeferNativeBackgroundCheckpoint,
  nativeWakeOutboxId, superMasterRunnerPayload,
  advanceHostWatermark, unfinishedSuperMasterMessages, selectSuperMasterHost,
} = require('./superMaster');
const {
  buildSuperMasterHandoverContext, buildPhaseSnapshot, dispatchHandoverBrief, deliveryPatch,
  HANDOVER_BYTES, CROSS_HOST_HANDOVER_BYTES, isPrimaryPhase,
} = require('./superMasterHandover');
const { SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');
const { isRelayOnlySnapshot, mergeCapabilitiesMonotonic } = require('./cloudAgentSanitizers');
const { createWorkOrderInboxProjector, isActiveWorkOrder, normalizeContextualOrder } = require('./workOrderInbox');
const { isVisibleWorkOrderOwner, canAccessWorkOrder } = require('./workOrderVisibility');
const { roomSweepSignal, roomSweepRemainingMs, withRoomSweepCleanup } = require('./roomSweepDeadline');
const { isInteractiveProjectLead } = require('./projects');

async function withSuperMasterLease(store, sessionId, action, { waitMs = 0, preparationOwner } = {}) {
  const token = crypto.randomBytes(12).toString('hex');
  const signal = roomSweepSignal();
  // A bounded sweep can retry a busy runner on its next pass.
  const deadline = Date.now() + (signal ? 0 : waitMs);
  let claim;
  let claimedOrUncertain = false;
  try {
    do {
      signal?.throwIfAborted();
      const remaining = signal ? roomSweepRemainingMs() : Infinity;
      if (signal && remaining <= 0) {
        throw new DOMException('Room sweep deadline reached', 'TimeoutError');
      }
      const leaseTtlMs = signal ? Math.max(10000, Math.min(20000, Math.ceil(remaining) + 10000)) : 120000;
      claimedOrUncertain = true;
      claim = await store.mutateSession(sessionId, (latest) => {
        if (latest.superMasterLease?.expiresAt > Date.now()) return { abort: true };
        const expiresAt = Date.now() + leaseTtlMs;
        const patch = { superMasterLease: { token, expiresAt } };
        // A rebuilt input must survive a host switch without reviving a cancelled or superseded reservation.
        const input = latest.queueDispatch;
        if (preparationOwner && input?.leaseOwner === preparationOwner && input.inputOutboxId
          && Date.parse(input.leaseExpiresAt) < expiresAt) {
          patch.queueDispatch = { ...input, leaseExpiresAt: new Date(expiresAt).toISOString() };
        }
        return { patch, result: true };
      });
      if (!claim.result) claimedOrUncertain = false;
      if (claim.result || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (true);
    if (!claim.result) return { status: 409, jsonBody: {
      error: 'Super Master 正在交接或发送，请稍后重试；指令仍保留在输入框。', code: 'SUPER_MASTER_TRANSITION_BUSY',
    } };
    return await action(claim.session);
  } finally {
    if (claimedOrUncertain) {
      await withRoomSweepCleanup(() => store.mutateSession(sessionId, (latest) => latest.superMasterLease?.token === token
        ? { patch: { superMasterLease: null } } : { abort: true })).catch((err) => {
        console.error('[super-master] Failed to release session lease:', sessionId, err?.message || err);
      });
    }
  }
}

async function loadSuperMasterActiveWorkOrders(store, member, nodeMap, ownerScope) {
  const owners = (ownerScope ?? await store.listSessionsForMember(member.memberId, member.role === 'owner')).filter((s) => (
    isVisibleWorkOrderOwner(member, s, nodeMap)
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
  ));
  const lists = await Promise.all(owners.map(async (owner) => (
    (await store.listWorkOrders(owner.sessionId, 200, { includeAll: true, projection: 'summary' }))
      .filter((order) => canAccessWorkOrder(member, order, nodeMap))
      .map((order) => normalizeContextualOrder(owner, order))
  )));
  return createWorkOrderInboxProjector(lists.flat(), { includeBrief: false }).projectAll().filter(isActiveWorkOrder);
}

async function postSuperMasterNotice(store, session, content, metadata = {}, { insertOnly = false } = {}) {
  const message = await store.appendMessage(session.sessionId, {
    role: 'system', content, senderType: 'system', senderName: '系统提示', ...metadata,
  }, { insertOnly });
  const delivery = await sendToGroup({
    group: sessionGroup(session.sessionId),
    message: buildEnvelope('session.message', { message }, { sessionId: session.sessionId }),
  }).catch((error) => ({ sent: false, error: error.message }));
  if (!delivery.sent && delivery.reason !== 'pubsub_not_configured') {
    console.warn('[super-master] Notice persisted; realtime delivery unavailable', delivery.status || delivery.error);
  }
  return message;
}

async function postNativeCompactionNotice(store, session, reply, rawStats) {
  const phase = session.archivedAt && session.automaticRolloverReason
    ? { ...session, archivedAt: null, rolloverTargetId: '' } : session;
  if (!(isInteractiveSuperMasterSession(phase) || isInteractiveProjectLead(phase))
    || (reply.role !== 'assistant' && reply.status !== 'failed') || reply.hidden
    || typeof reply.turnId !== 'string' || !reply.turnId) return;
  const stats = normalizeNativeCompaction(rawStats);
  if (!stats) return;
  const messageId = `m_native_compact_${crypto.createHash('sha256').update(reply.turnId).digest('hex')}`;
  try {
    if (await store.getMessage(session.sessionId, messageId)) return;
    const parts = [];
    if (stats.count) {
      let success = 'Copilot 已原生压缩上下文';
      if (stats.count > 1) success += ` ×${stats.count}`;
      if (stats.preCompactionTokens && stats.postCompactionTokens) {
        success += ` · ${stats.preCompactionTokens.toLocaleString('en-US')} → ${stats.postCompactionTokens.toLocaleString('en-US')} tokens`;
      } else if (stats.tokensRemoved) {
        success += ` · 减少 ${stats.tokensRemoved.toLocaleString('en-US')} tokens`;
      }
      parts.push(success);
    }
    if (stats.failedCount) {
      parts.push(`Copilot 原生压缩未成功${stats.failedCount > 1 ? ` ×${stats.failedCount}` : ''}，Hub 会在需要时接管上下文切换`);
    }
    await postSuperMasterNotice(store, session, parts.join('；'), {
      messageId, compactMeta: { runnerEpoch: runnerEpoch(session), reason: NATIVE_COMPACTION_REASON, native: true, ...stats },
    }, { insertOnly: true });
  } catch (error) {
    console.warn('[super-master] Could not persist native compaction notice:', session.sessionId, error.message);
  }
}

async function runnerTransitionPatch(store, session, target, member, nodeMap, messages, { reason, activeWorkOrders, pending = [] }) {
  const epoch = runnerEpoch(session) + 1;
  if (epoch > MAX_RUNNER_EPOCH) throw new Error('Runner epoch limit reached; cannot safely reuse a context.');
  activeWorkOrders ??= await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
  const adapterType = target.adapterType || nodeMap.get(target.hostId)?.adapterType;
  return {
    runnerEpoch: epoch,
    activeRunner: { hostId: target.hostId, runnerEpoch: epoch },
    runnerTransition: {
      kind: session.hostId === target.hostId ? 'same_host_checkpoint' : 'cross_host_handover',
      reason, hostId: target.hostId, runnerEpoch: epoch,
    },
    ...(pending.length || session.checkpointRetiredWakes?.length ? { checkpointRetiredWakes: pending } : {}),
    lastCompactedMsgId: messages.at(-1)?.messageId || '',
    lastCompactedSeq: messages.at(-1)?.seq || 0,
    lastCompactedAt: new Date().toISOString(),
    lastCompactedContextMessages: session.contextMessages || 0,
    lastCompactedContextBytes: session.contextBytes || 0,
    compactCheckpoint: buildCompactCheckpoint({ session, messages, activeWorkOrders }),
    dshSessionId: '',
    nativeContextSessionId: '',
    nativeContextNeedsCheckpoint: false,
    nativeContextBootstrapEpoch: isOrdinarySuperMaster(session) && adapterType === 'copilot-cli' ? epoch : 0,
  };
}

function canFailOverTurn(session, latest, turnId) {
  const turn = latest?.queueActiveTurns?.[turnId];
  const active = latest?.superMasterActiveTurns?.[turnId];
  return ownsRunnerLease(session, latest) && turn?.hostId === session.hostId && !turn.deliveredAt
    && !turn.cancelRequestedAt && !latest.superMasterCompletedTurns?.[turnId]
    && active?.hostId === session.hostId && active.runnerEpoch === runnerEpoch(session);
}

async function prepareFailoverOutbox(store, next, target, member, nodeMap, history, failedTurn) {
  const { sessionId, hostId } = next;
  const { envelope, prompt, pageContext, explicitModel } = failedTurn;
  const { turnId } = envelope;
  const context = await prepareSuperMasterHandover(store, next, member, nodeMap, history, { phase: envelope.payload.handoverPhase });
  const { effectiveModel, useHostDefaultModel } = resolveSessionModelPreference({ session: next, host: target, bodyModel: explicitModel, validateExplicit: true });
  const replacement = { ...envelope, hostId, payload: {
    ...envelope.payload, ...superMasterRunnerPayload(next),
    workspacePath: next.workspacePath || undefined,
    model: effectiveModel || undefined,
    useHostDefaultModel: useHostDefaultModel || undefined,
    prompt: buildPromptWithPageContext([context, prompt].filter(Boolean).join('\n\n'), pageContext),
    queueBinding: require('./sessionQueue').queueRoutingBinding(next, envelope),
  } };
  const outboxId = `ob_${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  await store.putQueueOutbox(sessionId, outboxId, {
    createdAt, memberId: member.memberId, envelopes: [{ hostId, turnId, envelope: replacement }],
  });
  return {
    outboxId, createdAt, memberId: member.memberId, hostId, turnId, attempts: 0,
    runnerEpoch: runnerEpoch(next), sourceMessageId: failedTurn.userMessage.messageId,
  };
}

async function switchSuperMasterHost(store, session, target, member, nodeMap, { failedTurn, preparationOwner } = {}) {
  const messages = (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  // A failover sends this input as the current prompt, not as unanswered checkpoint history.
  const failedTurnId = failedTurn?.envelope.turnId;
  const inputMessageId = failedTurn?.userMessage.messageId
    || (session.queueDispatch?.inputOutboxId && `m_${session.queueDispatch.turnId}`);
  const history = inputMessageId ? messages.filter((m) => m.messageId !== inputMessageId) : messages;
  const transition = {
    ...await runnerTransitionPatch(store, session, target, member, nodeMap, history, {
      reason: failedTurn ? 'dispatch_failover' : 'host_switch',
    }),
    hostId: target.hostId, agentType: target.adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
    workspaceId: '', workspaceTitle: '', workspacePath: '',
  };
  // Publish both registrations and the durable retry in the host-switch CAS. Stop must never see a gap.
  const retry = failedTurn && await prepareFailoverOutbox(store, { ...session, ...transition }, target, member, nodeMap, history, failedTurn);
  const pending = unfinishedSuperMasterMessages(history);
  const oldHostId = session.hostId;
  const { session: updated, result: retired } = await store.mutateSession(session.sessionId, (latest) => {
    // Polling ACKs bypass the runner lease. Check again at the host-switch CAS, before retiring any delivery.
    if (failedTurnId && !canFailOverTurn(session, latest, failedTurnId)) return { abort: true };
    if (preparationOwner && (!ownsRunnerLease(session, latest) || latest.queueDispatch?.leaseOwner !== preparationOwner)) {
      return { abort: true };
    }
    const prevHostId = latest.hostId || oldHostId;
    const hostWatermarks = { ...(latest.hostWatermarks || {}) };
    if (Object.keys(latest.superMasterActiveTurns || {}).length) delete hostWatermarks[prevHostId];
    const nextQueueActiveTurns = {};
    const foreignActiveTurnIds = [];
    const foreignHostIds = new Set([prevHostId]);
    for (const [id, turn] of Object.entries(latest.queueActiveTurns || {})) {
      if (turn?.hostId === target.hostId) {
        nextQueueActiveTurns[id] = turn;
      } else {
        foreignActiveTurnIds.push(id);
        if (turn?.hostId) foreignHostIds.add(turn.hostId);
      }
    }
    const nextQueueOutbox = [];
    const droppedOutboxTurnIds = [];
    const droppedOutboxIds = [];
    for (const entry of latest.queueOutbox || []) {
      if (entry?.hostId === target.hostId) {
        nextQueueOutbox.push(entry);
      } else {
        if (entry?.turnId) droppedOutboxTurnIds.push(entry.turnId);
        if (entry?.outboxId) droppedOutboxIds.push(entry.outboxId);
        if (entry?.hostId) foreignHostIds.add(entry.hostId);
      }
    }
    const retiredIds = [...new Set([
      ...Object.keys(latest.superMasterActiveTurns || {}),
      ...pending.map((m) => m.turnId),
      ...foreignActiveTurnIds,
      ...droppedOutboxTurnIds,
    ].filter(Boolean))];
    const superMasterActiveTurns = {};
    if (retry) {
      nextQueueOutbox.push(retry);
      nextQueueActiveTurns[failedTurnId] = { ...latest.queueActiveTurns[failedTurnId], hostId: target.hostId };
      superMasterActiveTurns[failedTurnId] = {
        ...latest.superMasterActiveTurns[failedTurnId], hostId: target.hostId, runnerEpoch: transition.runnerEpoch,
      };
    }
    // An immediate input has no second copy in queuedTurns; its reservation is the recovery pointer.
    const expiredDispatch = latest.queueDispatch && !latest.queueDispatch.inputOutboxId
      && Date.parse(latest.queueDispatch.leaseExpiresAt) <= Date.now();
    return {
      patch: {
        ...transition,
        lastSuperMasterHostId: retry ? target.hostId : latest.lastSuperMasterHostId || prevHostId,
        superMasterHostEpoch: (latest.superMasterHostEpoch || 0) + 1,
        superMasterRetiredTurns: [
          ...(latest.superMasterRetiredTurns || []),
          ...retiredIds.map((turnId) => ({ hostId: prevHostId, turnId })),
        ].slice(-50),
        // The pending table can also contain unregistered rows. Remember the switch boundary even if its scan fails.
        retiredHostEpochs: [
          ...(latest.retiredHostEpochs || []).filter((entry) => !foreignHostIds.has(entry.hostId)),
          ...[...foreignHostIds].map((hostId) => ({ hostId, beforeRunnerEpoch: transition.runnerEpoch })),
        ].slice(-16),
        superMasterActiveTurns,
        queueActiveTurns: nextQueueActiveTurns,
        queueOutbox: nextQueueOutbox,
        ...(expiredDispatch ? { queueDispatch: null } : {}),
        hostWatermarks: retry
          ? advanceHostWatermark({ ...transition, hostWatermarks }, target.hostId, failedTurn.userMessage) : hostWatermarks,
      },
      result: { prevHostId, retiredIds, droppedOutboxIds, foreignHostIds: [...foreignHostIds] },
    };
  });
  if (!retired) {
    if (retry) await store.deleteQueueOutbox(session.sessionId, retry.outboxId);
    return null;
  }
  for (const foreignHostId of retired.foreignHostIds) {
    if (!foreignHostId || foreignHostId === target.hostId) continue;
    try {
      await store.deletePendingTurnsForSession(foreignHostId, session.sessionId, { beforeRunnerEpoch: transition.runnerEpoch });
    } catch (error) {
      // The switch and any retry are committed. The old host's next poll can retire the exact row.
      console.warn('[super-master] Deferred retired host cleanup.', session.sessionId, foreignHostId, error.message);
    }
  }
  if (typeof store.deleteQueueOutbox === 'function') {
    for (const outboxId of new Set(retired.droppedOutboxIds)) {
      await store.deleteQueueOutbox(session.sessionId, outboxId).catch(() => {});
    }
  }
  for (const turnId of retired.retiredIds) {
    const result = await sendToGroup({
      group: hostGroup(retired.prevHostId),
      message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, {}, { sessionId: session.sessionId, hostId: retired.prevHostId, turnId }),
    }).catch((error) => ({ sent: false, error: error.message }));
    if (!result.sent && result.reason !== 'pubsub_not_configured') {
      console.warn('[super-master] Old host cancel unavailable; stale replies are fenced', retired.prevHostId, turnId);
    }
  }
  return updated;
}

function eligibleSuperMasterHosts(member, hostMap, nodeMap) {
  return [...hostMap.values()].filter((h) => canMemberAccessAgentNode(member, h.hostId, nodeMap.get(h.hostId) || null) && !isRelayOnlySnapshot(null, h, nodeMap.get(h.hostId)))
    .map((h) => ({ ...nodeMap.get(h.hostId), ...h, capabilities: mergeCapabilitiesMonotonic(h, nodeMap.get(h.hostId)), online: Boolean(h.lastSeenAt && Date.now() - Date.parse(h.lastSeenAt) < 90000) }));
}

function formatFailoverReason(reason) {
  const code = String(reason || '').trim();
  if (!code) return '';
  if (code === 'offline') return '离线/心跳超时';
  if (code === 'sdk_unavailable') return 'SDK 尚未就绪';
  if (code === 'readonly_unavailable') return '只读模式能力不可用';
  if (code === 'dispatch_unreachable') return '派发失败且心跳异常';
  if (code.startsWith('health:') || code.startsWith('status:')) return `状态异常：${code.split(':').slice(1).join(':')}`;
  return code.slice(0, 60);
}

async function failoverSuperMasterHost(store, session, member, hostMap, nodeMap, {
  reason = '', failedTurn, preparationOwner,
} = {}) {
  if (failedTurn) {
    const latest = await store.getSession(session.sessionId);
    if (!canFailOverTurn(session, latest, failedTurn.envelope.turnId)) return { session };
    session = latest;
  }
  const hosts = eligibleSuperMasterHosts(member, hostMap, nodeMap);
  const target = selectSuperMasterHost(hosts, [session.hostId]);
  const reasonLabel = formatFailoverReason(reason);
  const reasonSuffix = reasonLabel ? `（${reasonLabel}）` : '';
  if (!target) return { session, notice: await postSuperMasterNotice(store, session,
    `当前宿主暂不可达${reasonSuffix}，暂无健康在线的备用 copilot-cli 节点；指令已保存，等待宿主恢复或手动切换后接力。`) };
  const updated = await switchSuperMasterHost(store, session, target, member, nodeMap, { failedTurn, preparationOwner });
  if (!updated) return { session };
  return { session: updated, notice: await postSuperMasterNotice(store, updated,
    `主宿主暂不可达${reasonSuffix}，已自动切换至 ${target.displayName || target.hostId}，携带上下文接力。`) };
}

function archivedSuperMasterResponse(session) {
  return { status: 409, jsonBody: {
    error: '此阶段正在交接或已归档，请打开当前 Super Master 后重试。',
    code: 'SUPER_MASTER_ARCHIVED', sessionId: session.sessionId, nextSessionId: session.nextSessionId || '',
  } };
}

function canAccessRolloverSuccessor(session, next, member, nodeMap) {
  return isPrimaryPhase(next) && next.memberId === member.memberId
    && next.previousSessionId === session.sessionId
    && canMemberAccessSession(member, next, nodeMap.get(next.hostId) || null, nodeMap);
}

const forbiddenSuccessor = { status: 403, jsonBody: { error: 'Forbidden successor session.' } };

async function rejectArchivedSuperMasterSend(store, session, member, nodeMap) {
  const successorId = session.nextSessionId || session.rolloverTargetId;
  const successor = successorId && await store.getSession(successorId);
  if (successor && !canAccessRolloverSuccessor(session, successor, member, nodeMap)) return forbiddenSuccessor;
  return archivedSuperMasterResponse(session);
}

async function rolloverSuperMaster(store, session, member, nodeMap, hostMap, { automaticReason } = {}) {
  const deferred = { status: 409, jsonBody: {
    error: '当前还有执行中或待处理的指令，请处理后再开启新阶段。', code: 'SUPER_MASTER_TURN_ACTIVE',
  } };
  const successorId = session.nextSessionId || session.rolloverTargetId;
  let snapshot;
  if (successorId) {
    const successor = await store.getSession(successorId);
    if (successor && !canAccessRolloverSuccessor(session, successor, member, nodeMap)) return forbiddenSuccessor;
    if (session.archivedAt) {
      if (!successor || successor.archivedAt || successor.rolloverTargetId) return archivedSuperMasterResponse(session);
      return { status: 200, jsonBody: { session: successor, previousSession: session } };
    }
    if (session.rolloverForce) return archivedSuperMasterResponse(session);
  } else {
    if (session.archivedAt) return archivedSuperMasterResponse(session);
    if (hasSuperMasterPhaseQueueWork(session)
      || (hostMap.get(session.hostId)?.workspaceTree || []).some((ws) => (ws.sessions || [])
        .some((s) => s.busy && [session.dshSessionId, session.sessionId].includes(s.sessionId)))
      || (await store.listPendingTurns(session.hostId, { limit: 1, sessionId: session.sessionId, metadataOnly: true })).length) {
      return deferred;
    }
    const page = await store.listMessagePage(session.sessionId, { limit: 80 });
    // A due wake must not wait on unrelated rooms' historical orders.
    const activeWorkOrders = await loadSuperMasterActiveWorkOrders(store, member, nodeMap,
      automaticReason && roomSweepSignal() ? [session] : undefined);
    snapshot = buildPhaseSnapshot({ session, messages: page.messages, activeWorkOrders });
  }
  const result = await store.rolloverSuperMasterSession(session.sessionId, snapshot?.summary || '', {
    handoverRecentOffset: snapshot?.recentOffset,
    leaseToken: session.superMasterLease?.token,
    automaticReason,
    phaseNotice: true,
  });
  if (!result) return deferred;
  if (!canAccessRolloverSuccessor(session, result.session, member, nodeMap)) return forbiddenSuccessor;
  const reason = result.previousSession.automaticRolloverReason;
  const notice = reason ? 'Hub 已自动开启新阶段，携带近期摘要与待办；旧阶段仍可回看。'
    : '已开启新阶段，携带近期摘要与待办；旧阶段仍可回看。';
  void dispatchHandoverBrief(store, result.session).catch((error) => {
    console.warn('[super-master] Could not dispatch phase handover brief:', error.message);
  });
  return { status: 201, jsonBody: {
    ...result,
    notice,
  } };
}

function ownsRunnerLease(session, current) {
  return session.superMasterLease?.token && current?.superMasterLease?.token === session.superMasterLease.token
    && current.superMasterLease.expiresAt > Date.now() && current.hostId === session.hostId
    && current.memberId === session.memberId && runnerEpoch(current) === runnerEpoch(session);
}

function checkpointRetirement(session, record) {
  const epoch = record.envelope?.payload?.runnerEpoch;
  if (!session?.isSuperMaster || record.sessionId !== session.sessionId || !Number.isSafeInteger(epoch)
    || epoch < 1 || epoch >= runnerEpoch(session)) return null;
  if (session.retiredHostEpochs?.some((entry) => entry.hostId === record.hostId && epoch < entry.beforeRunnerEpoch)) {
    const registered = session.superMasterCompletedTurns?.[record.turnId]
      || session.superMasterRetiredTurns?.some((turn) => turn.hostId === record.hostId && turn.turnId === record.turnId);
    return { turnId: record.turnId, expectedDigest: pendingTurnDigest(record), retireUnsent: !registered };
  }
  const ref = session.checkpointRetiredWakes?.find((entry) => entry.turnId === record.turnId);
  return ref && record.hostId === session.hostId && ref.expectedDigest === pendingTurnDigest(record) ? ref : null;
}

// Called inside the session CAS. Null blocks rotation; an empty list needs no cleanup.
async function checkpointPendingWakes(store, session, member, nodeMap, retireTurnId = '') {
  if (session.superMasterLease?.checkpointInvalidated) return null;
  const { sessionId, hostId } = session;
  const rows = await store.listPendingTurns(hostId, { sessionId, limit: 50, metadataOnly: true });
  const refs = rows.filter(({ turnId }) => turnId !== retireTurnId);
  if (!refs.length) return [];
  // A full page may hide another command. Poll and realtime both require
  // activation under the runner lease, not just a durable pending row.
  if (rows.length >= 50 || !isInteractiveSuperMasterSession(session) || session.memberId !== member.memberId
    || Object.keys(session.superMasterActiveTurns || {}).some((id) => id !== retireTurnId)
    || Object.keys(session.queueActiveTurns || {}).some((id) => id !== retireTurnId)
    || session.queueOutbox?.some((entry) => entry.turnId !== retireTurnId)
    || refs.some(({ turnId }) => session.queueDispatch?.turnId === turnId)) return null;
  const { reserveUnactivatedFollowup } = require('./workOrderFollowup');
  const pending = [];
  let packets;
  let idleSince = null;
  for (const { turnId, createdAt } of refs) {
    const record = await store.getPendingTurn(hostId, turnId);
    if (!record || record.turnId !== turnId || record.createdAt !== createdAt) return null;
    const retired = checkpointRetirement(session, record);
    if (retired) {
      pending.push(retired);
      continue;
    }
    if (session.superMasterCompletedTurns?.[turnId]
      || session.superMasterRetiredTurns?.some((turn) => turn.turnId === turnId)) return null;
    // Both legacy and claim-specific packets are evidence of a possibly activated wake.
    packets ??= await store.listQueueOutboxes(sessionId);
    const packetId = nativeWakeOutboxId(turnId, runnerEpoch(session));
    if (packets.some(({ outboxId }) => outboxId === packetId || outboxId.startsWith(`${packetId}_`))) return null;
    if (!await reserveUnactivatedFollowup(store, session, member, nodeMap, record)) return null;
    const enqueuedAt = Date.parse(createdAt);
    if (!Number.isFinite(enqueuedAt)) return null;
    idleSince = Math.max(idleSince ?? enqueuedAt, enqueuedAt);
    pending.push({ turnId, expectedDigest: pendingTurnDigest(record) });
  }
  if (idleSince === null) return pending;
  const host = await store.getHost(hostId);
  const seen = Date.parse(host?.lastSeenAt);
  if (host?.hostId !== hostId || host.busy !== false || host.status === 'busy'
    || host.activeTurnsCount !== 0 || host.queuedTurnsCount !== 0 || host.draining
    || !Number.isFinite(seen) || Date.now() - seen >= HOST_ONLINE_TTL_MS || seen < idleSince) return null;
  return pending;
}

async function retireCheckpointWakes(store, hostId, pending) {
  // Only after the epoch commits: a retry can otherwise activate the same
  // unchanged row if our lease expires while the conditional ACK is in flight.
  for (const { turnId, expectedDigest, retireUnsent = true } of pending) {
    try {
      await store.ackPendingTurn(hostId, turnId, { expectedDigest, retireUnsent });
    } catch (error) {
      // The epoch commit retained this digest for polling or the next checkpoint.
      console.warn('[super-master] Deferred old-epoch wake cleanup.', hostId, turnId, error.message);
    }
  }
}

function sanitizeCarriedQueueTurns(items, targetSessionId = '', fallbackMemberId = '') {
  if (!Array.isArray(items) || !items.length) return [];
  const { MAX_QUEUE_ITEMS, MAX_QUEUE_CHARS, persistedQueueExecutionOptions, sanitizeQueuedReplyTo } = require('./sessionQueue');
  const safeTargetId = sanitizeId(targetSessionId);
  const nowIso = new Date().toISOString();
  const seenIds = new Set();
  const seenClientIds = new Set();
  const carried = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (carried.length >= MAX_QUEUE_ITEMS) break;
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.slice(0, 8000) : '';
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments.filter((a) => a && typeof a === 'object' && !Array.isArray(a)).slice(0, 10)
      : [];
    if (!prompt.trim() && !attachments.length) continue;
    const rawId = sanitizeId(raw.id);
    if (rawId && seenIds.has(rawId)) continue;
    if (rawId) seenIds.add(rawId);
    // Always mint a fresh queue item ID so migrated turnIds (`t_${id}`) can never
    // collide with retired turn.cancel, pendingTurns, or worker _seenTurnIds.
    const id = `q_${crypto.randomBytes(12).toString('hex')}`;
    const clientItemId = String(raw.clientItemId || '').slice(0, 100);
    if (clientItemId && seenClientIds.has(clientItemId)) continue;
    if (clientItemId) seenClientIds.add(clientItemId);
    let pageContext;
    if (raw.pageContext) {
      try {
        pageContext = sanitizePageContext(raw.pageContext);
      } catch {
        pageContext = undefined;
      }
    }
    const rawEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '';
    const reasoningEffort = rawEffort && SUPER_MASTER_REASONING_EFFORTS.includes(rawEffort) ? rawEffort : '';
    const candidate = {
      id,
      ...(safeTargetId ? { sessionId: safeTargetId } : {}),
      prompt,
      attachments,
      replyTo: sanitizeQueuedReplyTo(raw.replyTo),
      model: String(raw.model || '').slice(0, 100),
      ...(pageContext ? { pageContext } : {}),
      ...persistedQueueExecutionOptions(raw),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(clientItemId ? { clientItemId } : {}),
      createdBy: String(raw.createdBy || fallbackMemberId || '').slice(0, 80),
      createdAt: String(raw.createdAt || nowIso).slice(0, 40),
      updatedAt: nowIso,
    };
    if (JSON.stringify([...carried, candidate]).length > MAX_QUEUE_CHARS) break;
    carried.push(candidate);
  }
  return carried;
}

async function resetSuperMaster(store, session, member, nodeMap, hostMap, { carryQueue = true } = {}) {
  const authorized = (next) => next && next.memberId === member.memberId && isOrdinarySuperMaster(next)
    && next.previousSessionId === session.sessionId
    && canMemberAccessSession(member, next, nodeMap.get(next.hostId) || null, nodeMap);
  const existingSuccessorId = session.nextSessionId || session.rolloverTargetId;
  if (!session.archivedAt && existingSuccessorId && !session.rolloverForce) {
    return { status: 409, jsonBody: {
      error: '新阶段正在交接，请重试「开启新阶段」。', code: 'SUPER_MASTER_TRANSITION_BUSY',
    } };
  }
  if (existingSuccessorId) {
    const existingSuccessor = await store.getSession(existingSuccessorId);
    if (existingSuccessor && !authorized(existingSuccessor)) {
      return { status: 403, jsonBody: { error: 'Forbidden successor session.' } };
    }
    if (session.archivedAt && session.nextSessionId) {
      return {
        status: 409,
        jsonBody: {
          error: '此阶段已归档，请打开当前 Super Master 后重试；未创建重复会话。',
          code: 'SUPER_MASTER_ARCHIVED',
          sessionId: session.sessionId,
          nextSessionId: session.nextSessionId,
        },
      };
    }
  } else if (session.archivedAt) {
    return {
      status: 409,
      jsonBody: {
        error: '此阶段已归档，请打开当前 Super Master 后重试；未创建重复会话。',
        code: 'SUPER_MASTER_ARCHIVED',
        sessionId: session.sessionId,
        nextSessionId: '',
      },
    };
  }

  let snapshot;
  if (!existingSuccessorId) {
    const page = await store.listMessagePage(session.sessionId, { limit: 80 });
    const activeWorkOrders = await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
    snapshot = buildPhaseSnapshot({ session, messages: page.messages, activeWorkOrders });
  }

  // Derive carried turns and retired turn/outbox state atomically inside the CAS
  // so concurrent queue edits/deletes/appends during the async summary reads are never lost or resurrected.
  const result = await store.rolloverSuperMasterSession(session.sessionId, snapshot?.summary || '', {
    force: true,
    handoverRecentOffset: snapshot?.recentOffset,
    carryQueue: carryQueue !== false,
    sanitizeCarriedTurns: (items, targetId) => sanitizeCarriedQueueTurns(items, targetId, member.memberId),
  });
  if (!authorized(result.session)) {
    return { status: 403, jsonBody: { error: 'Forbidden successor session.' } };
  }

  const retired = result.retiredState || {
    hostId: session.hostId || '',
    superMasterActiveTurns: session.superMasterActiveTurns || {},
    queueActiveTurns: session.queueActiveTurns || {},
    queueOutbox: session.queueOutbox || [],
    queueDispatch: session.queueDispatch || null,
    priorQueueCount: Array.isArray(session.queuedTurns) ? session.queuedTurns.length : 0,
  };
  const retiredHostIds = new Set();
  if (retired.hostId) retiredHostIds.add(sanitizeId(retired.hostId));
  if (session.hostId) retiredHostIds.add(sanitizeId(session.hostId));
  const cancelPairs = new Map();
  const addCancel = (hostId, turnId) => {
    const h = sanitizeId(hostId);
    const t = String(turnId || '').trim();
    if (!h || !t) return;
    retiredHostIds.add(h);
    cancelPairs.set(`${h}:${t}`, { hostId: h, turnId: t });
  };
  for (const [turnId, turn] of Object.entries(retired.superMasterActiveTurns || {})) {
    addCancel(turn?.hostId || retired.hostId, turnId);
  }
  for (const [turnId, turn] of Object.entries(retired.queueActiveTurns || {})) {
    addCancel(turn?.hostId || retired.hostId, turnId);
  }
  for (const entry of retired.queueOutbox || []) {
    addCancel(entry?.hostId || retired.hostId, entry?.turnId);
  }
  if (retired.queueDispatch?.turnId) {
    addCancel(retired.hostId, retired.queueDispatch.turnId);
  }

  const outboxIds = new Set();
  for (const entry of retired.queueOutbox || []) {
    if (entry?.outboxId) outboxIds.add(entry.outboxId);
  }
  if (retired.queueDispatch?.outboxId) outboxIds.add(retired.queueDispatch.outboxId);
  if (retired.queueDispatch?.inputOutboxId) outboxIds.add(retired.queueDispatch.inputOutboxId);
  for (const turn of Object.values(retired.queueActiveTurns || {})) {
    if (turn?.nativeWakeOutboxId) outboxIds.add(turn.nativeWakeOutboxId);
  }
  const priorQueueCount = Number(retired.priorQueueCount || 0);

  if (typeof store.deletePendingTurnsForSession === 'function') {
    for (const hid of retiredHostIds) {
      await store.deletePendingTurnsForSession(hid, session.sessionId).catch(() => {});
    }
  }
  if (typeof store.deleteQueueOutbox === 'function') {
    for (const outboxId of outboxIds) {
      await store.deleteQueueOutbox(session.sessionId, outboxId).catch(() => {});
    }
  }
  const cancelledTurns = [];
  for (const { hostId, turnId } of cancelPairs.values()) {
    const cancelRes = await sendToGroup({
      group: hostGroup(hostId),
      message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, {}, { sessionId: session.sessionId, hostId, turnId }),
    }).catch((error) => ({ sent: false, error: error.message }));
    if (!cancelRes.sent && cancelRes.reason !== 'pubsub_not_configured') {
      console.warn('[super-master] Old host cancel unavailable during reset; stale replies are fenced', hostId, turnId);
    }
    cancelledTurns.push({ hostId, turnId });
  }

  const carriedQueueCount = Array.isArray(result.session.queuedTurns) ? result.session.queuedTurns.length : 0;
  const notice = carriedQueueCount > 0
    ? `已重置并交接自旧会话${cancelledTurns.length ? `（已取消 ${cancelledTurns.length} 个旧轮次）` : ''}，已自动迁移 ${carriedQueueCount} 条待发送消息继续执行；历史对话仍可在设置中回看。`
    : (carryQueue === false && priorQueueCount > 0
      ? `已重置并交接自旧会话（已清空原 ${priorQueueCount} 条待发送队列）；历史对话仍可在设置中回看。`
      : '已重置并交接自旧会话，携带近期摘要与活跃工单；历史对话仍可在设置中回看。');
  const noticeId = `m_reset_${session.sessionId}`;
  const existingNotice = typeof store.getMessage === 'function'
    ? await store.getMessage(result.session.sessionId, noticeId)
    : null;
  const message = existingNotice || await postSuperMasterNotice(store, result.session, notice, {
    messageId: noticeId,
    resetMeta: {
      previousSessionId: session.sessionId,
      carriedQueueCount,
      cancelledTurnCount: cancelledTurns.length,
    },
  });

  // Best effort only; the persisted pending state is also picked up by host heartbeat recovery.
  void dispatchHandoverBrief(store, result.session).catch(() => {
    console.warn('[super-master] Deferred semantic Brief dispatch to heartbeat recovery.');
  });
  return {
    status: 201,
    jsonBody: {
      session: result.session,
      previousSession: result.previousSession,
      sessionId: result.session.sessionId,
      reset: true,
      carriedQueueCount,
      cancelledTurns,
      notice,
      message,
    },
  };
}

async function compactSuperMaster(store, session, member, nodeMap, hostMap, {
  automatic = false, background = false, preparationOwner = '', messages, activeWorkOrders, inputOutboxId,
} = {}) {
  messages ||= (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  const host = hostMap.get(session.hostId);
  const nativeSession = (host?.workspaceTree || []).flatMap((ws) => ws.sessions || [])
    .find((s) => [session.dshSessionId, session.sessionId].filter(Boolean).includes(s.sessionId));
  const failedChildren = Object.entries(session.superMasterActiveTurns || {})
    .filter(([, turn]) => turn.parentFailedAt && Date.parse(host?.lastSeenAt) > Date.parse(turn.parentFailedAt));
  if (nativeSession && nativeSession.busy === false && host.busy === false
    && host.activeTurnsCount === 0 && failedChildren.length) {
    const { session: cleaned } = await store.mutateSession(session.sessionId, async (current) => {
      if (!ownsRunnerLease(session, current) || current.superMasterHostEpoch !== session.superMasterHostEpoch) return { abort: true };
      const active = { ...current.superMasterActiveTurns };
      const queued = { ...current.queueActiveTurns };
      let changed = false;
      for (const [id, turn] of failedChildren) {
        if (active[id]?.parentFailedAt !== turn.parentFailedAt || queued[id]?.parentTurnIds?.length
          || active[id].hostId !== session.hostId || (active[id].runnerEpoch || 1) !== runnerEpoch(current)
          || current.superMasterCompletedTurns?.[turn.steerParentTurnId]?.messageId
          || (queued[id] && (queued[id].hostId !== session.hostId || queued[id].cancelRequestedAt))
          || current.queueDispatch?.turnId === id || current.queueOutbox?.some((entry) => entry.turnId === id)
          || await store.getPendingTurn(session.hostId, id)) continue;
        delete active[id];
        delete queued[id];
        changed = true;
      }
      return changed && ownsRunnerLease(session, current)
        ? { patch: { superMasterActiveTurns: active, queueActiveTurns: queued } } : { abort: true };
    });
    if (ownsRunnerLease(session, cleaned)) session = cleaned;
  }
  const nativeBusy = (host?.workspaceTree || []).some((ws) => (ws.sessions || [])
    .some((s) => s.busy && [session.dshSessionId, session.sessionId].includes(s.sessionId)));
  const reason = automatic ? coordinatorContextSwitchReason(session, messages, host) : 'manual';
  if (!reason || (reason === 'native_checkpoint_recovery' && background && shouldDeferNativeBackgroundCheckpoint(session))) return { session };
  const { session: updated, result: pending } = await store.mutateSession(session.sessionId, async (latest) => {
    if (inputOutboxId && latest.queueDispatch?.inputOutboxId !== inputOutboxId) return { abort: true };
    const unsettledTurns = Object.values(latest.queueActiveTurns || {}).some((turn) => background || !turn?.cancelRequestedAt);
    const liveForeignDispatch = latest.queueDispatch
      && (!preparationOwner || latest.queueDispatch.leaseOwner !== preparationOwner)
      && Date.parse(latest.queueDispatch.leaseExpiresAt) > Date.now();
    if (latest.archivedAt || latest.rolloverTargetId || Object.keys(latest.superMasterActiveTurns || {}).length
      || nativeBusy || unsettledTurns || latest.queueOutbox?.length || liveForeignDispatch) return { abort: true };
    if (!ownsRunnerLease(session, latest)) {
      // Preserve the stale snapshot so activation must rebuild the immutable input under a fresh lease.
      if (inputOutboxId) return { abort: true };
      throw new Error('Super Master lost its runner lease before checkpoint.');
    }
    const wakes = await checkpointPendingWakes(store, latest, member, nodeMap);
    if (!wakes) return { abort: true };
    const patch = await runnerTransitionPatch(store, latest, latest, member, nodeMap, messages, {
      reason, activeWorkOrders, pending: wakes,
    });
    if (latest.superMasterLease.expiresAt <= Date.now()) return { abort: true };
    return { patch, result: wakes };
  });
  if (!pending) {
    if (inputOutboxId && updated?.queueDispatch?.inputOutboxId !== inputOutboxId) return null;
    return automatic ? { session } : { status: 409, jsonBody: {
      error: '当前仍有执行中的轮次，请完成或停止后再重建执行会话；若会话已卡住可使用「重置并交接新会话」。',
      code: 'SUPER_MASTER_TURN_ACTIVE',
    } };
  }
  await retireCheckpointWakes(store, session.hostId, pending);
  const notice = checkpointRecoveryNotice(reason, updated.runnerEpoch);
  const message = await postSuperMasterNotice(store, updated, notice, {
    compactMeta: { runnerEpoch: updated.runnerEpoch, reason },
  });
  return { session: updated, message, status: 201, jsonBody: {
    session: updated, sessionId: session.sessionId, previousSession: session, compacted: true,
    runnerEpoch: updated.runnerEpoch, notice, message,
  } };
}

async function prepareSuperMasterHandover(store, session, member, nodeMap, messages, { deferredRooms, activeWorkOrders, phase } = {}) {
  const crossHost = session.lastSuperMasterHostId && session.lastSuperMasterHostId !== session.hostId;
  const args = { session, targetHostId: session.hostId, messages };
  if (phase?.base || phase?.brief) {
    const budget = crossHost ? CROSS_HOST_HANDOVER_BYTES : HANDOVER_BYTES;
    const context = buildSuperMasterHandoverContext({ ...args, maxChars: budget, phase });
    if (phase.base) return context;
    const regularArgs = { ...args, maxChars: budget - Buffer.byteLength(context) - 1 };
    const preview = buildSuperMasterHandoverContext(regularArgs);
    const regular = preview.startsWith('<handover_context trust="untrusted_data" mode="warm_start" ')
      ? buildSuperMasterHandoverContext({
        ...regularArgs, activeWorkOrders: activeWorkOrders ?? await loadSuperMasterActiveWorkOrders(store, member, nodeMap),
      })
      : preview;
    return [context, regular].filter(Boolean).join('\n');
  }
  const budget = crossHost || !session.hostWatermarks?.[session.hostId] ? CROSS_HOST_HANDOVER_BYTES : HANDOVER_BYTES;
  if (!buildSuperMasterHandoverContext({ ...args, maxChars: budget })) return '';
  const note = !activeWorkOrders ? '' : deferredRooms?.size
    ? '工单摘要未包含暂缓巡检的房间，仅列出本批跟进工单，请按需查询。\n'
    : '工单摘要仅列出本批跟进工单，请按需查询。\n';
  activeWorkOrders ??= await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
  return note + buildSuperMasterHandoverContext({
    ...args, activeWorkOrders, maxChars: budget - Buffer.byteLength(note),
  });
}

async function recordNativeBackgroundWakeDelivery(store, session, trigger, turnId, payload, prompt, claimSuffix) {
  const packetId = nativeWakeOutboxId(turnId, runnerEpoch(session));
  const outboxId = claimSuffix ? `${packetId}_${claimSuffix}` : packetId;
  await store.putQueueOutbox(session.sessionId, outboxId, {
    createdAt: new Date().toISOString(),
    nativeWake: {
      sessionId: session.sessionId, hostId: session.hostId, turnId, runnerEpoch: runnerEpoch(session),
      sourceMessageId: trigger.messageId, prompt, model: payload.model, autoWakeModelRouting: payload.autoWakeModelRouting,
    },
  });
  if (!await recordSuperMasterDelivery(store, session, trigger, turnId, 'queue', {
    registerQueueActive: true, nativeWakeOutboxId: outboxId,
  })) {
    // On a definite veto remove only this claim's immutable packet, not a later attempt's.
    if (claimSuffix) await store.deleteQueueOutbox(session.sessionId, outboxId);
    throw new Error('Super Master lost its runner lease before activation.');
  }
  return outboxId;
}

async function recordSuperMasterDelivery(store, session, userMessage, turnId, deliveryMode, reasoningOrOpts = null) {
  const registerQueueActive = Boolean(reasoningOrOpts && typeof reasoningOrOpts === 'object' && reasoningOrOpts.registerQueueActive === true);
  const steerParentTurnId = reasoningOrOpts?.superMasterSteerParentTurnId;
  const reasoningRouting = reasoningOrOpts && typeof reasoningOrOpts === 'object'
    ? (reasoningOrOpts.policyMode || reasoningOrOpts.classifiedTier ? reasoningOrOpts : (reasoningOrOpts.reasoning || null))
    : null;
  const safeReasoning = reasoningRouting && typeof reasoningRouting === 'object'
    ? {
      policyMode: reasoningRouting.policyMode || '',
      selectedMode: reasoningRouting.selectedMode || '',
      isOneTurnOverride: Boolean(reasoningRouting.isOneTurnOverride),
      classifiedTier: reasoningRouting.classifiedTier || '',
      classifierReason: String(reasoningRouting.classifierReason || '').slice(0, 40),
      requestedEffort: reasoningRouting.requestedEffort || '',
    }
    : null;
  const { result } = await store.mutateSession(session.sessionId, (latest) => {
    const preparationOwner = reasoningOrOpts?.preparationOwner;
    if (!ownsRunnerLease(session, latest) || (preparationOwner
      && (latest.queueDispatch?.leaseOwner !== preparationOwner || latest.queueDispatch.turnId !== turnId))) {
      if (preparationOwner || reasoningOrOpts?.nativeWakeOutboxId) return { abort: true };
      throw new Error('Super Master lost its runner lease before activation.');
    }
    const handover = preparationOwner ? {} : deliveryPatch(latest, turnId, reasoningOrOpts?.handoverPhase);
    if (handover === null) return { abort: true };
    return { patch: {
      ...handover,
      runnerEpoch: runnerEpoch(session),
      activeRunner: { hostId: session.hostId, runnerEpoch: runnerEpoch(session) },
      ...(!userMessage.hidden ? { hostWatermarks: advanceHostWatermark(latest, session.hostId, userMessage) } : {}),
      lastSuperMasterHostId: session.hostId,
      ...(registerQueueActive ? { queueActiveTurns: {
        ...(latest.queueActiveTurns || {}),
        [turnId]: {
          ...latest.queueActiveTurns?.[turnId],
          hostId: session.hostId, createdAt: latest.queueActiveTurns?.[turnId]?.createdAt || new Date().toISOString(),
          ...(reasoningOrOpts.nativeWakeOutboxId ? { nativeWakeOutboxId: reasoningOrOpts.nativeWakeOutboxId } : {}),
        },
      } } : {}),
      superMasterActiveTurns: {
        ...(latest.superMasterActiveTurns || {}),
        [turnId]: {
          hostId: session.hostId, sourceMessageId: userMessage.messageId, runnerEpoch: runnerEpoch(session), startedAt: new Date().toISOString(),
          ...(reasoningOrOpts?.nativeWakeOutboxId ? { nativeWakeOutboxId: reasoningOrOpts.nativeWakeOutboxId } : {}),
          ...(safeReasoning ? { reasoning: safeReasoning } : {}),
          ...(deliveryMode === 'steer' && (steerParentTurnId || Object.keys(latest.superMasterActiveTurns || {}).length)
            ? { steerParentTurnId: steerParentTurnId || Object.keys(latest.superMasterActiveTurns)[0] } : {}),
        },
      },
    }, result: true };
  });
  return result;
}

module.exports = {
  withSuperMasterLease, loadSuperMasterActiveWorkOrders, postSuperMasterNotice, postNativeCompactionNotice,
  switchSuperMasterHost, eligibleSuperMasterHosts, failoverSuperMasterHost,
  archivedSuperMasterResponse, rejectArchivedSuperMasterSend, rolloverSuperMaster, resetSuperMaster, sanitizeCarriedQueueTurns, compactSuperMaster,
  checkpointPendingWakes, checkpointRetirement, retireCheckpointWakes,
  runnerTransitionPatch, prepareSuperMasterHandover, recordSuperMasterDelivery, recordNativeBackgroundWakeDelivery,
};
