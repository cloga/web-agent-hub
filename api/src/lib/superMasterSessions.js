'use strict';

const crypto = require('node:crypto');
const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { buildEnvelope, EVENT_TYPES, EXECUTION_MODES, hostGroup, sanitizeId, sessionGroup } = require('./protocol');
const { sanitizePageContext } = require('./pageContext');
const { sendToGroup } = require('./webPubSub');
const {
  buildSuperMasterHandoverContext, buildSuperMasterRolloverSummary, buildCompactCheckpoint, contextPressure, runnerEpoch, MAX_RUNNER_EPOCH,
  isOrdinarySuperMaster, isNativeContextBootstrap, shouldDeferNativeBackgroundCheckpoint,
  advanceHostWatermark, unfinishedSuperMasterMessages, selectSuperMasterHost,
} = require('./superMaster');
const { SUPER_MASTER_REASONING_EFFORTS } = require('./superMasterReasoning');
const { classifyWorkOrder } = require('./workOrderInbox');
const { roomSweepSignal, roomSweepRemainingMs, withRoomSweepCleanup } = require('./roomSweepDeadline');

async function withSuperMasterLease(store, sessionId, action, { waitMs = 0 } = {}) {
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
        return { patch: { superMasterLease: { token, expiresAt: Date.now() + leaseTtlMs } }, result: true };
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

async function loadSuperMasterActiveWorkOrders(store, member, nodeMap) {
  const owners = (await store.listSessionsForMember(member.memberId, true)).filter((s) => (
    (s.kind === 'room' || s.isSuperMaster) && !s.hidden && s.sessionRole !== 'super_master_verifier'
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
  ));
  const lists = await Promise.all(owners.map(async (owner) => (
    (await store.listWorkOrders(owner.sessionId, 200, { includeAll: true }))
      .filter((order) => {
        const targets = order.targetHostIds || Object.keys(order.nodes || {});
        return targets.every((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null))
          && (classifyWorkOrder(order) !== 'completed_digest'
            || (order.status === 'completed' && !order.verificationStatus));
      }).map((order) => ({ ...order, roomId: owner.sessionId }))
  )));
  return lists.flat();
}

async function postSuperMasterNotice(store, session, content, metadata = {}) {
  const message = await store.appendMessage(session.sessionId, {
    role: 'system', content, senderType: 'system', senderName: '系统提示', ...metadata,
  });
  const delivery = await sendToGroup({
    group: sessionGroup(session.sessionId),
    message: buildEnvelope('session.message', { message }, { sessionId: session.sessionId }),
  }).catch((error) => ({ sent: false, error: error.message }));
  if (!delivery.sent && delivery.reason !== 'pubsub_not_configured') {
    console.warn('[super-master] Notice persisted; realtime delivery unavailable', delivery.status || delivery.error);
  }
  return message;
}

async function runnerTransitionPatch(store, session, target, member, nodeMap, messages, activeWorkOrders) {
  const epoch = runnerEpoch(session) + 1;
  if (epoch > MAX_RUNNER_EPOCH) throw new Error('Runner epoch limit reached; cannot safely reuse a context.');
  activeWorkOrders ??= await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
  const adapterType = target.adapterType || nodeMap.get(target.hostId)?.adapterType;
  return {
    runnerEpoch: epoch,
    activeRunner: { hostId: target.hostId, runnerEpoch: epoch },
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

async function switchSuperMasterHost(store, session, target, member, nodeMap) {
  const messages = (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  const transition = await runnerTransitionPatch(store, session, target, member, nodeMap, messages);
  const pending = unfinishedSuperMasterMessages(messages);
  const oldHostId = session.hostId;
  await store.deletePendingTurnsForSession(oldHostId, session.sessionId);
  const { session: updated, result: retiredInfo } = await store.mutateSession(session.sessionId, (latest) => {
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
    const expiredDispatch = Boolean(latest.queueDispatch && Date.parse(latest.queueDispatch.leaseExpiresAt) <= Date.now());
    return {
      patch: {
        ...transition,
        hostId: target.hostId, agentType: target.adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
        dshSessionId: '', workspaceId: '', workspaceTitle: '', workspacePath: '',
        lastSuperMasterHostId: latest.lastSuperMasterHostId || prevHostId,
        superMasterHostEpoch: (latest.superMasterHostEpoch || 0) + 1,
        superMasterRetiredTurns: [
          ...(latest.superMasterRetiredTurns || []),
          ...retiredIds.map((turnId) => ({ hostId: prevHostId, turnId })),
        ].slice(-50),
        superMasterActiveTurns: {},
        queueActiveTurns: nextQueueActiveTurns,
        queueOutbox: nextQueueOutbox,
        ...(expiredDispatch ? { queueDispatch: null } : {}),
        hostWatermarks,
      },
      result: { prevHostId, retiredIds, droppedOutboxIds, foreignHostIds: [...foreignHostIds] },
    };
  });
  const retired = retiredInfo || { prevHostId: oldHostId, retiredIds: [], droppedOutboxIds: [], foreignHostIds: [oldHostId] };
  for (const foreignHostId of retired.foreignHostIds) {
    if (foreignHostId && foreignHostId !== oldHostId && foreignHostId !== target.hostId) {
      await store.deletePendingTurnsForSession(foreignHostId, session.sessionId).catch(() => {});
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
  return [...hostMap.values()].filter((h) => canMemberAccessAgentNode(member, h.hostId, nodeMap.get(h.hostId) || null))
    .map((h) => ({
      ...nodeMap.get(h.hostId), ...h,
      online: Boolean(h.lastSeenAt && Date.now() - Date.parse(h.lastSeenAt) < 90000),
    }));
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

async function failoverSuperMasterHost(store, session, member, hostMap, nodeMap, { reason = '' } = {}) {
  const hosts = eligibleSuperMasterHosts(member, hostMap, nodeMap);
  const target = selectSuperMasterHost(hosts, [session.hostId]);
  const reasonLabel = formatFailoverReason(reason);
  const reasonSuffix = reasonLabel ? `（${reasonLabel}）` : '';
  if (!target) return { session, notice: await postSuperMasterNotice(store, session,
    `当前宿主暂不可达${reasonSuffix}，暂无健康在线的备用 copilot-cli 节点；指令已保存，等待宿主恢复或手动切换后接力。`) };
  const updated = await switchSuperMasterHost(store, session, target, member, nodeMap);
  return { session: updated, notice: await postSuperMasterNotice(store, updated,
    `主宿主暂不可达${reasonSuffix}，已自动切换至 ${target.displayName || target.hostId}，携带上下文接力。`) };
}

async function rolloverSuperMaster(store, session, member, nodeMap, hostMap) {
  const authorized = (next) => next && next.memberId === member.memberId && next.isSuperMaster
    && !next.hidden && next.sessionRole !== 'super_master_verifier'
    && canMemberAccessSession(member, next, nodeMap.get(next.hostId) || null, nodeMap);
  const successorId = session.nextSessionId || session.rolloverTargetId;
  if (successorId) {
    const successor = await store.getSession(successorId);
    if (successor && !authorized(successor)) return { status: 403, jsonBody: { error: 'Forbidden successor session.' } };
  }
  if (successorId || session.archivedAt) return { status: 409, jsonBody: {
    error: 'This historical phase is archived. Open the existing current Super Master; no new session was created.',
    code: 'SUPER_MASTER_ARCHIVED', sessionId: session.sessionId, nextSessionId: successorId || '',
  } };
  return compactSuperMaster(store, session, member, nodeMap, hostMap);
}

function sanitizeCarriedQueueTurns(items, targetSessionId = '', fallbackMemberId = '') {
  if (!Array.isArray(items) || !items.length) return [];
  const { MAX_QUEUE_ITEMS, MAX_QUEUE_CHARS } = require('./sessionQueue');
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
    const executionMode = typeof raw.executionMode === 'string' && EXECUTION_MODES.includes(raw.executionMode)
      ? raw.executionMode : '';
    const rawEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '';
    const reasoningEffort = rawEffort && SUPER_MASTER_REASONING_EFFORTS.includes(rawEffort) ? rawEffort : '';
    const candidate = {
      id,
      ...(safeTargetId ? { sessionId: safeTargetId } : {}),
      prompt,
      attachments,
      replyTo: null,
      model: String(raw.model || '').slice(0, 100),
      ...(pageContext ? { pageContext } : {}),
      ...(executionMode ? { executionMode } : {}),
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

  let summary = '';
  if (!existingSuccessorId) {
    const page = await store.listMessagePage(session.sessionId, { limit: 80 });
    const activeWorkOrders = await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
    summary = buildSuperMasterRolloverSummary({ session, messages: page.messages, activeWorkOrders });
  }

  // Derive carried turns and retired turn/outbox state atomically inside the CAS
  // so concurrent queue edits/deletes/appends during the async summary reads are never lost or resurrected.
  const result = await store.rolloverSuperMasterSession(session.sessionId, summary, {
    force: true,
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
  automatic = false, background = false, preparationOwner = '', messages, activeWorkOrders,
} = {}) {
  messages ||= (await store.listMessagePage(session.sessionId, { limit: 80 })).messages;
  const host = hostMap.get(session.hostId);
  const nativeSession = (host?.workspaceTree || []).flatMap((ws) => ws.sessions || [])
    .find((s) => [session.dshSessionId, session.sessionId].filter(Boolean).includes(s.sessionId));
  const failedChildren = Object.entries(session.superMasterActiveTurns || {})
    .filter(([, turn]) => turn.parentFailedAt && Date.parse(host?.lastSeenAt) > Date.parse(turn.parentFailedAt));
  if (nativeSession && nativeSession.busy === false && host.busy === false
    && host.activeTurnsCount === 0 && failedChildren.length) {
    const queued = new Set((await store.listPendingTurns(session.hostId, { limit: 50, sessionId: session.sessionId })).map((turn) => turn.turnId));
    const reconciledIds = failedChildren.map(([id]) => id).filter((id) => !queued.has(id));
    if (reconciledIds.length) {
      const { session: cleaned } = await store.mutateSession(session.sessionId, (latest) => {
        const active = { ...(latest.superMasterActiveTurns || {}) };
        const queueActive = { ...(latest.queueActiveTurns || {}) };
        let activeChanged = false;
        let queueActiveChanged = false;
        for (const id of reconciledIds) {
          if (active[id]?.parentFailedAt) {
            delete active[id];
            activeChanged = true;
          }
          if (queueActive[id]) {
            delete queueActive[id];
            queueActiveChanged = true;
          }
        }
        if (!activeChanged && !queueActiveChanged) return { abort: true };
        return {
          patch: {
            ...(activeChanged ? { superMasterActiveTurns: active } : {}),
            ...(queueActiveChanged ? { queueActiveTurns: queueActive } : {}),
          },
        };
      });
      if (cleaned) session = cleaned;
    }
  }
  const nativeBusy = (host?.workspaceTree || []).some((ws) => (ws.sessions || [])
    .some((s) => s.busy && [session.dshSessionId, session.sessionId].includes(s.sessionId)));
  const pendingTurns = (await store.listPendingTurns(session.hostId, { limit: 1, sessionId: session.sessionId })).length > 0;
  const unsettledTurns = Object.entries(session.queueActiveTurns || {})
    .some(([, turn]) => (background ? true : !turn?.cancelRequestedAt));
  const hasOutbox = (session.queueOutbox || []).length > 0;
  const liveForeignDispatch = Boolean(
    session.queueDispatch
    && (!preparationOwner || session.queueDispatch.leaseOwner !== preparationOwner)
    && Date.parse(session.queueDispatch.leaseExpiresAt) > Date.now(),
  );
  if (Object.keys(session.superMasterActiveTurns || {}).length || nativeBusy || pendingTurns
    || unsettledTurns || hasOutbox || liveForeignDispatch) {
    return automatic ? { session } : { status: 409, jsonBody: {
      error: '当前仍有执行中的轮次，请完成或停止后再压缩上下文；若会话已卡住可使用「重置并交接新会话」。',
      code: 'SUPER_MASTER_TURN_ACTIVE',
    } };
  }
  const bootstrapping = isNativeContextBootstrap(session);
  const needsCheckpoint = isOrdinarySuperMaster(session) && session.nativeContextNeedsCheckpoint;
  // Give an empty replacement one turn to bind before reverting to legacy pressure.
  const awaitingFirstCloseout = bootstrapping && !Object.values(session.superMasterCompletedTurns || {})
    .some((turn) => turn.hostId === session.hostId && turn.runnerEpoch === runnerEpoch(session));
  const nativeContext = isOrdinarySuperMaster(session) && (Boolean(session.nativeContextSessionId) || awaitingFirstCloseout)
    && host?.adapterType === 'copilot-cli' && host.controlPlane?.sdkAvailable === true;
  if (automatic && needsCheckpoint && background && shouldDeferNativeBackgroundCheckpoint(session)) return { session };
  if (automatic && !needsCheckpoint && !contextPressure(session, messages, { nativeContext })) return { session };
  const updated = await store.updateSession(session.sessionId, {
    ...await runnerTransitionPatch(store, session, session, member, nodeMap, messages, activeWorkOrders),
  });
  const notice = `已原地压缩上下文 · 第 ${updated.runnerEpoch} 轮，历史消息与队列完整保留`;
  const message = await postSuperMasterNotice(store, updated, notice, { compactMeta: { runnerEpoch: updated.runnerEpoch } });
  return { session: updated, message, status: 201, jsonBody: {
    session: updated, sessionId: session.sessionId, previousSession: session, compacted: true,
    runnerEpoch: updated.runnerEpoch, notice, message,
  } };
}

async function prepareSuperMasterHandover(store, session, member, nodeMap, messages, { deferredRooms, activeWorkOrders } = {}) {
  if (!buildSuperMasterHandoverContext({ session, targetHostId: session.hostId, messages })) return '';
  const note = !activeWorkOrders ? '' : deferredRooms?.size
    ? '工单摘要未包含暂缓巡检的房间，仅列出本批跟进工单，请按需查询。\n'
    : '工单摘要仅列出本批跟进工单，请按需查询。\n';
  activeWorkOrders ??= await loadSuperMasterActiveWorkOrders(store, member, nodeMap);
  return note + buildSuperMasterHandoverContext({
    session, targetHostId: session.hostId, messages, activeWorkOrders, maxChars: 24 * 1024 - note.length,
  });
}

async function recordSuperMasterDelivery(store, session, userMessage, turnId, deliveryMode, reasoningOrOpts = null) {
  const registerQueueActive = Boolean(reasoningOrOpts && typeof reasoningOrOpts === 'object' && reasoningOrOpts.registerQueueActive === true);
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
  await store.mutateSession(session.sessionId, (latest) => ({
    patch: {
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
          ...(safeReasoning ? { reasoning: safeReasoning } : {}),
          ...(deliveryMode === 'steer' && Object.keys(latest.superMasterActiveTurns || {}).length
            ? { steerParentTurnId: Object.keys(latest.superMasterActiveTurns)[0] } : {}),
        },
      },
    },
  }));
}

module.exports = {
  withSuperMasterLease, loadSuperMasterActiveWorkOrders, postSuperMasterNotice,
  switchSuperMasterHost, eligibleSuperMasterHosts, failoverSuperMasterHost,
  rolloverSuperMaster, resetSuperMaster, sanitizeCarriedQueueTurns, compactSuperMaster,
  runnerTransitionPatch, prepareSuperMasterHandover, recordSuperMasterDelivery,
};
