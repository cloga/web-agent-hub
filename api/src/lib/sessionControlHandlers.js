'use strict';

const { voiceResponseForViewer } = require('./sessionVoicePrivacy');
const crypto = require('node:crypto');
const { isHostOnline } = require('./hostCapacity');
const {
  activeProjectForLead,
  enableShareIfNotCoordinator,
  isProjectCoordinator,
} = require('./projects');
const { isPlainObject } = require('./pageContext');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('./auth');
const { authorizeDeviceGatewaySessionAccess } = require('./deviceGatewayAuth');
const { isRelayOnlySnapshot } = require('./cloudAgentSanitizers');
const { deriveWebAuthnContext } = require('./webauthn');
const {
  EVENT_TYPES,
  ROUTED_FOLLOWUP_ROLE,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
} = require('./protocol');
const { isOrdinarySuperMaster } = require('./superMaster');
const {
  withSuperMasterLease,
  archivedSuperMasterResponse,
  rolloverSuperMaster,
  resetSuperMaster,
  compactSuperMaster,
} = require('./superMasterSessions');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const {
  getRoomHostIds,
  normalizeGitRepoSpec,
  resolveParticipantHostId,
  summarizeBatchState,
} = require('./groupChat');
const { getStore } = require('./store');
const { pendingTurnDigest } = require('./storeShared');
const { sendToGroup, sendToUser } = require('./webPubSub');
const { isPrimaryPhase } = require('./superMasterHandover');
const { loadNodeAndHostMaps } = require('./roomParticipants');

async function handleStopSession(request, { superMasterLease = false, stopBody } = {}) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const store = getStore();
  let member = authenticateMemberRequest(request);
  let hostAuth = member ? null : await authenticateHostRequestAsync(request, store);
  if (!member && !hostAuth) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };

  let body = stopBody;
  if (!body) {
    try { body = await request.json(); } catch { body = null; }
    body ||= {};
  }
  const voiceStop = body.reason === 'voice_barge_in';
  const cancelReason = body.reason === 'continuation_merge' ? 'continuation_merge' : '';
  const requestedTurnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
  const scopedTurnId = voiceStop || cancelReason ? sanitizeId(requestedTurnId) : '';
  const validScope = scopedTurnId && scopedTurnId === requestedTurnId;

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const memberAllowed = member && canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap);
  if (!memberAllowed && !hostAuth && validScope) {
    hostAuth = await authenticateHostRequestAsync(request, store);
  }
  if (hostAuth) {
    const deviceAuth = await authorizeDeviceGatewaySessionAccess(store, hostAuth, session, { nodeMap });
    if (!deviceAuth) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
    member = deviceAuth.member;
  } else if (!memberAllowed) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  if ((voiceStop || cancelReason) && !validScope) {
    return { status: 400, jsonBody: { error: 'Voice stop requires a valid turnId.' } };
  }
  const projectLead = isProjectCoordinator(session);
  if (projectLead && !await activeProjectForLead(store, session)) {
    return { status: 409, jsonBody: { error: 'This Project Lead phase is read-only.', code: 'PROJECT_SESSION_UNAVAILABLE' } };
  }
  if ((projectLead || (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE)) && !superMasterLease) {
    return withSuperMasterLease(store, sessionId, () => handleStopSession(request, { superMasterLease: true, stopBody: body }));
  }

  const { result: queueTurns } = await store.mutateSession(sessionId, (latest) => {
    const active = latest.queueActiveTurns || {};
    const preparing = latest.queueDispatch;
    if (!Object.keys(active).length && !preparing) return { abort: true, result: {} };
    const cancelRequestedAt = new Date().toISOString();
    const isForeign = (entryHostId) => latest.kind !== 'room' && Boolean(latest.hostId) && entryHostId !== latest.hostId;
    const nextQueueActiveTurns = Object.create(null);
    const matchedTurns = Object.create(null);
    for (const [id, turn] of Object.entries(active)) {
      if (scopedTurnId && (id !== scopedTurnId || isForeign(turn?.hostId))) {
        nextQueueActiveTurns[id] = turn;
        continue;
      }
      if (isForeign(turn?.hostId)) continue;
      const nextTurn = {
        ...turn,
        cancelRequestedAt: turn.cancelRequestedAt || cancelRequestedAt,
        ...(cancelReason ? { cancelReason: turn.cancelReason || cancelReason } : {}),
      };
      nextQueueActiveTurns[id] = nextTurn;
      matchedTurns[id] = nextTurn;
    }
    const cancelPreparing = Boolean(preparing && (!scopedTurnId || preparing.turnId === scopedTurnId));
    const nextQueueOutbox = (latest.queueOutbox || [])
      .filter((entry) => scopedTurnId || !isForeign(entry?.hostId))
      .map((entry) => {
        const match = matchedTurns[entry.turnId];
        return match && match.hostId === entry.hostId ? { ...entry, deniedAt: entry.deniedAt || cancelRequestedAt } : entry;
      });
    if (scopedTurnId && !Object.keys(matchedTurns).length && !cancelPreparing) {
      return { abort: true, result: {} };
    }
    // A granted escalation still belongs to the stopped turn, unlike the user's queued messages.
    const queued = latest.queuedTurns || [];
    const remaining = queued.filter(item => !(cancelPreparing && item.id === preparing.itemId)
      && !(item.escalatedOnce && matchedTurns[item.escalationSourceTurnId]));
    return {
      patch: {
        ...(remaining.length !== queued.length ? {
          queuedTurns: remaining, queueVersion: Number(latest.queueVersion || 0) + 1,
        } : {}),
        ...(cancelPreparing ? {
          queueDispatch: null,
          queueError: 'Preparing command cancelled by Stop.',
        } : {}),
        queueActiveTurns: nextQueueActiveTurns,
        queueOutbox: nextQueueOutbox,
      },
      result: matchedTurns,
    };
  });
  let activeMap = {};
  if (session.kind === 'room' && !scopedTurnId) {
    const { result } = await store.mutateSession(sessionId, (latest) => {
      const c = latest.activeHopChain;
      const nowIso = new Date().toISOString();
      if (!c) {
        return {
          patch: {
            activeHopChain: {
              stopped: true,
              phase: 'done',
              activeTurns: {},
              updatedAt: nowIso,
            },
          },
          result: { prevActive: {}, batchSummary: null },
        };
      }
      const prevActive = (c.activeTurns && typeof c.activeTurns === 'object') ? { ...c.activeTurns } : {};
      let nextBatch = c.activeBatch || null;
      if (nextBatch && nextBatch.tasks) {
        const nextTasks = { ...nextBatch.tasks };
        for (const [tid, task] of Object.entries(nextTasks)) {
          if (task && task.status === 'pending') {
            nextTasks[tid] = { ...task, status: 'cancelled', completedAt: nowIso };
          }
        }
        nextBatch = { ...nextBatch, tasks: nextTasks, summaryTriggered: true };
      }
      return {
        patch: {
          activeHopChain: {
            ...c,
            stopped: true,
            phase: 'done',
            activeTurns: {},
            ...(nextBatch ? { activeBatch: nextBatch } : {}),
            updatedAt: nowIso,
          },
        },
        result: { prevActive, batchSummary: nextBatch ? summarizeBatchState(nextBatch) : null },
      };
    });
    if (result && result.prevActive) activeMap = result.prevActive;
    if (result && result.batchSummary) {
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: result.batchSummary, phase: 'done', stopped: true },
          { sessionId },
        ),
      }).catch(() => {});
    }
  }

  const cancelled = [];
  if (!scopedTurnId && (projectLead || (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE))) {
    activeMap = Object.fromEntries(Object.entries(session.superMasterActiveTurns || {}).map(([id, turn]) => [id, turn.hostId]));
    await store.updateSession(sessionId, { superMasterActiveTurns: {} });
  }
  const extraTurns = !hostAuth && !scopedTurnId && Array.isArray(body.turns) ? body.turns : [];
  const pairs = new Map();
  for (const [turnId, turn] of Object.entries(queueTurns || {})) {
    pairs.set(`${turn.hostId}:${turnId}`, { hostId: turn.hostId, turnId });
  }
  if (scopedTurnId && pairs.size === 0 && session.kind !== 'room'
    && isRelayOnlySnapshot(session, hostMap.get(session.hostId), nodeMap.get(session.hostId))) {
    const directHostId = sanitizeId(session.hostId);
    if (directHostId) pairs.set(`${directHostId}:${scopedTurnId}`, { hostId: directHostId, turnId: scopedTurnId, relayScoped: true });
  }
  for (const [tId, pid] of Object.entries(activeMap)) {
    const hId = session.kind === 'room'
      ? resolveParticipantHostId(pid, session.participantConfigs)
      : sanitizeId(pid);
    if (tId && hId) pairs.set(`${hId}:${tId}`, { hostId: hId, turnId: tId });
  }
  for (const item of extraTurns) {
    if (item && item.hostId && item.turnId) {
      if (projectLead && (item.hostId !== session.hostId || (!queueTurns?.[item.turnId] && !activeMap[item.turnId]))) continue;
      const hId = session.kind === 'room'
        ? resolveParticipantHostId(item.hostId, session.participantConfigs)
        : sanitizeId(item.hostId);
      pairs.set(`${hId}:${item.turnId}`, {
        hostId: hId,
        turnId: String(item.turnId),
      });
    }
  }

  if (scopedTurnId) {
    if (typeof store.ackPendingTurn === 'function') {
      // A relay-only fallback is a signal to the runner, not proof of pending delivery ownership.
      for (const [turnId, { hostId }] of Object.entries(queueTurns || {})) {
        if (!hostId || !turnId) continue;
        try {
          const pending = await store.getPendingTurn(hostId, turnId);
          if (pending?.sessionId === sessionId) {
            await store.ackPendingTurn(hostId, turnId, { expectedDigest: pendingTurnDigest(pending) });
          }
        } catch (error) {
          console.warn('[sessions] Scoped stop pending cleanup deferred.', sessionId, hostId, error.message);
        }
      }
    }
  } else if (typeof store.deletePendingTurnsForSession === 'function') {
    const stopHostIds = new Set();
    if (session.hostId) stopHostIds.add(sanitizeId(session.hostId));
    for (const { hostId } of pairs.values()) {
      if (hostId) stopHostIds.add(sanitizeId(hostId));
    }
    if (session.kind === 'room' && Array.isArray(session.participants)) {
      for (const pid of session.participants) {
        const hId = resolveParticipantHostId(pid, session.participantConfigs);
        if (hId) stopHostIds.add(sanitizeId(hId));
      }
    }
    for (const hId of stopHostIds) {
      if (!hId) continue;
      try {
        await store.deletePendingTurnsForSession(hId, sessionId);
      } catch (error) {
        // Cancellation is already recorded. Pending cleanup cannot prevent signaling running turns.
        console.warn('[sessions] Stop pending cleanup deferred.', sessionId, hId, error.message);
      }
    }
  }

  const cancelPayload = voiceStop ? { reason: 'voice_barge_in' } : (cancelReason ? { reason: cancelReason } : {});
  for (const { hostId, turnId, relayScoped } of pairs.values()) {
    if (!hostId || !turnId) continue;
    const target = { sessionId, turnId, hostId };
    const delivery = await (relayScoped
      ? sendToUser({ userId: hostGroup(hostId), message: buildEnvelope(EVENT_TYPES.TURN_CANCEL_SCOPED, cancelPayload, target) })
      : sendToGroup({ group: hostGroup(hostId), message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, cancelPayload, target) })
    ).catch(() => null);
    if (voiceStop && !delivery?.sent) {
      return { status: 503, jsonBody: { error: 'Voice stop could not reach the host.', code: 'VOICE_STOP_UNDELIVERED' } };
    }
    cancelled.push({ hostId, turnId });
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { stopped: true, sessionId, cancelled },
  };
}

async function handleSuperMasterPhaseAction(request, { compact = false } = {}) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  let body;
  try { body = await request.json(); } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body) || !sanitizeId(body.sessionId)) {
    return { status: 400, jsonBody: { error: 'Supply the Super Master sessionId.' } };
  }
  const store = getStore();
  const session = await store.getSession(sanitizeId(body.sessionId));
  if (!session) return { status: 404, jsonBody: { error: 'Session not found.' } };
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (session.memberId !== member.memberId
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  if (!isPrimaryPhase(session)) {
    return { status: 400, jsonBody: { error: 'Only a primary Super Master can open a new phase.' } };
  }
  const response = await withSuperMasterLease(store, session.sessionId, async (latest) => {
    if (latest.memberId !== member.memberId || !isPrimaryPhase(latest)
      || !canMemberAccessSession(member, latest, nodeMap.get(latest.hostId) || null, nodeMap)) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
    if (!compact) return rolloverSuperMaster(store, latest, member, nodeMap, hostMap);
    if (latest.archivedAt || latest.rolloverTargetId) return archivedSuperMasterResponse(latest);
    return compactSuperMaster(store, latest, member, nodeMap, hostMap);
  });
  return voiceResponseForViewer(member, response);
}

const handleSuperMasterRollover = (request) => handleSuperMasterPhaseAction(request);
const handleSuperMasterCompact = (request) => handleSuperMasterPhaseAction(request, { compact: true });

async function handleSuperMasterReset(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  let body;
  try { body = await request.json(); } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body) || !sanitizeId(body.sessionId)) {
    return { status: 400, jsonBody: { error: 'Supply the Super Master sessionId.' } };
  }
  if (body.carryQueue !== undefined && typeof body.carryQueue !== 'boolean') {
    return { status: 400, jsonBody: { error: 'carryQueue must be a boolean when provided.' } };
  }
  const carryQueue = body.carryQueue !== false;
  const store = getStore();
  const session = await store.getSession(sanitizeId(body.sessionId));
  if (!session) return { status: 404, jsonBody: { error: 'Session not found.' } };
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (session.memberId !== member.memberId
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  if (!isOrdinarySuperMaster(session) || session.kind === 'room' || session.workOrderId || session.targetWorkOrderId) {
    return { status: 400, jsonBody: { error: 'Only a primary Super Master can be reset.' } };
  }
  const result = await withSuperMasterLease(store, session.sessionId, async (latest) => {
    if (latest.memberId !== member.memberId
      || !canMemberAccessSession(member, latest, nodeMap.get(latest.hostId) || null, nodeMap)) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
    return resetSuperMaster(store, latest, member, nodeMap, hostMap, { carryQueue });
  }, { waitMs: 5000 });
  if (result.status !== 201 || !result.jsonBody?.session?.sessionId) {
    return result;
  }
  const sessionQueue = require('../functions/sessionQueue');
  const { queueSnapshot } = require('./sessionQueue');
  if (result.jsonBody.previousSession) {
    await sessionQueue.broadcastSessionQueue(result.jsonBody.previousSession).catch(() => {});
  }
  await sessionQueue.broadcastSessionQueue(result.jsonBody.session).catch(() => {});
  if (result.jsonBody.carriedQueueCount > 0) {
    try {
      await sessionQueue.drainSessionQueue(store, result.jsonBody.session.sessionId);
    } catch (error) {
      console.warn('[super-master] Carried queue drain after reset deferred for heartbeat recovery:', result.jsonBody.session.sessionId, error.message);
    }
  }
  const refreshed = (await store.getSession(result.jsonBody.session.sessionId)) || result.jsonBody.session;
  return voiceResponseForViewer(member, {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ...result.jsonBody,
      session: refreshed,
      queue: queueSnapshot(refreshed),
    },
  });
}

async function handleDeleteSession(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
  const { nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  await store.deleteSession(sessionId);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { deleted: true, sessionId },
  };
}

async function handleCreateShare(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }
  const targetHost = hostMap.get(session.hostId) || null;
  const targetNode = nodeMap.get(session.hostId) || null;
  if (session.relayOnly === true || targetHost?.capabilities?.relayOnly === true || targetNode?.capabilities?.relayOnly === true) {
    return {
      status: 403,
      jsonBody: {
        error: 'Relay-only sessions cannot create cloud share links.',
        code: 'RELAY_ONLY_NO_CLOUD_STORAGE',
      },
    };
  }

  const shareError = await enableShareIfNotCoordinator(store, sessionId);
  if (shareError) return shareError;

  const { origin } = deriveWebAuthnContext(request);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      sessionId,
      shared: true,
      shareUrl: `${origin}/?session=${encodeURIComponent(sessionId)}`,
    },
  };
}

async function handleInitRoomRepo(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (session.kind !== 'room') {
    return { status: 400, jsonBody: { error: '仅群聊讨论室支持仓库初始化。' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  if (body.confirm !== true) {
    return { status: 400, jsonBody: { error: '必须由用户明确确认（confirm: true）才能触发宿主机克隆。' } };
  }

  const hostId = sanitizeId(body.hostId);
  const roomHostIds = getRoomHostIds(session);
  if (!hostId || !roomHostIds.includes(hostId)) {
    return { status: 400, jsonBody: { error: '目标节点不在当前群聊中。' } };
  }
  if (!canMemberAccessAgentNode(member, hostId, nodeMap.get(hostId) || null)) {
    return { status: 403, jsonBody: { error: '无权操作该宿主机节点。' } };
  }
  const host = hostMap.get(hostId);
  if (!isHostOnline(host)) {
    return { status: 409, jsonBody: { error: '目标节点当前离线，无法执行克隆初始化。' } };
  }

  const targetType = body.targetType === 'toolkit' ? 'toolkit' : 'project';
  let repoSpec = null;
  let toolkitId = '';
  if (targetType === 'toolkit') {
    const tkList = Array.isArray(session.toolkits) ? session.toolkits : [];
    const reqId = String(body.toolkitId || '').trim().toLowerCase();
    const matchedTk = tkList.find((t) => t && (t.id === reqId || (body.repo && t.repo === String(body.repo).trim().toLowerCase())));
    if (matchedTk) {
      repoSpec = normalizeGitRepoSpec(matchedTk);
      toolkitId = matchedTk.id;
    } else if (body.repo) {
      try {
        repoSpec = normalizeGitRepoSpec(body.repo);
        toolkitId = reqId || repoSpec.repo.split('/').pop();
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '工具箱仓库地址无效。' } };
      }
    } else {
      return { status: 400, jsonBody: { error: '未找到要初始化的工具箱仓库。' } };
    }
  } else if (body.repo) {
    try {
      repoSpec = normalizeGitRepoSpec(body.repo);
    } catch (err) {
      return { status: 400, jsonBody: { error: err.message || '项目仓库地址无效。' } };
    }
  } else if (session.projectRepo && session.projectRepo.repo) {
    repoSpec = normalizeGitRepoSpec(session.projectRepo);
  } else {
    return { status: 400, jsonBody: { error: '当前群聊未绑定项目仓库。' } };
  }

  const requestId = `ri_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const envelope = buildEnvelope(
    EVENT_TYPES.REPO_INIT,
    {
      requestId,
      confirm: true,
      targetType,
      ...(toolkitId ? { toolkitId } : {}),
      repo: repoSpec.repo,
      url: repoSpec.url,
      ...(repoSpec.ref ? { ref: repoSpec.ref } : {}),
      requestedBy: {
        memberId: member.memberId,
        displayName: member.displayName || member.memberId,
      },
    },
    {
      sessionId,
      hostId,
      sessionGroup: sessionGroup(sessionId),
    },
  );

  const dispatch = await sendToGroup({ group: hostGroup(hostId), message: envelope });
  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      requestId,
      hostId,
      targetType,
      ...(toolkitId ? { toolkitId } : {}),
      repo: repoSpec.repo,
      url: repoSpec.url,
      ...(repoSpec.ref ? { ref: repoSpec.ref } : {}),
      dispatched: Boolean(dispatch && dispatch.sent),
    },
  };
}

module.exports = {
  handleStopSession,
  handleSuperMasterRollover,
  handleSuperMasterCompact,
  handleSuperMasterReset,
  handleDeleteSession,
  handleCreateShare,
  handleInitRoomRepo,
};
