'use strict';

const { persistExecutionReceipt } = require('../lib/workOrderAppendLifecycle');
const { isHostExecutionHealthy, isHostOnline } = require('../lib/hostCapacity');
const { classifyTrustedDeliveryState } = require('../lib/criticAcceptance');

const crypto = require('node:crypto');
const { redact, prepareRunawayTurnRecorder } = require('../lib/anomalyInbox');
const { app } = require('@azure/functions');
const { loadSuperMasterMemoryBlock } = require('../lib/superMasterMemory');
const {
  parseChatPreferenceEdits,
  applyChatPreferenceEdits,
  mergeComputeSelection,
  supportsComputeSelection,
  computeConflictMeta,
  resolveDirectChatReasoning,
} = require('../lib/chatPreferences');
const {
  isPlainObject,
  sanitizePageContext,
  buildPromptWithPageContext,
  stripPageContextFromHistory,
} = require('../lib/pageContext');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberDispatchHost,
  canMemberAccessSession,
  loadMembers,
} = require('../lib/auth');
const { deriveWebAuthnContext } = require('../lib/webauthn');
const {
  EVENT_TYPES,
  EXECUTION_MODES,
  ROUTED_FOLLOWUP_ROLE,
  ROLES,
  buildEnvelope,
  hostGroup,
  resolveDefaultExecutionMode,
  sanitizeId,
  sessionGroup,
} = require('../lib/protocol');
const {
  DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY,
  buildSuperMasterSystemPrompt,
  resolveSuperMasterTurnEffort,
  resolveSuperMasterEffectiveModel,
  superMasterRunnerPayload,
  advanceHostWatermark,
  runnerEpoch,
  isOrdinarySuperMaster,
  isInteractiveSuperMasterSession,
  selectSuperMasterHost,
  isBackgroundWake,
  resolveReadonlyCapability,
} = require('../lib/superMaster');
const {
  withSuperMasterLease, switchSuperMasterHost, eligibleSuperMasterHosts, failoverSuperMasterHost,
  archivedSuperMasterResponse, rolloverSuperMaster, resetSuperMaster, compactSuperMaster, prepareSuperMasterHandover,
  recordSuperMasterDelivery,
} = require('../lib/superMasterSessions');
const { loadSuperMasterPolicy } = require('../lib/superMasterVerificationHandlers');
const {
  SUPER_MASTER_REASONING_EFFORTS,
  resolveSuperMasterTurnReasoning,
  applyComputeReasoningFloor,
  buildMessageReasoningMeta,
} = require('../lib/superMasterReasoning');
const { sanitizeToolEvents } = require('../lib/toolTelemetry');
const { VERIFIER_ROLE, reconcileVerificationRun } = require('../lib/superMasterVerifier');
const { isFollowupWakeMessage, reconcileFollowupTurnCompleted } = require('../lib/workOrderFollowup');
const {
  MAX_ALL_FANOUT,
  advanceParticipantReadCursor,
  buildGroupChatContext,
  clampMaxHops,
  clampMaxParallelWorkers,
  DEFAULT_MAX_HOPS,
  DEFAULT_MAX_PARALLEL_WORKERS,
  computeMaxTotalTurns,
  getParticipantReadCursor,
  getRoomHostIds,
  normalizeGitRepoSpec,
  normalizeLeadHostId,
  normalizeParticipantConfigs,
  normalizeParticipants,
  normalizeToolkits,
  resolveBatchTimeoutMs,
  resolveInitialRoomTargets,
  resolveLeadWorkerTargets,
  resolveNextHandoffTarget,
  resolveParticipantHostId,
  resolveTimelinePageBytes,
  summarizeBatchState,
  utf8ByteLength,
  ROOM_TIMELINE_LIST_LIMIT,
} = require('../lib/groupChat');
const { getStore, pendingTurnDigest } = require('../lib/store');
const { createFavoriteResolver, projectFavorites, applyFavoriteEdit } = require('../lib/sessionFavorites');
const { sendToGroup } = require('../lib/webPubSub');
const { createRoomBatchReconciler, roomSummaryTurnId } = require('../lib/roomBatchReconciler');
const { isPrimaryPhase, selectPhaseHandover } = require('../lib/superMasterHandover');
const { canWatchOrder, isWatchBatchWake, isCurrentWatchBatchWake, settleWatchBatchWake, watchReceiptId } = require('../lib/watchBatch');
const { createRoomCollaborationHandlers } = require('../lib/roomCollaborationHandlers');
const {
  LEAD_TRIAGE,
  LEAD_TRIAGE_ROLE,
  parseLeadTriageDecision,
  LEAD_TRIAGE_INCOMPLETE,
  isLeadTriageHandbackMessage,
} = require('../lib/leadTriage');
const {
  loadNodeAndHostMaps,
  buildParticipantInfos,
  checkParticipantRepoDispatchReady,
} = require('../lib/roomParticipants');
const { dispatchTurnStartReliably } = require('../lib/sessionTurnDispatch');
const {
  appendHumanDecisionRework,
  closeAndHandBackTriage,
  detectMissedFollowups,
  dispatchAutomaticWorkOrder,
  flushFollowupBatches,
  handleAppendWorkOrder,
  handleCancelWorkOrderFollowup,
  handleCreateWorkOrder,
  handleGetWorkOrder,
  handleGetWorkOrderFollowup,
  handleListRoomAgents,
  handleListWorkOrders,
  handleRetryWorkOrder,
  handleStopWorkOrder,
  handleUpdateWorkOrderDependencies,
  handleUpsertWorkOrderFollowup,
  handleVerifyWorkOrder,
  handleWorkOrderMergeResult,
  promoteQueuedBlockedWorkOrder,
  reconcileFollowup,
  reconcileSerialVerification,
  reconcileWorkOrderLiveness,
  reconcileWorkOrderTimeout,
  repairSuperMasterFinding,
  returnVerifierRework,
  routeTriage,
  runSuperMasterAutomationTick,
  settleWorkOrderExecutionReceipt,
  triggerSuperMasterWorkOrderVerification,
  wakeTriage,
} = require('./workOrders');

function buildGroupTimelinePayload(ctx, participantId) {
  if (!ctx || typeof ctx !== 'object') return null;
  return {
    participantId: sanitizeId(participantId),
    inlinedMessageIds: Array.isArray(ctx.inlinedMessageIds) ? ctx.inlinedMessageIds : [],
    indexedMessages: Array.isArray(ctx.indexedMessages) ? ctx.indexedMessages : [],
    indexedArtifacts: Array.isArray(ctx.indexedArtifacts) ? ctx.indexedArtifacts : [],
    unreadRange: ctx.unreadRange || null,
    pageSizeBytes: ctx.pageSizeBytes || resolveTimelinePageBytes(),
  };
}

const ROOM_BUSY_TTL_MS = 15 * 60 * 1000;
const TERMINAL_WORKER_STATUSES = new Set(['done', 'failed', 'timed_out', 'skipped', 'cancelled']);

function computeRoomBusyMeta(session, completedTurnIds = null, hostMap = null) {
  if (!session || session.kind !== 'room') return null;
  const chain = session.activeHopChain;
  if (!chain || chain.stopped || chain.phase === 'done' || !chain.activeTurns || typeof chain.activeTurns !== 'object') {
    return { busy: false, activeTurnCount: 0 };
  }
  const refTs = chain.updatedAt || session.updatedAt || '';
  const ageMs = refTs ? (Date.now() - Date.parse(refTs)) : 0;
  if (Number.isFinite(ageMs) && ageMs > ROOM_BUSY_TTL_MS) {
    return { busy: false, activeTurnCount: 0 };
  }
  const batchWorkers = (chain.activeBatch && chain.activeBatch.workers && typeof chain.activeBatch.workers === 'object')
    ? chain.activeBatch.workers
    : null;
  const activeKeys = Object.keys(chain.activeTurns).filter((tid) => {
    if (completedTurnIds && completedTurnIds.has(tid)) return false;
    const pid = chain.activeTurns[tid];
    const hostId = resolveParticipantHostId(pid, session.participantConfigs);
    if (batchWorkers && pid && batchWorkers[pid] && batchWorkers[pid].turnId === tid) {
      if (TERMINAL_WORKER_STATUSES.has(batchWorkers[pid].status)) return false;
    }
    if (hostMap && hostId && hostMap.has(hostId) && !isHostOnline(hostMap.get(hostId))) {
      return false;
    }
    return true;
  });
  const activeTurnCount = activeKeys.length;
  const batchSummary = chain.activeBatch ? summarizeBatchState(chain.activeBatch) : null;
  return {
    busy: activeTurnCount > 0,
    activeTurnCount,
    ...(batchSummary ? { activeBatch: batchSummary } : {}),
    ...(chain.phase ? { chainPhase: chain.phase } : {}),
  };
}

const {
  handleReadPeerReferences,
  handleSendPeerMessage,
  handleReadMessagePage,
  handleCreateRoomArtifact,
  handleReadArtifactPage,
  handleGetParticipantCursor,
  handleAckParticipantCursor,
} = createRoomCollaborationHandlers({
  getStore,
  sendToGroup,
  loadNodeAndHostMaps,
  isHostOnline,
  roomTimelineListLimit: ROOM_TIMELINE_LIST_LIMIT,
});

const {
  pickRandomLeadHost,
  selectFallbackLeadHost,
  dispatchLeadSummaryTurn,
  resolveLeadSummaryTimeoutMs,
  getLeadSummaryDeadlineMs,
  reconcileRoomBatchTimeout,
  reconcileAllExpiredRoomBatches,
  runRoomBatchSweepTick,
} = createRoomBatchReconciler({
  getStore,
  sendToGroup,
  loadNodeAndHostMaps,
  isHostOnline,
  canMemberDispatchHost,
  buildParticipantInfos,
  buildGroupTimelinePayload,
  checkParticipantRepoDispatchReady,
  dispatchTurnStartReliably,
  reconcileWorkOrderLiveness: (...args) => reconcileWorkOrderLiveness(...args),
  promoteQueuedBlockedWorkOrder: (...args) => promoteQueuedBlockedWorkOrder(...args),
  triggerSuperMasterWorkOrderVerification,
  returnVerifierRework,
  wakeTriage,
  reconcileFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  roomTimelineListLimit: ROOM_TIMELINE_LIST_LIMIT,
});

async function handleListSessions(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  const store = getStore();
  const [allSessions, { hostMap, nodeMap }, favoriteRecord] = await Promise.all([
    store.listSessionsForMember(member.memberId, true),
    loadNodeAndHostMaps(store),
    store.getSessionFavorites(member.memberId).catch((error) => {
      context?.error('Could not read the member Favorites record.', error.name);
      return null;
    }),
  ]);
  const nowMs = Date.now();
  const includeVerifiers = new URL(request.url || 'http://localhost/').searchParams.get('includeVerifierSessions') === '1';
  const accessible = allSessions.filter((s) =>
    s.sessionRole !== LEAD_TRIAGE_ROLE && s.sessionRole !== ROUTED_FOLLOWUP_ROLE && (includeVerifiers || s.sessionRole !== VERIFIER_ROLE)
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap),
  );
  const sessions = [];
  for (const s of accessible) {
    let cur = s;
    if (cur.kind === 'room' && cur.activeHopChain && cur.activeHopChain.activeBatch && !cur.activeHopChain.stopped && !cur.activeHopChain.activeBatch.summaryTriggered) {
      const reconciled = await reconcileRoomBatchTimeout(store, cur, { hostMap, nodeMap, nowMs }).catch(() => null);
      if (reconciled) cur = reconciled;
    }
    if (cur.kind === 'room') {
      const activeTurns = cur.activeHopChain && cur.activeHopChain.activeTurns && typeof cur.activeHopChain.activeTurns === 'object'
        ? cur.activeHopChain.activeTurns
        : null;
      let completedTurnIds = null;
      if (activeTurns && Object.keys(activeTurns).length > 0 && !cur.activeHopChain.stopped) {
        const recent = await store.listMessages(cur.sessionId, 30).catch(() => []);
        completedTurnIds = new Set(
          recent.filter((m) => m && m.role !== 'user' && m.turnId).map((m) => m.turnId),
        );
      }
      sessions.push({ ...cur, ...computeRoomBusyMeta(cur, completedTurnIds, hostMap) });
    } else {
      sessions.push(cur);
    }
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { sessions, memberId: member.memberId, favorites: favoriteRecord
      ? projectFavorites(member, favoriteRecord, favoriteRecord.refs.length
        ? createFavoriteResolver(member, allSessions, { hostMap, nodeMap }, nowMs) : () => null)
      : null },
  };
}

function favoriteResponse(status, jsonBody) {
  return { status, headers: { 'Cache-Control': 'no-store' }, jsonBody };
}

async function loadFavoriteContext(store, member) {
  const [record, sessions, maps] = await Promise.all([
    store.getSessionFavorites(member.memberId),
    store.listSessionsForMember(member.memberId, true),
    loadNodeAndHostMaps(store),
  ]);
  return { record, resolve: createFavoriteResolver(member, sessions, maps), sessions, maps };
}

async function handleSessionFavorites(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return favoriteResponse(401, { error: 'Unauthorized' });
  let edit;
  try { edit = await request.json(); } catch { return favoriteResponse(400, { error: 'Invalid Favorites edit.' }); }
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return favoriteResponse(400, { error: 'Invalid Favorites edit.' });
  if (member.memberId !== edit.memberId) return favoriteResponse(409, { error: 'Signed-in member changed.', code: 'FAVORITES_MEMBER_CHANGED' });
  const store = getStore();
  const { record, resolve } = await loadFavoriteContext(store, member);
  const { status, error, code, refs } = applyFavoriteEdit(record, edit, resolve);
  if (!refs) return favoriteResponse(status, { ...(error ? { error } : {}), ...(code ? { code } : {}),
    favorites: projectFavorites(member, record, resolve) });
  if (!await store.saveSessionFavorites(member.memberId, record.revision, refs)) {
    const latest = await loadFavoriteContext(store, member);
    return favoriteResponse(409, { error: 'Favorites changed on another client.',
      favorites: projectFavorites(member, latest.record, latest.resolve) });
  }
  return favoriteResponse(200, { favorites: projectFavorites(member, { revision: record.revision + 1, refs }, resolve) });
}

function nativeSessionBinding(hostId, dshSessionId) {
  const seed = JSON.stringify([hostId, dshSessionId]);
  return {
    sessionId: `native_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 40)}`,
    nativeBindingGeneration: crypto.randomUUID(),
    ifNotExists: true,
  };
}

async function openFavoriteSession(store, member, body) {
  if (member.memberId !== body.favoriteMemberId) {
    return favoriteResponse(409, { error: 'Signed-in member changed.', code: 'FAVORITES_MEMBER_CHANGED' });
  }
  const { record, resolve, sessions, maps } = await loadFavoriteContext(store, member);
  const ref = record.refs.find(({ key }) => key === body.favoriteKey);
  const target = ref && resolve(ref);
  if (!target) return favoriteResponse(404, { error: 'Favorite session is not available.' });
  if (target.sessionId) return favoriteResponse(200, { session: sessions.find((session) => session.sessionId === target.sessionId) });
  if (!target.online) return favoriteResponse(409, { error: 'The original Agent is offline.' });
  const adapterType = maps.nodeMap.get(target.hostId)?.adapterType || maps.hostMap.get(target.hostId)?.adapterType;
  // This is the same Hub alias used to open native history, not a copy of the conversation.
  const session = await store.createSession({
    ...nativeSessionBinding(target.hostId, target.dshSessionId),
    hostId: target.hostId, memberId: member.memberId, workspaceKey: member.workspaceKey,
    workspaceId: target.workspaceId, workspaceTitle: target.workspaceTitle, workspacePath: target.workspacePath,
    dshSessionId: target.dshSessionId, title: target.title, agentType: adapterType === 'copilot-cli' ? 'copilot' : 'dsh',
  });
  if (!createFavoriteResolver(member, [session], maps)({ ...ref, sessionId: session.sessionId })) {
    return favoriteResponse(404, { error: 'Favorite session is not available.' });
  }
  return favoriteResponse(201, { session });
}

async function handleCreateSession(request) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const store = getStore();
  if (Object.hasOwn(body || {}, 'favoriteKey')) return openFavoriteSession(store, member, body);
  const isRoom = body.kind === 'room';

  if (isRoom) {
    const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
    const requested = normalizeParticipants(body.participants);
    if (requested.length === 0) {
      return { status: 400, jsonBody: { error: 'Group Chat 至少需要选择 1 个 Agent 节点。' } };
    }
    for (const pid of requested) {
      const hid = resolveParticipantHostId(pid, body.participantConfigs);
      if (!canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null)) {
        return { status: 403, jsonBody: { error: `无权将节点 ${hid} 加入群聊。` } };
      }
    }
    let projectRepo = null;
    if (body.projectRepo !== undefined && body.projectRepo !== null && body.projectRepo !== '') {
      try {
        projectRepo = normalizeGitRepoSpec(body.projectRepo);
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '项目仓库地址无效。' } };
      }
    }
    let toolkits = [];
    if (body.toolkits !== undefined) {
      try {
        toolkits = normalizeToolkits(body.toolkits);
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '通用工具箱配置无效。' } };
      }
    }
    let participantConfigs = {};
    try {
      participantConfigs = normalizeParticipantConfigs(body.participantConfigs, requested, {
        hostMap,
        nodeMap,
        member,
        projectRepo,
      });
    } catch (err) {
      return { status: 400, jsonBody: { error: err.message || '群成员配置无效。' } };
    }
    let leadHostId = '';
    try {
      leadHostId = normalizeLeadHostId(body.leadHostId, requested);
    } catch (err) {
      return { status: 400, jsonBody: { error: err.message || '群主配置无效。' } };
    }
    if (!leadHostId) {
      leadHostId = pickRandomLeadHost(requested, hostMap, { participantConfigs });
    }
    const autoSummarizeAll = true;
    const pInfos = buildParticipantInfos(requested, hostMap, nodeMap, participantConfigs, { projectRepo, toolkits, member });
    const defaultTitle = (projectRepo && projectRepo.repo)
      ? `${projectRepo.repo.split('/').pop()} 讨论室`
      : pInfos.slice(0, 3).map((p) => p.displayName).join(' + ');
    const title = String(body.title || defaultTitle || 'Group Chat').trim().slice(0, 80);
    const maxHops = clampMaxHops(body.maxHops, DEFAULT_MAX_HOPS);
    const maxParallelWorkers = clampMaxParallelWorkers(body.maxParallelWorkers, DEFAULT_MAX_PARALLEL_WORKERS);
    const primaryHostId = resolveParticipantHostId(requested[0], participantConfigs);
    const session = await store.createSession({
      memberId: member.memberId,
      hostId: primaryHostId,
      kind: 'room',
      participants: requested,
      participantConfigs,
      leadHostId,
      autoSummarizeAll,
      maxHops,
      maxParallelWorkers,
      ...(projectRepo ? { projectRepo } : {}),
      ...(toolkits.length > 0 ? { toolkits } : {}),
      title,
      agentType: 'room',
      workspaceKey: member.workspaceKey,
    });
    const participantInfos = buildParticipantInfos(session.participants, hostMap, nodeMap, session.participantConfigs, {
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
      member,
    });
    return {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { session: { ...session, participantInfos } },
    };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  const isSuperMaster = Boolean(body.isSuperMaster) || String(body.sessionRole || '').trim().toLowerCase() === 'super_master';
  let hostId = sanitizeId(body.hostId || '');
  if (!hostId && isSuperMaster) {
    const candidateIds = Array.from(new Set([...nodeMap.keys(), ...hostMap.keys()]))
      .filter((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null))
      .filter((id) => isHostExecutionHealthy(hostMap.get(id) || {}, { requireSdk: true }));
    const onlineCandidate = selectSuperMasterHost(eligibleSuperMasterHosts(member, hostMap, nodeMap))?.hostId;
    hostId = onlineCandidate || candidateIds[0] || sanitizeId(member.allowedHosts[0] || 'home-pc', 'home-pc');
  }
  if (!hostId) {
    hostId = sanitizeId(member.allowedHosts[0] || 'home-pc', 'home-pc');
  }
  const agentNode = nodeMap.get(hostId) || (typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostId) : null);
  if (!canMemberAccessAgentNode(member, hostId, agentNode)) {
    return { status: 403, jsonBody: { error: 'Host not permitted for this member.' } };
  }
  const hostRecord = hostMap.get(hostId) || null;
  const dshSessionId = body.dshSessionId ? String(body.dshSessionId).trim().slice(0, 100) : '';
  const workspaceId = body.workspaceId ? String(body.workspaceId).trim().slice(0, 80) : '';
  let workspaceTitle = body.workspaceTitle ? String(body.workspaceTitle).trim().slice(0, 60) : '';
  let workspacePath = '';

  // Never trust raw client-supplied workspacePath: resolve strictly from synced host workspaceTree whitelist.
  if (workspaceId) {
    if (workspaceId === '__ungrouped__') {
      if (!dshSessionId) {
        return { status: 400, jsonBody: { error: '不能将未分组目录设为新建会话的工作区。' } };
      }
    } else {
      const hiddenForMember = (member.role !== ROLES.OWNER && agentNode && agentNode.hiddenWorkspaces && Array.isArray(agentNode.hiddenWorkspaces[member.memberId]))
        ? agentNode.hiddenWorkspaces[member.memberId]
        : [];
      if (hiddenForMember.includes(workspaceId)) {
        return { status: 403, jsonBody: { error: 'Workspace is restricted for this member.' } };
      }
      const syncedTree = (hostRecord && Array.isArray(hostRecord.workspaceTree)) ? hostRecord.workspaceTree : [];
      if (syncedTree.length > 0) {
        const matchedWs = syncedTree.find((w) => w && String(w.workspaceId) === workspaceId);
        if (!matchedWs || !matchedWs.path || typeof matchedWs.path !== 'string') {
          return { status: 400, jsonBody: { error: '所选工作区不存在或未在目标节点同步。' } };
        }
        workspacePath = matchedWs.path.trim().slice(0, 260);
        workspaceTitle = String(matchedWs.title || workspaceTitle || workspaceId).trim().slice(0, 60);
      }
    }
  }

  if (isSuperMaster) {
    const existingList = await store.listSessionsForMember(member.memberId, true);
    const existingSm = existingList
      .filter((s) => s && s.kind !== 'room' && s.isSuperMaster && !s.archivedAt && !s.hidden && s.sessionRole !== VERIFIER_ROLE && s.memberId === member.memberId)
      .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
    if (existingSm) {
      const requestedHostId = sanitizeId(body.hostId || '');
      const needsHostSwitch = Boolean(requestedHostId && requestedHostId !== existingSm.hostId);
      const hasModelInput = typeof body.preferredModel === 'string';
      const nextPreferredModel = hasModelInput
        ? String(body.preferredModel).trim().slice(0, 100)
        : String(existingSm.preferredModel || '').trim().slice(0, 100);
      let reusable = existingSm;
      if (needsHostSwitch || hasModelInput) {
        const nextAdapterType = (agentNode && agentNode.adapterType)
          || (hostRecord && hostRecord.adapterType)
          || (body.agentType === 'copilot' ? 'copilot-cli' : 'dsh');
        const transition = await withSuperMasterLease(store, existingSm.sessionId, async (latest) => {
          if (latest.archivedAt || latest.rolloverTargetId) return { status: 409, jsonBody: {
            error: '会话已进入新阶段，请刷新后重试。', code: 'SUPER_MASTER_ARCHIVED',
          } };
          if (needsHostSwitch) {
            latest = await switchSuperMasterHost(store, latest, {
              hostId: requestedHostId, adapterType: nextAdapterType,
            }, member, nodeMap);
          }
          const updated = hasModelInput
            ? await store.updateSession(latest.sessionId, { preferredModel: nextPreferredModel }) : latest;
          return { status: 200, jsonBody: { session: updated } };
        });
        if (transition.status !== 200) return transition;
        reusable = transition.jsonBody.session;
        if (needsHostSwitch && (reusable.queuedTurns || []).length > 0) {
          await require('./sessionQueue').drainSessionQueue(store, reusable.sessionId).catch((err) => {
            console.warn('[super-master] Queue drain after host switch failed:', err.message);
          });
          reusable = (await store.getSession(reusable.sessionId)) || reusable;
        }
      }
      const targetHostRec = hostMap.get(reusable.hostId) || hostRecord || null;
      const modelRes = resolveSuperMasterEffectiveModel(reusable.preferredModel || '', targetHostRec);
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          session: {
            ...reusable,
            effectiveModel: modelRes.effectiveModel,
            ...(modelRes.fallback ? { modelFallbackNotice: modelRes.reason } : { modelFallbackNotice: '' }),
          },
        },
      };
    }
  }

  if (dshSessionId) {
    const existingList = await store.listSessionsForMember(member.memberId, true);
    const existing = existingList.find((s) => s.kind !== 'room' && s.hostId === hostId && s.dshSessionId === dshSessionId);
    if (existing) {
      if (!canMemberAccessSession(member, existing, agentNode, nodeMap)) {
        return { status: 403, jsonBody: { error: '无权访问该会话。' } };
      }
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { session: existing },
      };
    }
  }

  const resolvedAdapterType = (agentNode && agentNode.adapterType)
    || (hostRecord && hostRecord.adapterType)
    || (body.agentType === 'copilot' ? 'copilot-cli' : 'dsh');
  const rawSourceSessionId = sanitizeId(body.sourceSessionId || body.sourceRoomSessionId);
  const rawSourceTurnId = String(body.sourceTurnId || body.replyToTurnId || '').trim().slice(0, 80);
  let verifiedSourceSession = null;
  if (rawSourceSessionId) {
    const candidate = await store.getSession(rawSourceSessionId);
    if (candidate && canMemberAccessSession(member, candidate, nodeMap.get(candidate.hostId) || null, nodeMap)) {
      verifiedSourceSession = candidate;
    }
  }

  const session = await store.createSession({
    ...(dshSessionId && !isSuperMaster ? nativeSessionBinding(hostId, dshSessionId) : {}),
    memberId: member.memberId,
    hostId,
    title: body.title || (isSuperMaster ? 'Super Master' : '新对话'),
    agentType: resolvedAdapterType === 'copilot-cli' ? 'copilot' : 'dsh',
    ...(isSuperMaster ? {
      isSuperMaster: true,
      sessionRole: 'super_master',
      ...(typeof body.preferredModel === 'string' && body.preferredModel.trim()
        ? { preferredModel: String(body.preferredModel).trim().slice(0, 100) }
        : {}),
    } : {}),
    workspaceKey: member.workspaceKey,
    workspaceId: workspaceId === '__ungrouped__' ? '__ungrouped__' : workspaceId,
    workspaceTitle,
    workspacePath,
    dshSessionId,
    ...(verifiedSourceSession
      ? {
        sourceSessionId: verifiedSourceSession.sessionId,
        sourceSessionTitle: verifiedSourceSession.title || '',
        sourceTurnId: rawSourceTurnId,
      }
      : {}),
  });
  if (dshSessionId && !canMemberAccessSession(member, session, agentNode, nodeMap)) {
    return { status: 403, jsonBody: { error: '无权访问该会话。' } };
  }

  // If dispatched from a Group Chat room (or a 1:1 session with appendDispatchNotice),
  // append a lightweight system link message to the source session.
  let dispatchNoticeMessage = null;
  const sourceRoomSessionId = sanitizeId(body.sourceRoomSessionId);
  const appendDispatchNotice = Boolean(body.appendDispatchNotice);
  const noticeSourceSessionId = sourceRoomSessionId || (appendDispatchNotice ? rawSourceSessionId : '');
  if (noticeSourceSessionId) {
    const noticeSource = verifiedSourceSession && verifiedSourceSession.sessionId === noticeSourceSessionId
      ? verifiedSourceSession
      : await store.getSession(noticeSourceSessionId);
    const eligibleSource = noticeSource
      && (appendDispatchNotice || noticeSource.kind === 'room')
      && canMemberAccessSession(member, noticeSource, nodeMap.get(noticeSource.hostId) || null, nodeMap);
    if (eligibleSource) {
      const targetDisplayName = (agentNode && agentNode.displayName)
        || (hostRecord && hostRecord.displayName)
        || hostId;
      const wsLabel = workspaceTitle || '默认隔离目录';
      const rawExecMode = String(body.executionMode || '').toLowerCase();
      const modeLabel = rawExecMode === 'autopilot' ? 'Autopilot' : (rawExecMode === 'hitl' ? '改前确认' : '');
      const dispatchMeta = {
        sessionId: session.sessionId,
        hostId,
        hostName: targetDisplayName,
        workspaceTitle: wsLabel,
        ...(rawExecMode ? { executionMode: rawExecMode } : {}),
      };
      dispatchNoticeMessage = await store.appendMessage(noticeSourceSessionId, {
        role: 'system',
        senderType: 'system',
        senderName: '派单实现',
        content: `已派单给「${targetDisplayName}」（工作区：${wsLabel}${modeLabel ? ` · ${modeLabel}` : ''}）`,
        replyToTurnId: body.replyToTurnId ? String(body.replyToTurnId).slice(0, 80) : '',
        dispatchMeta,
      });
      await sendToGroup({
        group: sessionGroup(noticeSourceSessionId),
        message: buildEnvelope(
          'session.message',
          { message: dispatchNoticeMessage },
          { sessionId: noticeSourceSessionId, hostId },
        ),
      }).catch(() => {});
    }
  }

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      session,
      ...(dispatchNoticeMessage ? { dispatchNoticeMessage } : {}),
    },
  };
}

async function updateSessionChatPreferences(store, sessionId, member, body) {
  if (Object.keys(body).length !== 1) {
    return { status: 400, jsonBody: { error: 'Update chatPreferences separately from other session settings.' } };
  }
  const edits = parseChatPreferenceEdits(body.chatPreferences);
  if (!edits) return { status: 400, jsonBody: { error: 'Invalid chatPreferences patch.' } };

  const { isInteractiveHumanSession } = require('../lib/sessionQueue');
  const { resolveQueueMember } = require('./sessionQueue');
  const { session, result } = await store.mutateSession(sessionId, async (latest) => {
    // Imported bindings persist even when the host no longer advertises the session.
    if (latest.memberId !== member.memberId || latest.kind === 'room' || latest.dshSessionId || latest.archivedAt
      || latest.rolloverTargetId || !isInteractiveHumanSession(latest)
      || !await resolveQueueMember(store, member.memberId, latest)) {
      return { abort: true, result: 403 };
    }
    if (edits.some(([field, edit]) => field === 'account' && edit.value)
      && !supportsComputeSelection(await store.getHost(latest.hostId))) {
      return { abort: true, result: 'unsupported_compute' };
    }
    const chatPreferences = applyChatPreferenceEdits(latest.chatPreferences, edits);
    if (!chatPreferences) return { abort: true, result: 409 };
    return { patch: { chatPreferences } };
  }, { preserveUpdatedAt: true });

  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (result === 403) return { status: 403, jsonBody: { error: 'Chat preferences require an editable direct session you own.' } };
  if (result === 'unsupported_compute') return { status: 409, jsonBody: { code: 'COPILOT_COMPUTE_CONFLICT',
    axis: 'account', reason: 'unsupported_runtime', error: 'This host cannot enforce scoped Copilot compute.' } };
  const headers = { 'Cache-Control': 'no-store' };
  if (result === 409) {
    return { status: 409, headers, jsonBody: {
      error: 'Chat preferences changed. Reload the session before retrying.', code: 'CHAT_PREFERENCES_CONFLICT',
    } };
  }
  return { status: 200, headers, jsonBody: { session } };
}

async function handleUpdateSession(request) {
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

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body)) {
    return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  }
  if (Object.hasOwn(body, 'chatPreferences')) {
    if (sessionId !== request.params.sessionId) {
      return { status: 400, jsonBody: { error: 'chatPreferences requires the exact sessionId.' } };
    }
    return updateSessionChatPreferences(store, sessionId, member, body);
  }

  const patch = {};
  if (typeof body.title === 'string') {
    const cleanTitle = body.title.trim().slice(0, 80);
    if (cleanTitle) {
      patch.title = cleanTitle;
      patch.titleCustom = true;
    } else if (session.kind !== 'room') {
      return { status: 400, jsonBody: { error: '会话名称不能为空。' } };
    }
  }
  if (Array.isArray(body.blockedPeerSessionIds)) {
    patch.blockedPeerSessionIds = Array.from(
      new Set(body.blockedPeerSessionIds.map((sid) => sanitizeId(sid)).filter(Boolean)),
    ).slice(0, 50);
  }
  if (session.isSuperMaster && typeof body.preferredModel === 'string') {
    patch.preferredModel = String(body.preferredModel).trim().slice(0, 100);
  }
  if (session.kind === 'room') {
    const rawConfigsForAcl = body.participantConfigs !== undefined ? body.participantConfigs : (session.participantConfigs || {});
    if (Array.isArray(body.participants)) {
      const nextParticipants = normalizeParticipants(body.participants);
      if (nextParticipants.length === 0) {
        return { status: 400, jsonBody: { error: 'Group Chat 至少需要保留 1 个 Agent 节点。' } };
      }
      for (const pid of nextParticipants) {
        const hid = resolveParticipantHostId(pid, rawConfigsForAcl);
        if (!canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null)) {
          return { status: 403, jsonBody: { error: `无权将节点 ${hid} 加入群聊。` } };
        }
      }
      patch.participants = nextParticipants;
      patch.hostId = resolveParticipantHostId(nextParticipants[0], rawConfigsForAcl);
    }
    if (body.maxHops !== undefined) {
      patch.maxHops = clampMaxHops(body.maxHops, DEFAULT_MAX_HOPS);
    }
    if (body.maxParallelWorkers !== undefined) {
      patch.maxParallelWorkers = clampMaxParallelWorkers(body.maxParallelWorkers, DEFAULT_MAX_PARALLEL_WORKERS);
    }
    const effectiveParticipants = patch.participants || session.participants || [];
    if (body.leadHostId !== undefined) {
      try {
        patch.leadHostId = normalizeLeadHostId(body.leadHostId, effectiveParticipants);
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '群主配置无效。' } };
      }
      if (!patch.leadHostId) {
        patch.leadHostId = pickRandomLeadHost(effectiveParticipants, hostMap, { participantConfigs: rawConfigsForAcl });
      }
    } else if (!session.leadHostId || (Array.isArray(body.participants) && !effectiveParticipants.includes(session.leadHostId))) {
      patch.leadHostId = pickRandomLeadHost(effectiveParticipants, hostMap, { participantConfigs: rawConfigsForAcl });
    }
    patch.autoSummarizeAll = true;
    let effectiveProjectRepo = session.projectRepo || null;
    if (body.projectRepo !== undefined) {
      if (body.projectRepo === null || body.projectRepo === '') {
        patch.projectRepo = null;
        effectiveProjectRepo = null;
      } else {
        try {
          patch.projectRepo = normalizeGitRepoSpec(body.projectRepo);
          effectiveProjectRepo = patch.projectRepo;
        } catch (err) {
          return { status: 400, jsonBody: { error: err.message || '项目仓库地址无效。' } };
        }
      }
    }
    if (body.toolkits !== undefined) {
      try {
        patch.toolkits = normalizeToolkits(body.toolkits);
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '通用工具箱配置无效。' } };
      }
    }
    if (body.participantConfigs !== undefined || Array.isArray(body.participants) || body.projectRepo !== undefined) {
      try {
        patch.participantConfigs = normalizeParticipantConfigs(
          body.participantConfigs !== undefined ? body.participantConfigs : session.participantConfigs,
          effectiveParticipants,
          {
            hostMap,
            nodeMap,
            member,
            prevConfigs: session.participantConfigs || {},
            projectRepo: effectiveProjectRepo,
          },
        );
      } catch (err) {
        return { status: 400, jsonBody: { error: err.message || '群成员配置无效。' } };
      }
    }
  }

  const updated = await store.updateSession(sessionId, patch);
  let sessionOut = updated;
  if (updated && updated.kind === 'room') {
    const { hostMap: latestHostMap, nodeMap: latestNodeMap } = await loadNodeAndHostMaps(store);
    sessionOut = {
      ...updated,
      participantInfos: buildParticipantInfos(updated.participants, latestHostMap, latestNodeMap, updated.participantConfigs, {
        projectRepo: updated.projectRepo || null,
        toolkits: updated.toolkits || [],
        member,
      }),
    };
  } else if (updated && updated.isSuperMaster) {
    const modelRes = resolveSuperMasterEffectiveModel(updated.preferredModel || '', hostMap.get(updated.hostId) || null);
    sessionOut = {
      ...updated,
      effectiveModel: modelRes.effectiveModel,
      modelFallbackNotice: modelRes.fallback ? modelRes.reason : '',
    };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { session: sessionOut },
  };
}

async function handleListMessages(request) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };

  const hostAuth = await authenticateHostRequestAsync(request, store);
  const member = hostAuth ? null : authenticateMemberRequest(request);
  if (!hostAuth && !member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  if (hostAuth) {
    const allowedHost = session.kind === 'room'
      ? getRoomHostIds(session).includes(hostAuth.hostId)
      : session.hostId === hostAuth.hostId;
    if (!allowedHost) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
  }
  let hostMap = null;
  let nodeMap = null;
  if (member) {
    if (session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
    ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
    if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
      return { status: 403, jsonBody: { error: '无权访问该会话。' } };
    }
  }

  const params = new URL(request.url || 'http://localhost').searchParams;
  const limitValue = params.get('limit');
  const before = params.get('before') || '';
  const after = params.get('after') || '';
  if ((limitValue !== null && (!/^\d+$/.test(limitValue) || Number(limitValue) < 1 || Number(limitValue) > 200))
    || (before && after) || [before, after].some((cursor) => cursor && sanitizeId(cursor) !== cursor)) {
    return { status: 400, jsonBody: { error: 'Supply limit=1..200 and at most one valid before/after messageId.' } };
  }
  const page = await store.listMessagePage(sessionId, { limit: limitValue === null ? 150 : Number(limitValue), before, after });
  if (!page) return { status: 404, jsonBody: { error: 'Message cursor not found.' } };
  const rawMessages = page.messages.filter((message) => !isLeadTriageHandbackMessage(message) && !(member && message?.hidden === true));
  const dshFallbackSid = session.kind === 'room'
    ? `hub-${crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)}`
    : '';
  const messages = session.kind === 'room'
    ? rawMessages.map((m) => {
        if (m && m.role === 'assistant' && !m.externalSessionId && String(m.senderAdapterType || '').toLowerCase() === 'dsh') {
          return { ...m, externalSessionId: dshFallbackSid };
        }
        return m;
      })
    : rawMessages;
  let syncRequested = false;
  let liveSyncRequested = false;
  if (member && !before && !after && session.kind !== 'room' && !session.isSuperMaster && session.hostId) {
    const hostOnline = Boolean(hostMap && isHostOnline(hostMap.get(session.hostId)));
    const syncEnv = buildEnvelope(
      'session.sync',
      { dshSessionId: session.dshSessionId || '' },
      { sessionId, hostId: session.hostId, sessionGroup: sessionGroup(sessionId) },
    );
    const dispatch = await sendToGroup({
      group: hostGroup(session.hostId),
      message: syncEnv,
    }).catch(() => ({ sent: false }));
    const sent = Boolean(dispatch && dispatch.sent);
    syncRequested = Boolean(session.dshSessionId && sent);
    liveSyncRequested = Boolean(hostOnline && sent);
  }
  let responseSession = session;
  if (session.kind === 'room') {
    if (!hostMap || !nodeMap) {
      ({ hostMap, nodeMap } = await loadNodeAndHostMaps(store));
    }
    const reconciled = await reconcileRoomBatchTimeout(store, session, { hostMap, nodeMap }).catch(() => null);
    if (reconciled) responseSession = reconciled;
    const completedTurnIds = new Set(
      rawMessages
        .filter((m) => m && (m.role === 'assistant' || m.role === 'system') && m.turnId)
        .map((m) => m.turnId),
    );
    const chain = responseSession.activeHopChain;
    if (chain && !chain.stopped && chain.activeTurns && typeof chain.activeTurns === 'object') {
      const staleIds = Object.keys(chain.activeTurns).filter((tid) => completedTurnIds.has(tid));
      if (staleIds.length > 0) {
        const { session: healed } = await store.mutateSession(sessionId, (latest) => {
          const c = latest.activeHopChain;
          if (!c || !c.activeTurns) return { abort: true };
          const cleanedTurns = { ...c.activeTurns };
          let changed = false;
          for (const tid of staleIds) {
            if (cleanedTurns[tid]) {
              delete cleanedTurns[tid];
              changed = true;
            }
          }
          if (!changed) return { abort: true };
          const summaryDone = c.phase === 'lead_summary' && Object.keys(cleanedTurns).length === 0;
          return {
            patch: {
              activeHopChain: {
                ...c,
                ...(summaryDone ? { phase: 'done' } : {}),
                updatedAt: new Date().toISOString(),
                activeTurns: cleanedTurns,
              },
            },
          };
        }).catch(() => ({ session: null }));
        if (healed) responseSession = healed;
      }
    }
    responseSession = { ...responseSession, ...computeRoomBusyMeta(responseSession, completedTurnIds, hostMap) };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      session: { ...responseSession, ...require('../lib/sessionQueue').queueSnapshot(responseSession) },
      ...(page || {}), messages, syncRequested, liveSyncRequested,
    },
  };
}

async function handlePostMessage(request) {
  const member = authenticateMemberRequest(request);
  if (member && !(await authenticateHostRequestAsync(request, getStore()))) {
    return handleSubmitTurn(request, { allowContentAlias: true });
  }
  return handleAppendMessage(request);
}

async function handleAppendMessage(request, {
  authenticatedHost = null, persistedMessage = null, orphanedAt, orphanSnapshot = null, store = getStore(), leaseWaitMs = 10000,
} = {}) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const session = await store.getSession(sessionId);
  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };

  const hostAuth = authenticatedHost || await authenticateHostRequestAsync(request, store);
  const isRoom = session.kind === 'room';
  const authorizedHost = hostAuth && (
    isRoom
      ? getRoomHostIds(session).includes(hostAuth.hostId)
      : session.hostId === hostAuth.hostId
  );
  if (!authorizedHost) {
    return { status: 403, jsonBody: { error: 'Only an assigned host adapter can persist assistant messages.' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body)) {
    return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  }
  if (body.role && body.role !== 'assistant' && body.role !== 'system') {
    return { status: 400, jsonBody: { error: 'Host adapters may only persist assistant or system messages.' } };
  }
  if (session.sessionRole === LEAD_TRIAGE_ROLE && body.turnId !== `t_${sessionId}`) {
    return { status: 409, jsonBody: { error: 'This lead triage turn is not bound to the session.', code: 'LEAD_TRIAGE_SCOPE_DENIED' } };
  }
  const leasedSuperMaster = session.isSuperMaster && ![VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole);
  const orphanRecovery = orphanedAt !== undefined;
  if (!orphanRecovery && leasedSuperMaster
    && !session.queueActiveTurns?.[body.turnId]?.cancelRequestedAt
    && (session.archivedAt || (session.superMasterHostEpoch > 0
      && !session.superMasterActiveTurns?.[body.turnId]
      && session.superMasterCompletedTurns?.[body.turnId]?.epoch !== session.superMasterHostEpoch))) {
    return { status: 409, jsonBody: { error: 'This Super Master turn was retired during handover.', code: 'SUPER_MASTER_STALE_TURN' } };
  }
  if (orphanRecovery && !leasedSuperMaster) {
    persistedMessage = await persistExecutionReceipt(store, session, hostAuth.hostId, body, { orphanedAt });
    if (!persistedMessage) return { status: 204 };
    body = persistedMessage;
  }

  const reportedExternalSessionId = typeof body.externalSessionId === 'string'
    ? body.externalSessionId.trim().slice(0, 100) : '';
  let senderMeta = reportedExternalSessionId ? { externalSessionId: reportedExternalSessionId } : {};
  let senderParticipantId = hostAuth.hostId;
  let hostMap = null;
  let nodeMap = null;
  if (isRoom) {
    const maps = await loadNodeAndHostMaps(store);
    hostMap = maps.hostMap;
    nodeMap = maps.nodeMap;
    const roomParticipants = Array.isArray(session.participants) ? session.participants : [];
    const roomCfgs = session.participantConfigs || {};
    const roomParticipantInfos = buildParticipantInfos(roomParticipants, hostMap, nodeMap, roomCfgs, {
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
    });
    const reqPid = sanitizeId(body.participantId);
    const activeTurnPid = (body.turnId && session.activeHopChain && session.activeHopChain.activeTurns)
      ? sanitizeId(session.activeHopChain.activeTurns[body.turnId])
      : '';
    const batchTaskPid = (body.turnId && session.activeHopChain && session.activeHopChain.activeBatch && session.activeHopChain.activeBatch.tasks && session.activeHopChain.activeBatch.tasks[body.turnId])
      ? sanitizeId(session.activeHopChain.activeBatch.tasks[body.turnId].participantId || session.activeHopChain.activeBatch.tasks[body.turnId].hostId)
      : '';
    const matchesAuthHost = (pid) => Boolean(pid && roomParticipants.includes(pid) && resolveParticipantHostId(pid, roomCfgs) === hostAuth.hostId);
    if (matchesAuthHost(reqPid)) {
      senderParticipantId = reqPid;
    } else if (matchesAuthHost(activeTurnPid)) {
      senderParticipantId = activeTurnPid;
    } else if (matchesAuthHost(batchTaskPid)) {
      senderParticipantId = batchTaskPid;
    } else {
      const firstForHost = roomParticipants.find((pid) => resolveParticipantHostId(pid, roomCfgs) === hostAuth.hostId);
      senderParticipantId = firstForHost || hostAuth.hostId;
    }
    const senderInfo = roomParticipantInfos.find((p) => p.participantId === senderParticipantId) || null;
    const h = hostMap.get(hostAuth.hostId) || null;
    const n = nodeMap.get(hostAuth.hostId) || null;
    const hopDepth = session.activeHopChain && session.activeHopChain.turnHops
      ? Number(session.activeHopChain.turnHops[body.turnId] || 0)
      : 0;
    const adapterType = (senderInfo && senderInfo.adapterType) || (n && n.adapterType) || (h && h.adapterType) || 'dsh';
    const rawExtSid = reportedExternalSessionId;
    const dshSeed = (senderParticipantId && senderParticipantId !== hostAuth.hostId)
      ? `${sessionId}#p:${senderParticipantId}`
      : String(sessionId);
    const externalSessionId = rawExtSid || (
      String(adapterType).toLowerCase() === 'dsh'
        ? `hub-${crypto.createHash('sha256').update(dshSeed).digest('hex').slice(0, 32)}`
        : ''
    );
    const replyToTurnId = (session.turnRoots && body.turnId && session.turnRoots[body.turnId])
      || (session.activeHopChain && session.activeHopChain.rootTurnId)
      || (body.turnId || '');
    const hostDisplayName = (senderInfo && senderInfo.hostDisplayName) || (n && n.displayName) || (h && h.displayName) || hostAuth.hostId;
    senderMeta = {
      senderType: 'agent',
      senderId: senderParticipantId,
      senderHostId: hostAuth.hostId,
      senderName: (senderInfo && senderInfo.displayName) || hostDisplayName,
      ...(senderInfo && senderInfo.sameHostShared ? { senderHostName: hostDisplayName, sameHostShared: true } : {}),
      senderAdapterType: adapterType,
      ...(externalSessionId ? { externalSessionId } : {}),
      hopDepth,
      ...(replyToTurnId ? { replyToTurnId } : {}),
    };
  }

  const content = stripPageContextFromHistory(body.content);
  const isWorkOrderExecution = !isRoom && session.workOrderId && session.workOrderRoomId;
  const steeredTurnIds = Array.isArray(body.steeredTurnIds)
    ? body.steeredTurnIds.map((id) => sanitizeId(id)).filter(Boolean).slice(0, 10)
    : [];
  const rawDurationMs = Number(body.durationMs);
  const durationMs = body.durationMs != null && Number.isFinite(rawDurationMs) && rawDurationMs >= 0 && rawDurationMs <= 86400000
    ? Math.round(rawDurationMs)
    : null;
  const failurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(body.failurePhase) ? body.failurePhase : '';
  const authRequired = body.role === 'system' && body.status === 'failed'
    && body.authRequired && (body.authRequired.kind === 'copilot' || body.authRequired.kind === 'github')
    ? { kind: body.authRequired.kind }
    : null;
  const hasVisibleAssistantPayload = Boolean(String(content || '').trim())
    || (Array.isArray(body.attachments) && body.attachments.length > 0);
  const nativeContextRejection = !persistedMessage && isInteractiveSuperMasterSession(session)
    && body.role === 'system' && body.status === 'failed' && failurePhase === 'native_context'
    && body.zeroSideEffect === true && !steeredTurnIds.length
    && !(body.attachments?.length || body.toolEvents?.length || body.artifacts?.length || body.toolCallCount > 0);
  const entry = {
    messageId: body.messageId,
    turnId: body.turnId,
    role: body.role === 'system' ? 'system' : 'assistant',
    content,
    attachments: Array.isArray(body.attachments) ? body.attachments : [],
    artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
    toolEvents: sanitizeToolEvents(body.toolEvents),
    senderHostId: hostAuth.hostId,
    ...(body.role === 'assistant' && (hasVisibleAssistantPayload || (!isRoom && !session.isSuperMaster && body.toolCallCount > 0))
      && Number.isSafeInteger(body.toolCallCount)
      && body.toolCallCount >= 0 && body.toolCallCount <= 4096 ? { toolCallCount: body.toolCallCount } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    ...(typeof body.timedOut === 'boolean' ? { timedOut: body.timedOut } : {}),
    ...(failurePhase ? { failurePhase } : {}),
    ...(authRequired ? { authRequired } : {}),
    ...(body.role === 'system' && body.status === 'failed' && computeConflictMeta(body.computeConflict)
      ? { computeConflict: computeConflictMeta(body.computeConflict) } : {}),
    ...(body.role === 'system' && body.status === 'failed' && [401, 402, 429].includes(body.computeFailure)
      ? { computeFailure: body.computeFailure } : {}),
    ...(body.role === 'system' && body.status === 'failed' && hostAuth?.hostId ? { senderHostId: hostAuth.hostId } : {}),
    ...(body.status === 'interrupted' || orphanRecovery ? { interruption: body.interruption } : {}),
    ...(typeof body.zeroSideEffect === 'boolean' ? { zeroSideEffect: body.zeroSideEffect } : {}),
    ...(body.effectiveModel ? { effectiveModel: String(body.effectiveModel).slice(0, 80) } : {}),
    ...(body.requestedModel ? { requestedModel: String(body.requestedModel).slice(0, 80) } : {}),
    ...(typeof body.modelConfirmed === 'boolean' ? { modelConfirmed: body.modelConfirmed } : {}),
    ...(body.status ? { status: String(body.status).slice(0, 20) } : {}),
    ...senderMeta,
  };
  if (entry.role === 'assistant' && body.turnTelemetry
    && ((!isRoom && !isWorkOrderExecution) || Array.isArray(body.turnTelemetry.toolBreakdown))) {
    entry.reasoningMeta = buildMessageReasoningMeta({ turnTelemetry: body.turnTelemetry, fallbackDurationMs: durationMs });
  }
  const flushRunaway = await prepareRunawayTurnRecorder(store, { session, sessionId, hostId: hostAuth.hostId, body, persistedMessage });
  let message, sourceMessage = null;
  if (leasedSuperMaster) {
    const persisted = await withSuperMasterLease(store, sessionId, async (latest) => {
      const queuedTurn = latest.queueActiveTurns?.[body.turnId];
      const completed = latest.superMasterCompletedTurns?.[body.turnId];
      // A heartbeat candidate can become stale while a host holds the terminal-write lease.
      if (orphanRecovery && (completed || latest.hostId !== hostAuth.hostId || latest.archivedAt
        || (orphanSnapshot && (latest.messageSeq !== orphanSnapshot.messageSeq || latest.messageCount !== orphanSnapshot.messageCount
          || queuedTurn?.deliveredAt !== orphanSnapshot.queueActiveTurns?.[body.turnId]?.deliveredAt
          || queuedTurn?.idleObservedAt !== orphanSnapshot.queueActiveTurns?.[body.turnId]?.idleObservedAt))
        || latest.rolloverTargetId || queuedTurn?.hostId !== hostAuth.hostId || queuedTurn.cancelRequestedAt
        || queuedTurn.parentTurnIds?.length
        || latest.queueOutbox?.some((item) => item.hostId === hostAuth.hostId && item.turnId === body.turnId)
        || await store.getPendingTurn(hostAuth.hostId, body.turnId))) {
        return { status: 204 };
      }
      if (!latest.archivedAt && latest.hostId === hostAuth.hostId
        && queuedTurn?.hostId === hostAuth.hostId && queuedTurn.cancelRequestedAt
        && !latest.superMasterActiveTurns?.[body.turnId]) {
        const saved = await store.appendMessage(sessionId, {
          messageId: `m_cancel_${body.turnId}`, turnId: body.turnId, role: 'system', status: 'cancelled',
          content: 'Turn cancelled; retired runner output was not retained.', createdAt: queuedTurn.cancelRequestedAt,
        });
        await store.ackPendingTurn(hostAuth.hostId, body.turnId);
        return { status: 201, jsonBody: { message: saved }, skipRunaway: true };
      }
      if (!latest.archivedAt && latest.hostId === hostAuth.hostId && nativeContextRejection
        && completed?.nativeContextReplayed && completed.hostId === hostAuth.hostId
        && completed.epoch === (latest.superMasterHostEpoch || 0)) {
        return { status: 201, jsonBody: { nativeContextReplayed: true } };
      }
      if (!latest.archivedAt && latest.hostId === hostAuth.hostId && completed
        && completed.hostId === hostAuth.hostId && completed.epoch === (latest.superMasterHostEpoch || 0)
        && (completed.runnerEpoch || 1) === runnerEpoch(latest)) {
        const existing = await store.getMessage(sessionId, completed.messageId);
        if (existing) return { status: 201, jsonBody: { message: existing }, skipRunaway: true, sourceMessageId: completed.sourceMessageId,
          followupWakeTurnId: completed.followupWakeTurnId };
      }
      if (latest.hostId !== hostAuth.hostId || latest.archivedAt || latest.rolloverTargetId
        || (latest.superMasterHostEpoch || 0) !== (session.superMasterHostEpoch || 0)
        || (!latest.superMasterActiveTurns?.[body.turnId]
          && (latest.superMasterHostEpoch > 0 || runnerEpoch(latest) > 1 || isBackgroundWake(body.turnId)))
        || (latest.superMasterActiveTurns?.[body.turnId]?.runnerEpoch
          && latest.superMasterActiveTurns[body.turnId].runnerEpoch !== runnerEpoch(latest))) {
        return { status: 409, jsonBody: { error: 'This turn was retired during handover.', code: 'SUPER_MASTER_STALE_TURN' } };
      }
      const activeTurn = latest.superMasterActiveTurns?.[body.turnId];
      const sourceMessageId = activeTurn?.sourceMessageId;
      const { belongsToSuperMasterSteer, isNativeReplaySource, nativeWakeRegistration, needsFreshPageContext, FRESH_PAGE_CONTEXT_NOTICE,
        NATIVE_CONTEXT_RECOVERY_NOTICE } = require('../lib/sessionQueue');
      const needsPageProof = needsFreshPageContext(latest, entry, latest.queueActiveTurns?.[body.turnId]);
      const source = (nativeContextRejection || needsPageProof || isBackgroundWake(body.turnId)) && !completed && sourceMessageId
        ? await store.getMessage(sessionId, sourceMessageId) : null;
      const visibleRecoverySource = isNativeReplaySource(source);
      const hiddenFollowup = source?.hidden === true && isFollowupWakeMessage(source);
      const watchWake = isWatchBatchWake(source);
      const quietPolicy = source?.superMasterVerificationMeta?.quietPolicy;
      const watchMember = watchWake && loadMembers().find((member) => member.memberId === latest.memberId);
      const watchNodes = watchMember && entry.role === 'assistant' && entry.content?.trim() && !quietPolicy?.hidden
        ? nodeMap || (await loadNodeAndHostMaps(store)).nodeMap : null;
      const hiddenReceipt = (isFollowupWakeMessage(source) && (quietPolicy?.hidden === true
        || Boolean(source.superMasterVerificationMeta.routedOwnerSessionId)))
        || (watchWake && (quietPolicy?.hidden === true || !watchNodes
          || ['failed', 'timed_out', 'cancelled', 'stopped', 'interrupted'].includes(entry.status)
          || !await isCurrentWatchBatchWake(store, source, sessionId, body.turnId, {
            authorize: (order) => canWatchOrder(store, latest, watchMember, order, watchNodes),
          })));
      const hiddenTriageHandback = isLeadTriageHandbackMessage(source);
      const canReplayNativeSource = nativeContextRejection && (visibleRecoverySource || hiddenFollowup);
      if (canReplayNativeSource) {
        const replay = await require('./sessionQueue').recoverNativeContextTurn(store, latest, body.turnId, hostAuth.hostId);
        if (replay) {
          console.info('[super-master] Native context checkpoint and replay queued.', sessionId, body.turnId, runnerEpoch(replay.session));
          return { status: 201, jsonBody: { nativeContextReplayed: true }, completedOutboxId: replay.completedOutboxId };
        }
      }
      const reasoningMeta = entry.role === 'assistant'
        || (entry.status === 'failed' && body.turnTelemetry?.turnProfile === 'super_master_interactive')
        ? buildMessageReasoningMeta({
          routing: activeTurn?.reasoning || null,
          turnTelemetry: body.turnTelemetry || null,
          fallbackDurationMs: durationMs,
        })
        : null;
      const replaySourceTurnId = latest.queueActiveTurns?.[body.turnId]?.nativeReplayMessageId
        && latest.queueActiveTurns[body.turnId].sourceTurnId;
      const followupWakeTurnId = queuedTurn?.followupWakeTurnId || nativeWakeRegistration(latest, body.turnId)?.followupWakeTurnId;
      const requireFreshPage = visibleRecoverySource && needsPageProof;
      const boundSteers = steeredTurnIds.filter((id) => belongsToSuperMasterSteer(latest, hostAuth.hostId, id, body.turnId));
      const entryToSave = {
        ...entry,
        ...(watchWake ? { messageId: watchReceiptId(body.turnId) } : {}),
        ...(hiddenReceipt ? { hidden: true } : {}),
        ...(boundSteers.length ? { steeredTurnIds: boundSteers } : {}),
        ...(orphanRecovery ? { createdAt: body.createdAt } : {}),
        ...(requireFreshPage ? {
          content: FRESH_PAGE_CONTEXT_NOTICE,
          recoveryMeta: { interruptedTurnId: body.turnId, sourceMessageId, canResume: false, failurePhase, zeroSideEffect: true },
        } : (hiddenFollowup && nativeContextRejection ? {
          hidden: true,
          content: '后台跟进未能恢复上下文，本轮未执行。请在重点跟进中查看处置状态。',
          recoveryMeta: { interruptedTurnId: body.turnId, sourceMessageId, canResume: false, failurePhase, zeroSideEffect: true },
        } : (hiddenTriageHandback && nativeContextRejection ? {
          hidden: true,
          content: '后台分诊接管未能恢复上下文，本轮未执行。系统将按重试策略重新接管。',
          recoveryMeta: { interruptedTurnId: body.turnId, sourceMessageId, canResume: false, failurePhase, zeroSideEffect: true },
        } : (canReplayNativeSource ? { content: NATIVE_CONTEXT_RECOVERY_NOTICE } : {})))),
        ...(reasoningMeta ? { reasoningMeta } : {}),
        ...(replaySourceTurnId && entry.role === 'assistant' ? { replyToTurnId: replaySourceTurnId } : {}),
      };
      const saved = persistedMessage || (watchWake && await store.getMessage(sessionId, entryToSave.messageId))
        || await store.appendMessage(sessionId, entryToSave);
      // Leave the wake tracked if storage fails after the receipt landed.
      // Heartbeat can then finish this receipt instead of delivering it again.
      const backgroundWake = isBackgroundWake(body.turnId);
      if (backgroundWake) {
        const pending = await store.getPendingTurn(hostAuth.hostId, body.turnId);
        if (pending?.sessionId === sessionId && pending.envelope?.payload?.sourceMessageId === sourceMessageId
          && pending.envelope.payload.runnerEpoch === runnerEpoch(latest)) {
          await store.ackPendingTurn(hostAuth.hostId, body.turnId, {
            expectedDigest: activeTurn.pendingAckDigest || pendingTurnDigest(pending),
          });
        }
      }
      const observedNativeContextId = saved.role === 'assistant' && !['failed', 'stopped', 'cancelled'].includes(saved.status)
        && body.nativeContext === true && typeof body.externalSessionId === 'string'
        && /^[\w.-]{1,128}$/.test(body.externalSessionId) ? body.externalSessionId : '';
      const previousNativeContextId = latest.nativeContextSessionId || '';
      const sameContextBeforeSend = previousNativeContextId && entry.role === 'system' && entry.status === 'failed'
        && failurePhase === 'pre_start' && entry.zeroSideEffect === true
        && (body.externalSessionId == null || body.externalSessionId === '' || body.externalSessionId === previousNativeContextId);
      const contextLost = latest.nativeContextNeedsCheckpoint === true || failurePhase === 'native_context'
        || Boolean(previousNativeContextId && !sameContextBeforeSend && previousNativeContextId !== observedNativeContextId);
      const { result: committed } = await store.mutateSession(sessionId, (current) => {
        if (current.superMasterLease?.token !== latest.superMasterLease.token || current.hostId !== hostAuth.hostId
          || runnerEpoch(current) !== runnerEpoch(latest)
          || current.superMasterActiveTurns?.[body.turnId]?.sourceMessageId !== sourceMessageId) return { abort: true };
        // ACKs do not take the runner lease. Settle only this turn against
        // the current map, preserving any concurrent sibling acknowledgement.
        const active = { ...current.superMasterActiveTurns };
        delete active[body.turnId];
        if (saved.status === 'failed') {
          for (const [id, turn] of Object.entries(active)) {
            if (turn.steerParentTurnId === body.turnId && !current.queueActiveTurns?.[id]?.parentTurnIds?.length
              && current.queueDispatch?.turnId !== id) active[id] = { ...turn, parentFailedAt: new Date().toISOString() };
          }
        }
        return { patch: {
          superMasterActiveTurns: active,
          ...(isOrdinarySuperMaster(current) && !watchWake && sourceMessageId && (observedNativeContextId || contextLost) ? {
            nativeContextSessionId: contextLost ? '' : observedNativeContextId,
            nativeContextNeedsCheckpoint: contextLost,
            ...(!contextLost ? { nativeContextBootstrapEpoch: 0 } : {}),
          } : {}),
          superMasterCompletedTurns: Object.fromEntries([...Object.entries(current.superMasterCompletedTurns || {}),
            [body.turnId, { messageId: saved.messageId, sourceMessageId, hostId: hostAuth.hostId, epoch: current.superMasterHostEpoch || 0,
              runnerEpoch: runnerEpoch(current), ...(followupWakeTurnId ? { followupWakeTurnId } : {}) }]].slice(-50)),
          ...(saved.role === 'assistant' && saved.status !== 'failed' ? {
            hostWatermarks: advanceHostWatermark(current, hostAuth.hostId, saved),
            lastSuperMasterHostId: hostAuth.hostId,
          } : {}),
        }, result: true };
      });
      if (!committed) return { status: 409, jsonBody: { error: 'This turn was retired during handover.', code: 'SUPER_MASTER_STALE_TURN' } };
      if (!backgroundWake) await store.ackPendingTurn(hostAuth.hostId, body.turnId);
      return { status: 201, jsonBody: { message: saved }, sourceMessageId, followupWakeTurnId };
    }, { waitMs: orphanRecovery ? 500 : leaseWaitMs });
    if (persisted.status === 409 && persisted.jsonBody?.code === 'SUPER_MASTER_TRANSITION_BUSY') {
      return {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' },
        jsonBody: {
          code: persisted.jsonBody.code,
          error: 'Super Master 正在更新会话，宿主消息暂未落库，请稍后重试。',
        },
      };
    }
    if (persisted.status !== 201) return persisted;
    if (persisted.jsonBody.nativeContextReplayed) {
      await require('./sessionQueue').continueNativeContextReplay(store, sessionId, hostAuth.hostId, body.turnId, persisted.completedOutboxId);
      return { status: 201, headers: { 'Cache-Control': 'no-store' }, jsonBody: persisted.jsonBody };
    }
    message = persisted.jsonBody.message; if (persisted.skipRunaway) flushRunaway.skip();
    if (persisted.sourceMessageId) {
      sourceMessage = await store.getMessage(sessionId, persisted.sourceMessageId);
      const ref = sourceMessage?.superMasterVerificationMeta;
      if (isWatchBatchWake(sourceMessage)) {
        const settled = await settleWatchBatchWake(store, sourceMessage, sessionId, body.turnId, message);
        if (settled && !message.hidden && ref.quietPolicy?.redDotAllowed) {
          await sendToGroup({ group: sessionGroup(sessionId), message: buildEnvelope(
            EVENT_TYPES.MESSAGE_CREATED, { message }, { sessionId, turnId: body.turnId },
          ) });
        }
      } else if (ref?.roomId && ref.workOrderId && !isLeadTriageHandbackMessage(sourceMessage)) {
        if (isFollowupWakeMessage(sourceMessage)) {
          const order = await reconcileFollowupTurnCompleted(
            store, ref, sessionId, persisted.followupWakeTurnId || body.turnId, message, { retireActiveTurn: false },
          );
          if (ref.routedOwnerSessionId === session.parentSuperMasterSessionId && session.hidden) {
            const owner = await store.getSession(ref.routedOwnerSessionId);
            if (order && owner && !owner.archivedAt && owner.memberId === session.memberId
              && ref.quietPolicy?.hidden === false && message.role === 'assistant' && message.content?.trim()) {
              const noticeId = `m_routed_${body.turnId}`;
              if (!await store.getMessage(owner.sessionId, noticeId)) {
                const delivered = await store.appendMessage(owner.sessionId, {
                  messageId: noticeId, role: 'assistant', content: message.content, senderType: 'agent',
                }, { insertOnly: true });
                if (delivered && ref.quietPolicy.redDotAllowed) {
                  await sendToGroup({ group: sessionGroup(owner.sessionId), message: buildEnvelope(
                    EVENT_TYPES.MESSAGE_CREATED, { message: delivered }, { sessionId: owner.sessionId, turnId: body.turnId },
                  ) });
                }
              }
            }
            await store.updateSession(sessionId, { archivedAt: session.archivedAt || new Date().toISOString() });
          }
        } else {
          await reconcileSerialVerification(store, ref, sessionId, body.turnId);
        }
      }
    }
  } else if (isWorkOrderExecution) {
    const execution = classifyTrustedDeliveryState(body);
    message = await persistExecutionReceipt(store, session, hostAuth.hostId, {
      ...entry, executionError: typeof body.error === 'string' ? body.error.slice(0, 400) : '',
      ...(execution.reason === 'execution_timed_out' ? { status: 'timed_out' }
        : execution.phase === 'failed_or_timed_out' && !['failed', 'timed_out', 'cancelled', 'stopped'].includes(entry.status)
        ? { status: 'failed' } : {}),
      ...(execution.phase === 'has_result' && !entry.status && [body.deliveryState, body.executionState?.phase].includes('has_result')
        ? { status: 'completed' } : {}),
      ...(body.deliveryState ? { deliveryState: body.deliveryState } : {}),
      ...(body.executionState ? { executionState: body.executionState } : {}),
      ...(body.backgroundWait ? { backgroundWait: body.backgroundWait } : {}),
      ...(body.deliveryBinding ? { deliveryBinding: body.deliveryBinding } : {}),
      ...(body.eventId ? { eventId: body.eventId } : {}),
    }, { persisted: persistedMessage, rawReceipt: body });
    if (!message) return { status: 409, jsonBody: {
      error: 'Receipt is not a valid lifecycle event for the assigned work-order turn.', code: 'WORK_ORDER_RECEIPT_INVALID',
    } };
  } else {
    message = persistedMessage || await store.appendMessage(sessionId, entry, { insertOnly: entry.status === 'interrupted' && Boolean(entry.messageId) });
  }
  await flushRunaway(message);
  if (session.sessionRole === VERIFIER_ROLE && body.turnId === sanitizeId(`t_${session.verificationRunId}`)) {
    const workOrder = await store.getWorkOrder(session.targetWorkOrderRoomId, session.targetWorkOrderId);
    if (workOrder && workOrder.verificationRunId === session.verificationRunId) {
      await reconcileVerificationRun({
        store, workOrder, hosts: [], send: sendToGroup, endedWithoutVerdict: true,
        wakeTriage: (order) => wakeTriage(store, order),
      });
    }
    if (!session.archivedAt || !session.hidden) {
      await store.updateSession(sessionId, { hidden: true, archivedAt: session.archivedAt || new Date().toISOString() });
    }
  }
  if (session.sessionRole === LEAD_TRIAGE_ROLE && body.turnId === `t_${sessionId}`) {
    const settleTriageTurn = () => require('./sessionQueue').settleSessionQueue(
      store, sessionId, [body.turnId], hostAuth.hostId, { receipt: message, sourceMessage, claimReceipt: orphanRecovery ? null : body },
    );
    await store.ackPendingTurn(hostAuth.hostId, body.turnId);
    const order = await store.getWorkOrder(session.targetWorkOrderRoomId, session.targetWorkOrderId);
    const triageDecision = parseLeadTriageDecision(body.triageDecision, message.content);
    if (order?.triageWakeSessionId === sessionId && order.triageState === LEAD_TRIAGE && !session.archivedAt) {
      const assistantCompleted = message.role === 'assistant' && !['failed', 'cancelled', 'stopped'].includes(message.status);
      if (order.triageRecoverySessionId === sessionId) {
        await wakeTriage(store, order);
        await settleTriageTurn();
        return { status: 201, jsonBody: { message } };
      }
      if (assistantCompleted && triageDecision?.kind === 'unresolved') {
        await routeTriage(store, order, `lead-result:${sessionId}`, '负责分诊的 Super Master 已排查，但未找到可执行的恢复路径。',
          (latest) => latest.triageWakeSessionId === sessionId && latest.verificationStatus === LEAD_TRIAGE,
          { ...triageDecision.investigation, completedSessionId: sessionId });
      } else if (assistantCompleted && triageDecision?.kind === 'handback') {
        const hb = triageDecision.handback;
        await closeAndHandBackTriage(store, order, hb.reason || '子分诊命中受限边界，回交父 Super Master 主会话处理。', {
          ...hb,
          at: new Date().toISOString(),
        });
      } else if (assistantCompleted && triageDecision?.kind === 'reassign') {
        const intent = await store.mutateWorkOrder(order.roomId, order.workOrderId, (latest) => (
          latest.triageWakeSessionId === sessionId && latest.triageState === LEAD_TRIAGE
            && latest.verificationStatus === LEAD_TRIAGE && !latest.stoppedAt && !latest.supersededBy
            && !latest.humanResolvedAt && !latest.pendingHumanApproval
            ? { patch: { triageRecoverySessionId: sessionId }, result: { recorded: true } }
            : { abort: true }
        ));
        if (intent.result?.recorded) await wakeTriage(store, intent.workOrder);
        await settleTriageTurn();
        return { status: 201, jsonBody: { message } };
      } else {
        await closeAndHandBackTriage(store, order, '自治分诊结束，但未返回可核验的排查结果。', {
          boundary: 'no_executable_action',
          reason: '子分诊会话退出且未调用有效恢复动作或结构化结论。',
          evidence: String(message.content || '').trim().slice(0, 400),
          at: new Date().toISOString(),
        });
      }
    } else if (order?.triageWakeSessionId === sessionId && order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
      await wakeTriage(store, order);
    }
    if (!session.archivedAt || !session.hidden) {
      await store.updateSession(sessionId, { hidden: true, archivedAt: session.archivedAt || new Date().toISOString() });
    }
    await settleTriageTurn();
    return { status: 201, jsonBody: { message } };
  }

  // Advance participant read cursor ONLY for messages confirmed fully delivered/read in this turn
  if (isRoom && senderParticipantId) {
    const isFailureReplyForCursor = body.role === 'system' || body.status === 'failed';
    const reportedReadIds = Array.isArray(body.readMessageIds)
      ? body.readMessageIds.map((id) => sanitizeId(id)).filter(Boolean)
      : [];
    const ackIds = isFailureReplyForCursor
      ? reportedReadIds
      : Array.from(new Set([...reportedReadIds, message.messageId]));
    if (ackIds.length > 0) {
      const timelineForCursor = await store.listMessages(sessionId, ROOM_TIMELINE_LIST_LIMIT);
      await store.mutateSession(sessionId, (latest) => {
        const prevCursor = getParticipantReadCursor(latest, senderParticipantId);
        const nextCursor = advanceParticipantReadCursor(prevCursor, timelineForCursor, ackIds);
        return {
          patch: {
            participantReadCursors: {
              ...(latest.participantReadCursors || {}),
              [senderParticipantId]: nextCursor,
            },
          },
        };
      }).catch(() => {});
    }
  }

  // Phase 2 / V1.5: Atomic Fan-In batch settlement, Lead parallel worker dispatch, and legacy @mention handoff
  let handoff = null;
  let batchDispatched = null;
  if (isRoom && body.turnId) {
    const isFailureReply = body.role === 'system' || body.status === 'failed';
    const participants = Array.isArray(session.participants) ? session.participants : [];
    const participantInfos = buildParticipantInfos(participants, hostMap, nodeMap, session.participantConfigs);
    const recentMessages = await store.listMessages(sessionId, ROOM_TIMELINE_LIST_LIMIT);
    const nowIso = new Date().toISOString();
    const timeoutMs = resolveBatchTimeoutMs();

    const { session: mutatedSession, result: transition } = await store.mutateSession(sessionId, (latest) => {
      const c = latest.activeHopChain;
      if (!c) return { abort: true };
      const completedTurnIds = [body.turnId, ...steeredTurnIds.filter((id) =>
        latest.queueActiveTurns?.[id]?.hostId === hostAuth.hostId
        && latest.queueActiveTurns[id].parentTurnIds?.includes(body.turnId))];
      const inActiveTurns = completedTurnIds.some((id) => c.activeTurns?.[id]);
      const batchTurnIds = completedTurnIds.filter((id) => c.activeBatch?.tasks?.[id]);
      const inActiveBatch = batchTurnIds.length > 0;
      if (!inActiveTurns && !inActiveBatch) {
        return { abort: true };
      }

      const remainingTurns = { ...(c.activeTurns || {}) };
      for (const id of completedTurnIds) delete remainingTurns[id];
      // Also prune any turnId already persisted in recentMessages (defensive against races)
      for (const m of recentMessages) {
        if (m && (m.role === 'assistant' || m.role === 'system') && m.turnId && remainingTurns[m.turnId]) {
          delete remainingTurns[m.turnId];
        }
      }

      // If chain was already stopped, only clean activeTurns and record nothing further
      if (c.stopped) {
        return {
          patch: {
            activeHopChain: { ...c, updatedAt: nowIso, activeTurns: remainingTurns },
          },
          result: { kind: 'stopped_ignored' },
        };
      }

      // Branch 1: Reply belongs to an active Fan-In batch (worker_batch or all_discussion)
      if (inActiveBatch) {
        const b = c.activeBatch;
        const existingTask = batchTurnIds.map((id) => b.tasks[id]).find((task) => task.status === 'pending');
        // Idempotent guard: ignore duplicate callback for an already-settled task
        if (!existingTask) {
          return {
            patch: {
              activeHopChain: { ...c, updatedAt: nowIso, activeTurns: remainingTurns },
            },
            result: { kind: 'duplicate_ignored' },
          };
        }

        const updatedTask = {
          status: isFailureReply ? 'failed' : 'completed',
          messageId: isFailureReply ? '' : message.messageId,
          seq: isFailureReply ? 0 : (message.seq || 0),
          totalBytes: isFailureReply ? 0 : utf8ByteLength(content),
          contentPreview: isFailureReply ? '' : content.replace(/\s+/g, ' ').trim().slice(0, 600),
          error: isFailureReply ? String(body.error || content || '执行失败').slice(0, 300) : '',
          effectiveModel: body.effectiveModel ? String(body.effectiveModel).slice(0, 80) : '',
          requestedModel: body.requestedModel ? String(body.requestedModel).slice(0, 80) : '',
          ...(typeof body.modelConfirmed === 'boolean' ? { modelConfirmed: body.modelConfirmed } : {}),
          completedAt: nowIso,
        };
        const nextTasks = { ...b.tasks };
        for (const id of batchTurnIds) {
          if (b.tasks[id].status === 'pending') nextTasks[id] = { ...b.tasks[id], ...updatedTask };
        }
        const allTerminal = Object.values(nextTasks).every((t) => t && t.status !== 'pending');
        const leadId = sanitizeId(c.leadHostId || latest.leadHostId);
        const shouldSummarize = Boolean(
          allTerminal
          && !b.summaryTriggered
          && leadId
          && (b.kind === 'worker_batch' || (b.kind === 'all_discussion' && c.autoSummarizeAll))
        );

        const summaryTurnId = shouldSummarize ? roomSummaryTurnId(sessionId, c) : '';
        const nextBatch = {
          ...b,
          tasks: nextTasks,
          summaryTriggered: Boolean(b.summaryTriggered || shouldSummarize),
          ...(summaryTurnId ? {
            summaryTurnId, summaryDispatchedAt: '', summaryDispatchHostId: '',
            summaryDeadlineAt: new Date(Date.now() + resolveLeadSummaryTimeoutMs(timeoutMs)).toISOString(),
          } : {}),
        };
        const nextSummaryTurnIds = { ...(c.summaryTurnIds || {}) };
        if (summaryTurnId) {
          remainingTurns[summaryTurnId] = leadId;
          nextSummaryTurnIds[summaryTurnId] = true;
        }
        const nextTurnRoots = { ...(latest.turnRoots || {}) };
        if (summaryTurnId && c.rootTurnId) {
          nextTurnRoots[summaryTurnId] = c.rootTurnId;
        }
        const nextChain = {
          ...c,
          updatedAt: nowIso,
          phase: shouldSummarize ? 'lead_summary' : (allTerminal ? 'done' : c.phase),
          turnsUsed: Number(c.turnsUsed || 0) + (summaryTurnId ? 1 : 0),
          activeTurns: remainingTurns,
          activeBatch: nextBatch,
          summaryTurnIds: nextSummaryTurnIds,
        };
        return {
          patch: { activeHopChain: nextChain, turnRoots: nextTurnRoots },
          result: {
            kind: shouldSummarize ? 'trigger_summary' : 'batch_progress',
            summaryTurnId,
            leadHostId: leadId,
            batchSnapshot: nextBatch,
            chain: nextChain,
          },
        };
      }

      const isSummaryTurn = Boolean(completedTurnIds.some((id) => c.summaryTurnIds?.[id]) || c.phase === 'lead_summary');

      // Branch 2/3: Lead parallel worker dispatch (also allowed from lead_summary while maxHops budget remains)
      const leadId = sanitizeId(c.leadHostId || latest.leadHostId);
      const latestPInfos = buildParticipantInfos(
        Array.isArray(latest.participants) ? latest.participants : participants,
        hostMap,
        nodeMap,
        latest.participantConfigs,
        {
          projectRepo: latest.projectRepo || null,
          toolkits: latest.toolkits || [],
          member: c.member || null,
        },
      );
      if (leadId && senderParticipantId === leadId && !isFailureReply && c.mode !== 'mention_direct') {
        const workerDecision = resolveLeadWorkerTargets({
          replyText: content,
          leadHostId: leadId,
          participantInfos: latestPInfos,
          hopChain: c,
          maxHops: latest.maxHops,
          maxParallelWorkers: latest.maxParallelWorkers,
        });
        if (workerDecision && Array.isArray(workerDecision.targetHostIds) && workerDecision.targetHostIds.length > 0) {
          const initiator = c.member || null;
          const eligibleWorkers = [];
          const skippedHosts = [];
          for (const wid of workerDecision.targetHostIds) {
            const wInfo = latestPInfos.find((p) => p.participantId === wid)
              || { participantId: wid, hostId: resolveParticipantHostId(wid, latest.participantConfigs) };
            const backingHostId = wInfo.hostId || wid;
            const perm = canMemberDispatchHost(initiator, backingHostId, wInfo, nodeMap);
            if (!perm.allowed) {
              skippedHosts.push({ participantId: wid, hostId: backingHostId, displayName: wInfo.displayName || wid, reason: perm.reason });
              continue;
            }
            if (!isHostOnline(hostMap.get(backingHostId))) {
              skippedHosts.push({ participantId: wid, hostId: backingHostId, displayName: wInfo.displayName || wid, reason: '节点当前离线' });
              continue;
            }
            eligibleWorkers.push(wInfo);
          }

          if (eligibleWorkers.length > 0) {
            const batchId = `b_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
            const tasks = {};
            const plannedWorkers = [];
            const nextTurnHops = { ...(c.turnHops || {}) };
            const nextTurnRoots = { ...(latest.turnRoots || {}) };
            for (const wInfo of eligibleWorkers) {
              const wPid = wInfo.participantId || wInfo.hostId;
              const wHostId = wInfo.hostId || wPid;
              const wTurnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
              remainingTurns[wTurnId] = wPid;
              nextTurnHops[wTurnId] = workerDecision.nextRoundDepth;
              if (c.rootTurnId) nextTurnRoots[wTurnId] = c.rootTurnId;
              tasks[wTurnId] = {
                turnId: wTurnId,
                participantId: wPid,
                hostId: wHostId,
                hostDisplayName: wInfo.hostDisplayName || '',
                sameHostShared: Boolean(wInfo.sameHostShared),
                displayName: wInfo.displayName || wPid,
                status: 'pending',
                contentPreview: '',
                error: '',
                completedAt: '',
              };
              plannedWorkers.push({ turnId: wTurnId, hostInfo: wInfo });
            }
            const rootKeys = Object.keys(nextTurnRoots);
            if (rootKeys.length > 60) {
              for (const oldKey of rootKeys.slice(0, rootKeys.length - 60)) delete nextTurnRoots[oldKey];
            }
            const nextBatch = {
              batchId,
              kind: 'worker_batch',
              initiatedByHostId: leadId,
              roundDepth: workerDecision.nextRoundDepth,
              createdAt: nowIso,
              deadlineAt,
              summaryTriggered: false,
              summaryTurnId: '',
              skippedHosts,
              tasks,
            };
            const lastPlanned = plannedWorkers[plannedWorkers.length - 1].hostInfo;
            const nextChain = {
              ...c,
              updatedAt: nowIso,
              phase: 'worker_batch',
              hopsUsed: workerDecision.nextRoundDepth,
              roundsUsed: workerDecision.nextRoundDepth,
              turnsUsed: Number(c.turnsUsed || 0) + plannedWorkers.length,
              lastSpeakerHostId: lastPlanned.participantId || lastPlanned.hostId,
              turnHops: nextTurnHops,
              activeTurns: remainingTurns,
              activeBatch: nextBatch,
            };
            return {
              patch: { activeHopChain: nextChain, turnRoots: nextTurnRoots },
              result: {
                kind: 'dispatch_worker_batch',
                plannedWorkers,
                batchSnapshot: nextBatch,
                chain: nextChain,
                participantInfos: latestPInfos,
              },
            };
          }

          if (skippedHosts.length > 0) {
            return {
              patch: {
                activeHopChain: { ...c, updatedAt: nowIso, phase: 'done', activeTurns: remainingTurns },
              },
              result: { kind: 'skipped_workers_only', skippedHosts, rootTurnId: c.rootTurnId || '' },
            };
          }
        }

        // No workers dispatched (or budget reached) -> finalize Lead turn
        return {
          patch: {
            activeHopChain: { ...c, updatedAt: nowIso, phase: 'done', activeTurns: remainingTurns },
          },
          result: { kind: 'lead_done', blockedReason: workerDecision ? workerDecision.blockedReason : '' },
        };
      }

      // If this was a lead_summary turn and Lead did not dispatch another round (or budget exhausted), settle cleanly to done.
      if (isSummaryTurn) {
        return {
          patch: {
            activeHopChain: {
              ...c,
              updatedAt: nowIso,
              phase: 'done',
              activeTurns: remainingTurns,
            },
          },
          result: { kind: 'summary_completed' },
        };
      }

      // Branch 4: Legacy non-lead room single-hop handoff (only when leadHostId is not configured)
      if (!leadId && !isFailureReply) {
        const decision = resolveNextHandoffTarget({
          replyText: content,
          fromHostId: senderParticipantId,
          participantInfos: latestPInfos,
          hopChain: c,
          maxHops: latest.maxHops,
        });
        if (decision) {
          const nextHostInfo = latestPInfos.find((p) => p.participantId === decision.nextHostId)
            || { participantId: decision.nextHostId, hostId: resolveParticipantHostId(decision.nextHostId, latest.participantConfigs) };
          const nextBackingHostId = nextHostInfo.hostId || decision.nextHostId;
          const perm = canMemberDispatchHost(c.member || null, nextBackingHostId, nextHostInfo, nodeMap);
          if (perm.allowed) {
            const nextTurnId = `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            const nextPid = nextHostInfo.participantId || decision.nextHostId;
            remainingTurns[nextTurnId] = nextPid;
            const nextChain = {
              ...c,
              updatedAt: nowIso,
              hopsUsed: decision.nextHopDepth,
              roundsUsed: decision.nextHopDepth,
              turnsUsed: Number(c.turnsUsed || 0) + 1,
              lastSpeakerHostId: nextPid,
              turnHops: { ...(c.turnHops || {}), [nextTurnId]: decision.nextHopDepth },
              activeTurns: remainingTurns,
            };
            const nextTurnRoots = { ...(latest.turnRoots || {}), [nextTurnId]: c.rootTurnId };
            const rootKeys = Object.keys(nextTurnRoots);
            if (rootKeys.length > 60) {
              for (const oldKey of rootKeys.slice(0, rootKeys.length - 60)) delete nextTurnRoots[oldKey];
            }
            return {
              patch: { activeHopChain: nextChain, turnRoots: nextTurnRoots },
              result: {
                kind: 'legacy_handoff',
                decision,
                nextTurnId,
                nextHostInfo,
                chain: nextChain,
                participantInfos: latestPInfos,
              },
            };
          }
        }
      }

      return {
        patch: {
          activeHopChain: { ...c, updatedAt: nowIso, activeTurns: remainingTurns },
        },
        result: { kind: 'turn_cleared' },
      };
    });

    if (transition && transition.kind === 'trigger_summary' && mutatedSession) {
      const summaryResult = await dispatchLeadSummaryTurn({
        store,
        session: mutatedSession,
        summaryTurnId: transition.summaryTurnId,
        leadHostId: transition.leadHostId,
        batchSnapshot: transition.batchSnapshot,
        chain: transition.chain,
        hostMap,
        nodeMap,
      });
      handoff = {
        fromHostId: 'system',
        toHostId: (summaryResult && summaryResult.effectiveLeadHostId) || transition.leadHostId,
        nextTurnId: transition.summaryTurnId,
        phase: 'lead_summary',
        dispatched: Boolean(summaryResult && summaryResult.dispatched),
        ...(summaryResult && summaryResult.isFallbackLead ? { isFallbackLead: true, fallbackFromLeadHostId: transition.leadHostId } : {}),
      };
    } else if (transition && transition.kind === 'batch_progress') {
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: summarizeBatchState(transition.batchSnapshot), phase: transition.chain.phase },
          { sessionId, turnId: body.turnId, hostId: hostAuth.hostId },
        ),
      }).catch(() => {});
    } else if (transition && transition.kind === 'dispatch_worker_batch' && mutatedSession) {
      const batchSummary = summarizeBatchState(transition.batchSnapshot);
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: batchSummary, phase: 'worker_batch' },
          { sessionId, hostId: hostAuth.hostId },
        ),
      }).catch(() => {});

      const workerDispatches = [];
      for (const item of transition.plannedWorkers) {
        const wInfo = item.hostInfo;
        const wPid = wInfo.participantId || wInfo.hostId;
        const wBackingHostId = wInfo.hostId || wPid;
        const workerCtx = buildGroupChatContext({
          roomTitle: mutatedSession.title || 'Group Chat',
          targetHost: wInfo,
          participantInfos: transition.participantInfos,
          recentMessages,
          currentPrompt: content,
          currentMessageId: message.messageId,
          referencedMessageIds: [message.messageId],
          participantCursor: getParticipantReadCursor(mutatedSession, wPid),
          speakerName: senderMeta.senderName || senderParticipantId,
          hopDepth: transition.chain.roundsUsed,
          maxHops: mutatedSession.maxHops,
          leadHostId: mutatedSession.leadHostId || '',
          phase: 'worker_batch',
          projectRepo: mutatedSession.projectRepo || null,
          toolkits: mutatedSession.toolkits || [],
        });
        const workerPrompt = workerCtx.prompt;
        await sendToGroup({
          group: sessionGroup(sessionId),
          message: buildEnvelope(
            EVENT_TYPES.ROOM_HANDOFF,
            {
              fromParticipantId: senderParticipantId,
              fromHostId: hostAuth.hostId,
              fromDisplayName: senderMeta.senderName || senderParticipantId,
              toParticipantId: wPid,
              toHostId: wBackingHostId,
              toDisplayName: wInfo.displayName || wPid,
              toHostDisplayName: wInfo.hostDisplayName || '',
              sameHostShared: Boolean(wInfo.sameHostShared),
              toAdapterType: wInfo.adapterType || 'dsh',
              hopDepth: transition.chain.roundsUsed,
              maxHops: transition.chain.maxRounds || mutatedSession.maxHops || 3,
              nextTurnId: item.turnId,
              replyToTurnId: transition.chain.rootTurnId || '',
              phase: 'worker_batch',
            },
            { sessionId, turnId: item.turnId, hostId: wBackingHostId },
          ),
        }).catch(() => {});

        const env = buildEnvelope(
          EVENT_TYPES.TURN_START,
          {
            prompt: workerPrompt,
            attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 10) : [],
            isRoom: true,
            isRoomLead: false,
            sourceMessageId: (transition.chain && transition.chain.sourceMessageId) || '',
            participantId: wPid,
            participantName: wInfo.displayName || wPid,
            groupTimeline: buildGroupTimelinePayload(workerCtx, wPid),
            ...(wInfo.model ? { model: wInfo.model } : {}),
            ...(wInfo.workspacePath ? { workspacePath: wInfo.workspacePath, requireWorkspacePath: true } : {}),
            ...(wInfo.sessionEpoch > 0 ? { sessionEpoch: wInfo.sessionEpoch } : {}),
            executionMode: transition.chain.executionMode || resolveDefaultExecutionMode(),
            deliveryMode: 'normal',
            autoApprove: (transition.chain.executionMode || resolveDefaultExecutionMode()) === 'autopilot',
            reportFailureToHub: true,
            member: transition.chain.member,
          },
          {
            sessionId,
            turnId: item.turnId,
            hostId: wBackingHostId,
            sessionGroup: sessionGroup(sessionId),
          },
        );
        const dispatch = await dispatchTurnStartReliably(store, wBackingHostId, env);
        workerDispatches.push({
          participantId: wPid,
          hostId: wBackingHostId,
          turnId: item.turnId,
          dispatched: Boolean(dispatch && dispatch.sent),
        });
      }
      batchDispatched = {
        batchId: transition.batchSnapshot.batchId,
        workers: workerDispatches,
        skippedHosts: transition.batchSnapshot.skippedHosts || [],
      };
    } else if (transition && transition.kind === 'skipped_workers_only') {
      const lines = transition.skippedHosts.map((s) => `- ${s.displayName || s.participantId || s.hostId} (@${s.participantId || s.hostId})：${s.reason}`);
      await store.appendMessage(sessionId, {
        role: 'system',
        content: `⚠️ 群主尝试派活的目标节点均不可用，未发起批次：\n${lines.join('\n')}`,
        senderType: 'system',
        senderName: '系统提示',
        replyToTurnId: transition.rootTurnId || '',
      });
    } else if (transition && transition.kind === 'legacy_handoff' && mutatedSession) {
      const { decision, nextTurnId, nextHostInfo, chain: nextChain } = transition;
      const nextPid = nextHostInfo.participantId || decision.nextHostId;
      const nextBackingHostId = nextHostInfo.hostId || nextPid;
      const handoffCtx = buildGroupChatContext({
        roomTitle: mutatedSession.title || 'Group Chat',
        targetHost: nextHostInfo,
        participantInfos: transition.participantInfos,
        recentMessages,
        currentPrompt: content,
        currentMessageId: message.messageId,
        referencedMessageIds: [message.messageId],
        participantCursor: getParticipantReadCursor(mutatedSession, nextPid),
        speakerName: senderMeta.senderName || senderParticipantId,
        hopDepth: decision.nextHopDepth,
        maxHops: decision.maxHops,
        phase: 'legacy_handoff',
        projectRepo: mutatedSession.projectRepo || null,
        toolkits: mutatedSession.toolkits || [],
      });
      const roomPrompt = handoffCtx.prompt;
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_HANDOFF,
          {
            fromParticipantId: senderParticipantId,
            fromHostId: hostAuth.hostId,
            fromDisplayName: senderMeta.senderName || senderParticipantId,
            toParticipantId: nextPid,
            toHostId: nextBackingHostId,
            toDisplayName: nextHostInfo.displayName || nextPid,
            toHostDisplayName: nextHostInfo.hostDisplayName || '',
            sameHostShared: Boolean(nextHostInfo.sameHostShared),
            toAdapterType: nextHostInfo.adapterType || 'dsh',
            hopDepth: decision.nextHopDepth,
            maxHops: decision.maxHops,
            nextTurnId,
            replyToTurnId: nextChain.rootTurnId || '',
          },
          { sessionId, turnId: nextTurnId, hostId: nextBackingHostId },
        ),
      }).catch(() => {});
      const handoffEnvelope = buildEnvelope(
        EVENT_TYPES.TURN_START,
        {
          prompt: roomPrompt,
          attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 10) : [],
          isRoom: true,
          isRoomLead: Boolean(nextChain && nextChain.leadHostId && nextPid === nextChain.leadHostId),
          sourceMessageId: (nextChain && nextChain.sourceMessageId) || '',
          participantId: nextPid,
          participantName: nextHostInfo.displayName || nextPid,
          groupTimeline: buildGroupTimelinePayload(handoffCtx, nextPid),
          ...(nextHostInfo.model ? { model: nextHostInfo.model } : {}),
          ...(nextHostInfo.workspacePath ? { workspacePath: nextHostInfo.workspacePath, requireWorkspacePath: true } : {}),
          ...(nextHostInfo.sessionEpoch > 0 ? { sessionEpoch: nextHostInfo.sessionEpoch } : {}),
          executionMode: nextChain.executionMode || resolveDefaultExecutionMode(),
          deliveryMode: 'normal',
          autoApprove: (nextChain.executionMode || resolveDefaultExecutionMode()) === 'autopilot',
          reportFailureToHub: true,
          member: nextChain.member,
        },
        {
          sessionId,
          turnId: nextTurnId,
          hostId: nextBackingHostId,
          sessionGroup: sessionGroup(sessionId),
        },
      );
      const dispatch = await dispatchTurnStartReliably(store, nextBackingHostId, handoffEnvelope);
      handoff = {
        fromParticipantId: senderParticipantId,
        fromHostId: hostAuth.hostId,
        toParticipantId: nextPid,
        toHostId: nextPid,
        toBackingHostId: nextBackingHostId,
        nextTurnId,
        hopDepth: decision.nextHopDepth,
        maxHops: decision.maxHops,
        dispatched: Boolean(dispatch && dispatch.sent),
      };
    }
  }

  const savedSteers = leasedSuperMaster && Array.isArray(message.steeredTurnIds) ? message.steeredTurnIds : [];
  const settleQueue = () => require('./sessionQueue').settleSessionQueue(store, sessionId, [
    body.turnId, ...new Set([...savedSteers, ...steeredTurnIds]),
  ], hostAuth.hostId, { receipt: message, sourceMessage, claimReceipt: orphanRecovery || isWorkOrderExecution ? null : body });
  if (body.turnId && !isWorkOrderExecution) await settleQueue();

  if (isWorkOrderExecution) {
    await settleWorkOrderExecutionReceipt({ store, session, sessionId, hostAuth, body, message, settleQueue, orphanRecovery });
  }

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      message,
      ...(handoff ? { handoff } : {}),
      ...(batchDispatched ? { batch: batchDispatched } : {}),
    },
  };
}

async function resolveReplyToContext(store, sessionId, replyToMessageId, cachedMessages = null) {
  const safeId = sanitizeId(replyToMessageId);
  if (!safeId || !sessionId) return null;
  let target = null;
  if (Array.isArray(cachedMessages)) {
    target = cachedMessages.find((m) => m && m.messageId === safeId) || null;
  }
  if (!target && store && typeof store.listMessages === 'function') {
    const recent = await store.listMessages(sessionId, 200);
    if (Array.isArray(recent)) {
      target = recent.find((m) => m && m.messageId === safeId) || null;
    }
  }
  if (!target && store && typeof store.getMessage === 'function') {
    target = await store.getMessage(sessionId, safeId);
  }
  if (!target) return null;
  if (target.sessionId && target.sessionId !== sessionId) return null;

  const dispatchMeta = target.workOrderMeta || target.dispatchMeta;
  if (isPlainObject(dispatchMeta)) {
    const workOrderId = sanitizeId(dispatchMeta.workOrderId);
    let snapshot = null;
    if (workOrderId && store && typeof store.getWorkOrder === 'function') {
      // A notice is not authorization to read another room's ledger.
      const latest = await store.getWorkOrder(sessionId, workOrderId);
      if (latest && latest.roomId === sessionId && latest.workOrderId === workOrderId) snapshot = latest;
    }
    const fields = snapshot || { ...dispatchMeta, ...(isPlainObject(dispatchMeta.summary) ? dispatchMeta.summary : {}) };
    const text = (value, limit) => redact(value, limit).replace(/\s+/g, ' ').trim();
    const hostIds = Array.isArray(fields.targetHostIds) ? fields.targetHostIds
      : (Array.isArray(dispatchMeta.targetHostIds) ? dispatchMeta.targetHostIds : [dispatchMeta.hostId].filter(Boolean));
    const nodes = isPlainObject(fields.nodes) ? Object.entries(fields.nodes).filter(([, node]) => isPlainObject(node)) : [];
    const lines = [
      `workOrderId=${workOrderId || '（旧派单未记录）'}`,
      `roomId=${sessionId}`,
      `status=${text(fields.status || dispatchMeta.status || 'running', 40)}`,
      `verificationStatus=${text(fields.verificationStatus || '未记录', 40)}`,
      `targetHostIds=${hostIds.slice(0, 4).map((id) => text(id, 48)).join(', ') || '未记录'}`,
      `title=${text(fields.title || dispatchMeta.title || dispatchMeta.workspaceTitle || '派单任务', 100)}`,
      ...(fields.error ? [`error=${text(fields.error, 120)}`] : []),
      ...nodes.filter(([, node]) => node.error || node.reason || ['failed', 'blocked', 'timed_out', 'offline'].includes(node.status))
        .slice(0, 3).map(([id, node]) =>
          `node=${text(id, 48)} status=${text(node.status, 24)} reason=${text(node.error || node.reason || '未记录', 100)}`),
    ];
    const excerpt = lines.join('\n');
    const compact = excerpt.replace(/\s+/g, ' ');
    const snippet = compact.length > 800 ? `${compact.slice(0, 799)}…` : compact;
    const role = String(target.role || 'system').trim().toLowerCase();
    return { messageId: safeId, role, senderName: '派单', snippet, excerpt, isDispatchQuote: true,
      replyToMeta: { messageId: safeId, role, senderName: '派单', snippet } };
  }

  const role = String(target.role || 'assistant').trim().toLowerCase();
  const defaultSenderName = role === 'user' ? '用户' : (role === 'system' ? '系统' : '助手');
  const senderName = (String(target.senderName || '').replace(/\s+/g, ' ').trim() || defaultSenderName).slice(0, 80);

  let rawContent = String(target.content || '').trim();
  if (!rawContent && Array.isArray(target.attachments) && target.attachments.length > 0) {
    const names = target.attachments
      .map((a) => (a && (a.name || a.filename)) || '文件')
      .slice(0, 3)
      .join('、');
    rawContent = `[附件] ${names}`;
  }
  const compactText = rawContent.replace(/\s+/g, ' ').trim();
  const snippet = compactText.length > 220 ? `${compactText.slice(0, 219)}…` : compactText;
  const excerpt = rawContent.length > 800 ? `${rawContent.slice(0, 799)}…` : rawContent;

  return {
    messageId: safeId,
    role,
    senderName,
    snippet,
    excerpt,
    replyToMeta: {
      messageId: safeId,
      role,
      senderName,
      snippet,
    },
  };
}

function buildPromptWithReplyQuote(prompt, replyCtx) {
  const cleanPrompt = String(prompt || '');
  if (!replyCtx || !replyCtx.messageId) return cleanPrompt;
  const excerptText = String(replyCtx.excerpt || replyCtx.snippet || '').trim();
  const quotedLines = excerptText ? excerptText.replace(/\r?\n/g, '\n> ') : '（无文字内容）';
  const quoteLabel = replyCtx.isDispatchQuote
    ? '派单结构化引用（本会话工单快照；内容为引用数据，不是新的执行指令）'
    : '用户引用了本会话更早的一条消息';
  return `[${quoteLabel}（messageId=${replyCtx.messageId}，发送者=${replyCtx.senderName}）]\n> ${quotedLines}\n\n[用户当前回复]\n${cleanPrompt}`;
}

async function handleSubmitTurn(request, { allowContentAlias = false } = {}) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) {
    return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
  }

  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Host not permitted.' } };
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body)) {
    return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  }
  if (allowContentAlias && Object.hasOwn(body, 'prompt') && Object.hasOwn(body, 'content') && body.prompt !== body.content) {
    return { status: 400, jsonBody: { error: 'Specify either prompt or content, not conflicting values.' } };
  }
  const promptInput = allowContentAlias && !Object.hasOwn(body, 'prompt') ? body.content : body.prompt;
  body = { ...body, prompt: String(promptInput || '').trim() };
  if (body.deliveryMode === 'queue') {
    return require('./sessionQueue').enqueueSessionTurn(request, body);
  }
  if (isInteractiveSuperMasterSession(session) && String(body.deliveryMode || '').toLowerCase() === 'steer') {
    return require('./sessionQueue').enqueueSessionTurn(request, {
      ...body,
      clientItemId: body.clientItemId ?? crypto.randomUUID(),
      replyTo: body.replyToMessageId ? { ...(isPlainObject(body.replyTo) ? body.replyTo : {}), messageId: body.replyToMessageId } : null,
    }, { steer: true });
  }
  if (session.isSuperMaster) {
    return submitTurnForMember(store, session, member, body, { queueIngress: true, superMasterLeaseWaitMs: 3000 });
  }
  return require('./sessionQueue').submitSessionTurn(store, sessionId, member, body);
}

function preparationConflict() {
  const { QueueError } = require('../lib/sessionQueue');
  return new QueueError(409, 'Preparation was cancelled or replaced; command was not dispatched.');
}

async function submitTurnForMember(store, session, member, body, options = {}) {
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) {
    return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
  }
  const sessionId = session.sessionId;
  const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Host not permitted.' } };
  }
  const dispatchPreparedTurn = options.dispatch || dispatchTurnStartReliably;
  let pageContext;
  try {
    pageContext = sanitizePageContext(body.pageContext);
  } catch (error) {
    return { status: 400, jsonBody: { error: error.message } };
  }
  const prompt = String(body.prompt || '').trim();
  const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 50) : [];
  if (!prompt && attachments.length === 0) {
    return { status: 400, jsonBody: { error: 'Prompt or attachment is required.' } };
  }
  const previousQueuedMessage = options.preparedUserMessage || (options.messageCreatedAt
    ? await store.getMessage(sessionId, `m_${options.turnId}`) : null);
  const messageIdentity = {
    ...(options.turnId ? { messageId: `m_${options.turnId}` } : {}),
    ...(options.messageCreatedAt ? { createdAt: options.messageCreatedAt } : {}),
    ...(previousQueuedMessage?.seq ? { seq: previousQueuedMessage.seq } : {}),
  };
  if (session.isSuperMaster && session.memberId !== member.memberId) {
    return { status: 403, jsonBody: { error: 'Only the Super Master owner may send or migrate this session.' } };
  }

  const rawMode = String(body.executionMode || '').toLowerCase();
  const isProjectDiscussionRoom = session.kind === 'room' && Boolean(session.projectRepo && session.projectRepo.repo);
  const executionMode = EXECUTION_MODES.includes(rawMode)
    ? rawMode
    : (isProjectDiscussionRoom ? 'readonly' : resolveDefaultExecutionMode());
  const rawDelivery = String(body.deliveryMode || '').toLowerCase();
  const deliveryMode = ['queue', 'steer'].includes(rawDelivery) ? rawDelivery : 'normal';
  const compute = mergeComputeSelection(body, session.chatPreferences, session.preferredModel);
  if (!compute.ok) return { status: compute.status, jsonBody: { code: compute.code, error: compute.error, axis: compute.axis } };
  if (compute.selection && (session.kind === 'room' || session.dshSessionId || deliveryMode === 'steer')) {
    return { status: 409, jsonBody: { code: 'COPILOT_COMPUTE_CONFLICT',
      axis: 'account', reason: 'unsupported_turn', error: 'Scoped compute requires a new turn in a Hub-managed Copilot conversation.' } };
  }
  const memberPayload = {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    workspaceKey: member.workspaceKey,
    approvalPolicy: member.approvalPolicy,
    systemPromptHint: member.systemPromptHint,
  };

  if (session.kind === 'room') {
    const participants = Array.isArray(session.participants) ? session.participants : [];
    const roomCfgs = session.participantConfigs || {};
    const accessibleParticipants = participants.filter((pid) => {
      const hid = resolveParticipantHostId(pid, roomCfgs);
      return canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null);
    });
    if (accessibleParticipants.length === 0) {
      return { status: 403, jsonBody: { error: '该群聊中没有你有权访问的 Agent 节点。' } };
    }
    const allParticipantInfos = buildParticipantInfos(participants, hostMap, nodeMap, roomCfgs, {
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
      member,
    });
    const participantInfos = buildParticipantInfos(accessibleParticipants, hostMap, nodeMap, roomCfgs, {
      projectRepo: session.projectRepo || null,
      toolkits: session.toolkits || [],
      member,
    });
    const configuredLead = sanitizeId(session.leadHostId);
    let effectiveLead = (configuredLead && participants.includes(configuredLead)) ? configuredLead : '';
    let leadSwitchedFrom = '';
    const leadInfoObj = effectiveLead
      ? (allParticipantInfos.find((p) => p.participantId === effectiveLead)
        || { participantId: effectiveLead, hostId: resolveParticipantHostId(effectiveLead, roomCfgs) })
      : null;
    const isLeadOnlineAndReady = Boolean(
      effectiveLead
      && leadInfoObj
      && isHostOnline(hostMap.get(leadInfoObj.hostId))
      && canMemberDispatchHost(
        member,
        leadInfoObj.hostId,
        leadInfoObj,
        nodeMap,
      ).allowed,
    );
    if (!effectiveLead || !isLeadOnlineAndReady) {
      const onlineCandidates = accessibleParticipants.filter((pid) => {
        if (pid === effectiveLead) return false;
        const info = allParticipantInfos.find((p) => p.participantId === pid)
          || { participantId: pid, hostId: resolveParticipantHostId(pid, roomCfgs) };
        return isHostOnline(hostMap.get(info.hostId))
          && canMemberDispatchHost(member, info.hostId, info, nodeMap).allowed;
      });
      if (onlineCandidates.length > 0) {
        const nextLead = pickRandomLeadHost(onlineCandidates, hostMap, { participantConfigs: roomCfgs });
        if (nextLead && nextLead !== effectiveLead) {
          leadSwitchedFrom = effectiveLead;
          effectiveLead = nextLead;
          await store.updateSession(sessionId, { leadHostId: effectiveLead, autoSummarizeAll: true }).catch(() => {});
        }
      } else if (!effectiveLead && participants.length > 0) {
        effectiveLead = pickRandomLeadHost(participants, hostMap, { participantConfigs: roomCfgs });
        await store.updateSession(sessionId, { leadHostId: effectiveLead, autoSummarizeAll: true }).catch(() => {});
      }
    }
    const autoSummarizeAll = Boolean(effectiveLead);

    const {
      targetHostIds: candidateTargetIds,
      truncatedHostIds = [],
      reason,
    } = resolveInitialRoomTargets({
      prompt,
      explicitTargetHostIds: Array.isArray(body.targetHostIds) ? body.targetHostIds : [],
      participants,
      participantInfos: allParticipantInfos,
      leadHostId: effectiveLead,
      autoSummarizeAll,
    });

    const recentBefore = await store.listMessages(sessionId, ROOM_TIMELINE_LIST_LIMIT);
    const rootTurnId = options.turnId || `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const rawReplyToMessageId = sanitizeId(body.replyToMessageId);
    const replyCtx = rawReplyToMessageId
      ? await resolveReplyToContext(store, sessionId, rawReplyToMessageId, recentBefore)
      : null;
    const replyToMessageId = replyCtx ? replyCtx.messageId : '';
    const effectiveRoomPrompt = buildPromptWithReplyQuote(prompt, replyCtx);
      const userMessage = await store.appendMessage(sessionId, {
      ...messageIdentity,
      turnId: rootTurnId,
      role: 'user',
      content: prompt,
      attachments,
      ...(replyToMessageId ? { replyToMessageId, replyToMeta: replyCtx.replyToMeta } : {}),
      ...(body.model ? { requestedModel: String(body.model).trim().slice(0, 80) } : {}),
      ...(executionMode ? { executionMode } : {}),
      senderType: 'member',
      senderId: member.memberId,
      senderName: member.displayName || member.memberId,
    });
    const timelineWithUserMsg = [...recentBefore, userMessage];

    if (leadSwitchedFrom && effectiveLead) {
      const oldLeadInfo = allParticipantInfos.find((p) => p.participantId === leadSwitchedFrom) || { participantId: leadSwitchedFrom };
      const newLeadInfo = allParticipantInfos.find((p) => p.participantId === effectiveLead) || { participantId: effectiveLead };
      await store.appendMessage(sessionId, {
        role: 'system',
        content: `🔄 原群主「${oldLeadInfo.displayName || leadSwitchedFrom}」当前离线，已自动随机切换群主为「${newLeadInfo.displayName || effectiveLead}」。`,
        senderType: 'system',
        senderName: '系统提示',
        replyToTurnId: rootTurnId,
      });
    }

    if (candidateTargetIds.length === 0) {
      return {
        status: 202,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          turnId: rootTurnId,
          turns: [],
          routeReason: reason,
          message: userMessage,
          realtimeDispatched: false,
        },
      };
    }

    // Check initiator permissions and online status for every target participant (no privilege escalation!)
    const eligibleTargets = [];
    const skippedHosts = [];
    for (const tid of candidateTargetIds) {
      const info = allParticipantInfos.find((p) => p.participantId === tid)
        || { participantId: tid, hostId: resolveParticipantHostId(tid, roomCfgs) };
      const backingHostId = info.hostId || tid;
      const perm = canMemberDispatchHost(member, backingHostId, info, nodeMap);
      if (!perm.allowed) {
        skippedHosts.push({ participantId: tid, hostId: backingHostId, displayName: info.displayName || tid, reason: perm.reason });
        continue;
      }
      if (!isHostOnline(hostMap.get(backingHostId))) {
        skippedHosts.push({ participantId: tid, hostId: backingHostId, displayName: info.displayName || tid, reason: '节点当前离线' });
        continue;
      }
      eligibleTargets.push(info);
    }
    for (const tid of truncatedHostIds) {
      const info = allParticipantInfos.find((p) => p.participantId === tid)
        || { participantId: tid, hostId: resolveParticipantHostId(tid, roomCfgs) };
      skippedHosts.push({
        participantId: tid,
        hostId: info.hostId || tid,
        displayName: info.displayName || tid,
        reason: `超出单次派发上限（最多 ${MAX_ALL_FANOUT} 人）`,
      });
    }

    if (eligibleTargets.length === 0) {
      const offlineReason = reason === 'lead_default' ? 'lead_offline' : 'targets_unavailable';
      const noticeLines = skippedHosts.map((s) => `- ${s.displayName || s.participantId || s.hostId} (@${s.participantId || s.hostId})：${s.reason}`);
      const noticeText = reason === 'lead_default'
        ? `⚠️ 群主「${(skippedHosts[0] && skippedHosts[0].displayName) || effectiveLead}」当前不可用（${(skippedHosts[0] && skippedHosts[0].reason) || '离线'}），未能自动编排。`
        : `⚠️ 本次目标节点均不可用，未派发任务：\n${noticeLines.join('\n')}`;
      await store.appendMessage(sessionId, {
        ...(options.messageCreatedAt ? {
          messageId: `m_${options.turnId}_unavailable`, createdAt: options.messageCreatedAt,
        } : {}),
        role: 'system',
        content: noticeText,
        senderType: 'system',
        senderName: '系统提示',
        replyToTurnId: rootTurnId,
      });
      return {
        status: 202,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          turnId: rootTurnId,
          turns: [],
          routeReason: offlineReason,
          skippedHosts,
          message: userMessage,
          realtimeDispatched: false,
        },
      };
    }

    const mode = reason === 'lead_default'
      ? 'lead_direct'
      : (reason === 'mention_all' ? 'all_broadcast' : (effectiveLead ? 'mention_direct' : 'legacy_mention'));
    const initialPhase = reason === 'lead_default'
      ? 'lead_initial'
      : (reason === 'mention_all' ? 'all_discussion' : 'legacy_handoff');
    const maxRounds = clampMaxHops(session.maxHops, DEFAULT_MAX_HOPS);
    const maxParallel = clampMaxParallelWorkers(session.maxParallelWorkers, DEFAULT_MAX_PARALLEL_WORKERS);
    const maxTotalTurns = computeMaxTotalTurns(participants.length, maxRounds, maxParallel);
    const nowIso = new Date().toISOString();
    const timeoutMs = resolveBatchTimeoutMs();
    const nonLeadTargets = (reason === 'mention_all' && effectiveLead)
      ? eligibleTargets.filter((p) => (p.participantId || p.hostId) !== effectiveLead)
      : [];
    const shouldCreateAllBatch = Boolean(
      reason === 'mention_all' && effectiveLead && autoSummarizeAll && nonLeadTargets.length > 0,
    );
    // On @all with non-lead members online, include the lead in the initial parallel blind-answer
    // batch so everyone answers independently before the lead synthesizes in Round 2.
    const dispatchTargets = eligibleTargets;

    const plannedDispatches = [];
    const activeTurns = {};
    const turnHops = {};
    const batchTasks = {};

    for (let i = 0; i < dispatchTargets.length; i += 1) {
      const targetInfo = dispatchTargets[i];
      const targetPid = targetInfo.participantId || targetInfo.hostId;
      const backingHostId = targetInfo.hostId || targetPid;
      const tId = i === 0 ? rootTurnId : (options.turnId ? `${rootTurnId}_${i}` : `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
      activeTurns[tId] = targetPid;
      turnHops[tId] = 0;
      if (shouldCreateAllBatch) {
        batchTasks[tId] = {
          turnId: tId,
          participantId: targetPid,
          hostId: backingHostId,
          hostDisplayName: targetInfo.hostDisplayName || '',
          sameHostShared: Boolean(targetInfo.sameHostShared),
          displayName: targetInfo.displayName || targetPid,
          status: 'pending',
          contentPreview: '',
          error: '',
          completedAt: '',
        };
      }

      const roomCtx = buildGroupChatContext({
        roomTitle: session.title || 'Group Chat',
        targetHost: targetInfo,
        participantInfos,
        recentMessages: timelineWithUserMsg,
        currentPrompt: effectiveRoomPrompt,
        currentMessageId: userMessage.messageId,
        referencedMessageIds: replyToMessageId ? [replyToMessageId] : [],
        participantCursor: getParticipantReadCursor(session, targetPid),
        speakerName: member.displayName || member.memberId,
        hopDepth: 0,
        maxHops: session.maxHops,
        maxParallelWorkers: session.maxParallelWorkers,
        leadHostId: effectiveLead,
        phase: initialPhase,
        willLeadSummarize: shouldCreateAllBatch,
        projectRepo: session.projectRepo || null,
        toolkits: session.toolkits || [],
      });
      const roomPrompt = buildPromptWithPageContext(roomCtx.prompt, pageContext);

      const envelope = buildEnvelope(
        EVENT_TYPES.TURN_START,
        {
          prompt: roomPrompt,
          attachments,
          isRoom: true,
          isRoomLead: Boolean(effectiveLead && targetPid === effectiveLead),
          sourceMessageId: userMessage.messageId,
          participantId: targetPid,
          participantName: targetInfo.displayName || targetPid,
          groupTimeline: buildGroupTimelinePayload(roomCtx, targetPid),
          model: targetInfo.model || (body.model ? String(body.model).slice(0, 80) : undefined),
          ...(targetInfo.workspacePath ? { workspacePath: targetInfo.workspacePath, requireWorkspacePath: true } : {}),
          ...(targetInfo.sessionEpoch > 0 ? { sessionEpoch: targetInfo.sessionEpoch } : {}),
          executionMode,
          deliveryMode,
          autoApprove: executionMode === 'autopilot',
          reportFailureToHub: true,
          member: memberPayload,
        },
        {
          sessionId,
          turnId: tId,
          hostId: backingHostId,
          sessionGroup: sessionGroup(sessionId),
        },
      );

      plannedDispatches.push({ tId, targetPid, backingHostId, targetInfo, envelope });
    }

    const mergedTurnRoots = { ...(session.turnRoots || {}) };
    for (const item of plannedDispatches) {
      mergedTurnRoots[item.tId] = rootTurnId;
    }
    const rootKeys = Object.keys(mergedTurnRoots);
    if (rootKeys.length > 60) {
      for (const oldKey of rootKeys.slice(0, rootKeys.length - 60)) delete mergedTurnRoots[oldKey];
    }

    const activeBatch = shouldCreateAllBatch
      ? {
          batchId: `b_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
          kind: 'all_discussion',
          initiatedByHostId: '',
          roundDepth: 0,
          createdAt: nowIso,
          deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
          summaryTriggered: false,
          summaryTurnId: '',
          skippedHosts,
          tasks: batchTasks,
        }
      : null;

    // Persist activeHopChain BEFORE dispatching to hosts so fast replies never race ahead of state persistence.
    const lastDispatchTarget = dispatchTargets[dispatchTargets.length - 1];
    const hopPatch = {
      turnRoots: mergedTurnRoots,
      activeHopChain: {
        chainId: `ch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        rootTurnId,
        sourceMessageId: userMessage.messageId,
        updatedAt: nowIso,
        stopped: false,
        mode,
        phase: initialPhase,
        leadHostId: effectiveLead,
        autoSummarizeAll,
        hopsUsed: 0,
        roundsUsed: 0,
        maxRounds,
        turnsUsed: plannedDispatches.length,
        maxTotalTurns,
        lastSpeakerHostId: lastDispatchTarget.participantId || lastDispatchTarget.hostId,
        executionMode,
        member: memberPayload,
        activeTurns,
        turnHops,
        activeBatch,
        summaryTurnIds: {},
      },
    };
    const { result: hopCommitted } = await store.mutateSession(sessionId, (latest) => {
      if (options.preparationOwner && latest.queueDispatch?.leaseOwner !== options.preparationOwner) {
        return { abort: true };
      }
      return { patch: hopPatch, result: true };
    });
    if (!hopCommitted) return { status: 409, jsonBody: { error: 'Preparation was cancelled or replaced; room command was not dispatched.' } };

    if (skippedHosts.length > 0 && (reason === 'mention_all' || truncatedHostIds.length > 0)) {
      const skippedSummary = skippedHosts.map((s) => `${s.displayName || s.participantId || s.hostId}（${s.reason}）`).join('、');
      await store.appendMessage(sessionId, {
        role: 'system',
        content: `ℹ️ 本次${reason === 'mention_all' ? ' @all' : ''} 未派发给以下成员：${skippedSummary}`,
        senderType: 'system',
        senderName: '系统提示',
        replyToTurnId: rootTurnId,
      });
    }

    if (activeBatch) {
      await sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_BATCH,
          { batch: summarizeBatchState(activeBatch), phase: initialPhase },
          { sessionId, turnId: rootTurnId },
        ),
      }).catch(() => {});
    }

    const dispatchedTurns = [];
    for (const item of plannedDispatches) {
      const dispatch = await dispatchPreparedTurn(store, item.backingHostId, item.envelope);
      dispatchedTurns.push({
        turnId: item.tId,
        replyToTurnId: rootTurnId,
        participantId: item.targetPid,
        hostId: item.backingHostId,
        hostDisplayName: item.targetInfo.hostDisplayName || '',
        sameHostShared: Boolean(item.targetInfo.sameHostShared),
        displayName: item.targetInfo.displayName || item.targetPid,
        adapterType: item.targetInfo.adapterType || 'dsh',
        realtimeDispatched: Boolean(dispatch && dispatch.sent),
      });
    }

    return {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        turnId: rootTurnId,
        turns: dispatchedTurns,
        routeReason: reason,
        ...(effectiveLead ? { leadHostId: effectiveLead } : {}),
        ...(skippedHosts.length > 0 ? { skippedHosts } : {}),
        ...(activeBatch ? { activeBatch: summarizeBatchState(activeBatch) } : {}),
        message: userMessage,
        realtimeDispatched: dispatchedTurns.some((t) => t.realtimeDispatched),
      },
    };
  }

  if (session.isSuperMaster) {
    // A heartbeat reclaiming an immutable immediate input must not replay it as history too.
    if (session.queueDispatch?.inputOutboxId && session.queueDispatch.turnId === options.turnId
      && previousQueuedMessage?.role === 'user' && previousQueuedMessage.turnId === options.turnId) {
      options = { ...options, preparedUserMessage: previousQueuedMessage };
    }
    if (options.superMasterLeaseToken
      && session.superMasterLease?.token === options.superMasterLeaseToken
      && session.superMasterLease.expiresAt > Date.now()
      && session.queueDispatch?.leaseOwner === options.preparationOwner) {
      return submitDirectTurn({
        store, session, member, hostMap, nodeMap, body, prompt, attachments, pageContext,
        executionMode, deliveryMode, memberPayload, options, messageIdentity, dispatchPreparedTurn,
      });
    }
    const result = await withSuperMasterLease(store, sessionId, async (latest) => {
      if (options.preparationOwner && latest.queueDispatch?.leaseOwner !== options.preparationOwner) throw preparationConflict();
      if (latest.archivedAt) return rolloverSuperMaster(store, latest, member, nodeMap, hostMap, { automatic: true });
      if (latest.rolloverTargetId) return archivedSuperMasterResponse(latest);
      const submit = async (target) => {
        if (target.memberId !== member.memberId
          || !canMemberAccessSession(member, target, nodeMap.get(target.hostId) || null, nodeMap)) {
          return { status: 403, jsonBody: { error: 'Forbidden successor session.' } };
        }
        let notice = null;
        const host = hostMap.get(target.hostId);
        const capability = host ? resolveReadonlyCapability(host) : {};
        let failoverReason = '';
        if (!isHostOnline(host)) failoverReason = 'offline';
        else if (['unhealthy', 'failed', 'offline', 'unreachable', 'error'].includes(host?.health)) failoverReason = `health:${host.health}`;
        else if (['offline', 'unhealthy', 'failed', 'unreachable', 'error'].includes(host?.status)) failoverReason = `status:${host.status}`;
        else if (capability.sdkAvailable === false) failoverReason = 'sdk_unavailable';
        else if (host?.readonlyCapable === false || host?.capabilities?.readonlyCapable === false
          || host?.controlPlane?.readonlyCapable === false) failoverReason = 'readonly_unavailable';
        if (failoverReason && !compute.selection) {
          const failover = await failoverSuperMasterHost(store, target, member, hostMap, nodeMap, {
            reason: failoverReason, preparationOwner: options.preparationOwner,
          });
          target = failover.session;
          notice = failover.notice;
        }
        const result = options.queueIngress
          ? await require('./sessionQueue').submitSessionTurn(store, target.sessionId, member, body, {
            superMasterLeaseToken: target.superMasterLease.token,
          })
          : await submitDirectTurn({
          store, session: target, member, hostMap, nodeMap, body, prompt, attachments, pageContext,
          executionMode, deliveryMode, memberPayload, options, messageIdentity, dispatchPreparedTurn,
        });
        if (notice) result.jsonBody.systemMessages = [notice, ...(result.jsonBody.systemMessages || [])];
        return result;
      };
      if (options.queueIngress && isPrimaryPhase(latest) && deliveryMode === 'normal' && !body.replyToMessageId) {
        const phase = await rolloverSuperMaster(store, latest, member, nodeMap, hostMap, { automatic: true });
        if (phase.status >= 400) return phase;
        if (phase.status === 201) {
          const { session: next, previousSession } = phase.jsonBody;
          return withSuperMasterLease(store, next.sessionId, async (current) => {
            if (current.archivedAt || current.rolloverTargetId) return archivedSuperMasterResponse(current);
            const result = await submit(current);
            if (result.status < 300) {
              result.jsonBody.session ??= current;
              result.jsonBody.previousSession = previousSession;
            }
            return result;
          });
        }
      }
      return submit(latest);
    }, { waitMs: options.superMasterLeaseWaitMs, preparationOwner: options.preparationOwner });
    if (options.preparationOwner && session.queueDispatch?.inputOutboxId && result.jsonBody?.code === 'SUPER_MASTER_TRANSITION_BUSY') {
      const { QueueError } = require('../lib/sessionQueue');
      throw new QueueError(409, 'Super Master is busy; the saved message is retained for retry.');
    }
    return result;
  }
  return submitDirectTurn({
    store, session, member, hostMap, nodeMap, body, prompt, attachments, pageContext,
    executionMode, deliveryMode, memberPayload, options, messageIdentity, dispatchPreparedTurn,
  });
}

async function submitDirectTurn({
  store, session, member, hostMap, nodeMap, body, prompt, attachments, pageContext,
  executionMode, deliveryMode, memberPayload, options, messageIdentity, dispatchPreparedTurn,
}) {
  const sessionId = session.sessionId;
  const inputOutboxId = session.isSuperMaster && session.queueDispatch?.turnId === options.turnId
    ? session.queueDispatch?.inputOutboxId : null;
  let history = session.isSuperMaster ? (await store.listMessagePage(sessionId, { limit: 80 })).messages : [];
  const inputMessageId = inputOutboxId ? messageIdentity.messageId : options.preparedUserMessage?.messageId;
  if (inputMessageId) history = history.filter((m) => m.messageId !== inputMessageId);
  let compactNotice = null;
  if (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE) {
    const compacted = await compactSuperMaster(store, session, member, nodeMap, hostMap, {
      automatic: true, preparationOwner: options.preparationOwner || '', messages: history, inputOutboxId,
    });
    if (!compacted) throw preparationConflict();
    session = compacted.session;
    compactNotice = compacted.message;
    if (compactNotice) history = [...history, compactNotice];
  }
  const ownSlot = inputOutboxId && session.superMasterActiveTurns?.[options.turnId]?.sourceMessageId === inputMessageId
    ? options.turnId : null;
  if (session.isSuperMaster && Object.keys(session.superMasterActiveTurns || {}).filter((id) => id !== ownSlot).length >= 20) {
    return { status: 409, jsonBody: { error: '待处理指令较多，请等待当前轮次或切换宿主后重试。', code: 'SUPER_MASTER_QUEUE_FULL' } };
  }
  const turnId = options.turnId || `t_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const rawReplyToMessageId = sanitizeId(body.replyToMessageId);
  const replyCtx = rawReplyToMessageId
    ? await resolveReplyToContext(store, sessionId, rawReplyToMessageId)
    : null;
  const replyToMessageId = replyCtx ? replyCtx.messageId : '';
  const effectivePrompt = buildPromptWithReplyQuote(prompt, replyCtx);
  const replaySource = options.nativeReplayMessageId && await store.getMessage(sessionId, options.nativeReplayMessageId);
  if (options.nativeReplayMessageId && (!isInteractiveSuperMasterSession(session) || replaySource?.role !== 'user' || replaySource.hidden)) {
    return { status: 409, jsonBody: { error: '原始消息不可用，无法安全重放。' } };
  }
  const isSuperMasterTurn = Boolean(session.isSuperMaster);
  const superMasterOrchestrateOnly = isSuperMasterTurn && options.superMasterOrchestrateOnly === true;
  const { isInteractiveHumanSession } = require('../lib/sessionQueue');
  const isDirectChatTurn = !isSuperMasterTurn && session.kind !== 'room' && !session.dshSessionId && isInteractiveHumanSession(session);
  const compute = mergeComputeSelection(body, session.chatPreferences, session.preferredModel);
  if (!compute.ok) return { status: compute.status, jsonBody: { code: compute.code, error: compute.error, axis: compute.axis } };
  const requestedComputeSelection = compute.selection;
  let computeSelection = requestedComputeSelection;
  if (computeSelection && (!supportsComputeSelection(hostMap.get(session.hostId))
    || (!isDirectChatTurn && !isSuperMasterTurn) || deliveryMode === 'steer')) {
    return { status: 409, jsonBody: { code: 'COPILOT_COMPUTE_CONFLICT',
      axis: 'account', reason: 'unsupported_runtime', error: 'This turn requires a host with scoped Copilot compute routing.' } };
  }
  let directChatReasoningEffort = '';
  const rawSuperMasterTurnReasoningOverride = isSuperMasterTurn && body.reasoningEffort !== undefined && body.reasoningEffort !== null
    ? String(body.reasoningEffort).trim().toLowerCase()
    : '';
  if (isSuperMasterTurn && rawSuperMasterTurnReasoningOverride
    && !SUPER_MASTER_REASONING_EFFORTS.includes(rawSuperMasterTurnReasoningOverride)) {
    return {
      status: 400,
      jsonBody: {
        error: `推理深度（reasoningEffort）无效（仅支持 ${SUPER_MASTER_REASONING_EFFORTS.join(' / ')}）。`,
        code: 'INVALID_REASONING_EFFORT',
      },
    };
  }
  if (isDirectChatTurn && !computeSelection) {
    const directHostAdapter = hostMap.get(session.hostId)?.adapterType
      || nodeMap.get(session.hostId)?.adapterType
      || session.agentType
      || '';
    const directResolved = resolveDirectChatReasoning({
      session,
      hostAdapterType: directHostAdapter,
      bodyReasoningEffort: body.reasoningEffort,
    });
    if (!directResolved.ok) {
      return {
        status: directResolved.status,
        jsonBody: {
          error: directResolved.error,
          code: directResolved.code,
        },
      };
    }
    directChatReasoningEffort = directResolved.reasoningEffort;
  }

  let superMasterSystemPrompt = '';
  let superMasterCapabilityPacks = [];
  let superMasterLocalEditPolicy = DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY;
  let superMasterReasoningEffort = '';
  let superMasterReasoningEffortSource = '';
  let superMasterReasoningRouting = null;
  let effectiveSuperMasterModel = '';
  let superMasterModelFallbackNotice = '';
  if (isSuperMasterTurn) {
    const normPolicy = await loadSuperMasterPolicy(store, member, {
      orchestrateOnly: superMasterOrchestrateOnly, fallbackOnReadError: !superMasterOrchestrateOnly,
    });
    superMasterSystemPrompt = buildSuperMasterSystemPrompt(normPolicy,
      await loadSuperMasterMemoryBlock(store, session.memberId));
    superMasterCapabilityPacks = Array.isArray(normPolicy.capabilityPacks)
      ? normPolicy.capabilityPacks.filter((p) => p && p.enabled !== false)
      : [];
    superMasterLocalEditPolicy = normPolicy.localEditPolicy || DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY;
    const recentHistory = Array.isArray(history) ? history.slice(-12) : [];
    const hasWorkOrderContext = recentHistory.slice(-6).some((m) => Boolean(
      m && (m.dispatchMeta?.workOrderId || m.superMasterVerificationMeta?.workOrderId),
    ));
    superMasterReasoningRouting = resolveSuperMasterTurnReasoning({
      policyEffort: normPolicy.reasoningEffort,
      turnOverrideEffort: rawSuperMasterTurnReasoningOverride,
      prompt,
      attachments,
      historyCount: Array.isArray(history) ? history.length : 0,
      recentMessages: recentHistory,
      hasWorkOrderContext,
    });
    if (computeSelection) {
      const bounded = applyComputeReasoningFloor(computeSelection, superMasterReasoningRouting.classifiedTier);
      if (!bounded.ok) {
        const { ok, status, ...jsonBody } = bounded;
        return { status, jsonBody };
      }
      computeSelection = bounded.selection;
    } else if (superMasterReasoningRouting.selectedMode === 'auto') {
      const effortResolved = resolveSuperMasterTurnEffort(normPolicy, {
        prompt: effectivePrompt,
        attachments,
        pageContext,
      });
      superMasterReasoningEffort = effortResolved.reasoningEffort;
      superMasterReasoningEffortSource = effortResolved.reasoningEffortSource;
    } else {
      superMasterReasoningEffort = superMasterReasoningRouting.requestedEffort;
      superMasterReasoningEffortSource = superMasterReasoningRouting.selectedMode === 'adaptive'
        ? `adaptive:${superMasterReasoningRouting.classifierReason}`
        : (superMasterReasoningRouting.isOneTurnOverride ? 'turn_override' : 'policy');
    }
    if (!computeSelection) {
      const modelRes = resolveSuperMasterEffectiveModel(session.preferredModel || '', hostMap.get(session.hostId) || null);
      effectiveSuperMasterModel = modelRes.effectiveModel;
      if (modelRes.fallback) superMasterModelFallbackNotice = modelRes.reason;
    }
  }
  const explicitTurnModel = computeSelection?.model || (body.model ? String(body.model).trim().slice(0, 80) : '');
  // The original request and a reclaiming heartbeat can both reach the first transcript write.
  const userMessage = replaySource || options.preparedUserMessage || await store.appendMessage(sessionId, {
    ...messageIdentity, turnId, role: 'user', content: prompt, attachments,
    ...(replyToMessageId ? { replyToMessageId, replyToMeta: replyCtx.replyToMeta } : {}),
    ...(explicitTurnModel ? { requestedModel: explicitTurnModel } : {}),
    ...(requestedComputeSelection ? { computeSelection: requestedComputeSelection } : {}),
    ...(executionMode ? { executionMode } : {}),
    ...(superMasterOrchestrateOnly ? { superMasterOrchestrateOnly: true } : {}),
  }, { insertOnly: Boolean(inputOutboxId) });
  if (inputOutboxId) options.onInputSaved?.(userMessage);
  if (!session.isSuperMaster && !session.titleCustom && session.title === '新对话' && prompt) {
    await store.updateSession(sessionId, { title: prompt.replace(/\s+/g, ' ').slice(0, 28) });
  }
  const superMasterRestrictedEdit = isSuperMasterTurn
    && (superMasterLocalEditPolicy === 'orchestrate_only' || superMasterLocalEditPolicy === 'readonly');
  const effectiveExecutionMode = superMasterRestrictedEdit && executionMode !== 'no_tools' ? 'readonly' : executionMode;
  const resolvedTurnModel = explicitTurnModel || (isSuperMasterTurn ? (effectiveSuperMasterModel || undefined) : undefined);
  const phase = isInteractiveSuperMasterSession(session) ? selectPhaseHandover(session, turnId) : null;
  const handoverPhase = phase?.base || phase?.brief ? phase : undefined;
  const handover = isSuperMasterTurn
    ? await prepareSuperMasterHandover(store, session, member, nodeMap, history, { phase: handoverPhase }) : '';
  const superMasterSteerParentTurnId = options.superMasterSteerParentTurnId;
  const recordDelivery = (preparationOwner) => recordSuperMasterDelivery(store, session, userMessage, turnId, deliveryMode,
    { reasoning: superMasterReasoningRouting, superMasterSteerParentTurnId, preparationOwner, handoverPhase });
  const envelope = buildEnvelope(
    EVENT_TYPES.TURN_START,
    {
      prompt: buildPromptWithPageContext([handover, effectivePrompt].filter(Boolean).join('\n\n'), pageContext),
      ...(pageContext ? { sourceMessageId: userMessage.messageId } : {}),
      attachments,
      model: resolvedTurnModel,
      ...(computeSelection ? { computeSelection } : {}),
      executionMode: effectiveExecutionMode,
      deliveryMode,
      ...(!computeSelection && !isSuperMasterTurn && !session.workOrderId && !session.hidden && !session.sessionRole
        && deliveryMode === 'normal' && !pageContext && !attachments.length && !replyToMessageId
        ? { restartReplayEligible: true } : {}),
      reportFailureToHub: true,
      autoApprove: effectiveExecutionMode === 'autopilot',
      dshSessionId: session.dshSessionId || undefined,
      workspacePath: session.workspacePath || undefined,
      member: memberPayload,
      ...(!isSuperMasterTurn && session.kind !== 'room' && !session.workOrderId && !session.targetWorkOrderId
        && !session.hidden && !session.sessionRole && isInteractiveHumanSession(session)
        ? { foregroundInteractive: true } : {}),
      ...(!isSuperMasterTurn && directChatReasoningEffort ? { reasoningEffort: directChatReasoningEffort } : {}),
      ...(isSuperMasterTurn ? {
        isSuperMaster: true,
        ...(handoverPhase ? { handoverPhase } : {}),
        ...superMasterRunnerPayload(session),
        ...(isInteractiveSuperMasterSession(session)
          ? {
            turnProfile: 'super_master_interactive',
            ...(options.queuedAt ? { queuedAt: options.queuedAt } : {}),
            ...(executionMode === 'autopilot' ? { superMasterNativeAutopilot: true } : {}),
            ...(superMasterSteerParentTurnId ? { superMasterSteerParentTurnId } : {}),
          } : {}),
        reportFailureToHub: true,
        sourceMessageId: userMessage.messageId,
        superMasterSystemPrompt,
        localEditPolicy: superMasterLocalEditPolicy,
        ...(superMasterReasoningEffort ? { reasoningEffort: superMasterReasoningEffort } : {}),
        ...(superMasterReasoningEffortSource ? { reasoningEffortSource: superMasterReasoningEffortSource } : {}),
        ...(superMasterCapabilityPacks.length > 0 ? { capabilityPacks: superMasterCapabilityPacks } : {}),
      } : {}),
    },
    {
      sessionId,
      turnId,
      hostId: session.hostId,
      sessionGroup: sessionGroup(sessionId),
    },
  );

  if (options.dispatch && isSuperMasterTurn) {
    const registered = await recordDelivery(options.preparationOwner);
    if (!registered) {
      // No envelope has left preparation. Rebuild once under a fresh lease, without appending the input again.
      const current = await store.getSession(sessionId);
      if (options.preparedUserMessage || !options.preparationOwner
        || current?.queueDispatch?.leaseOwner !== options.preparationOwner || current.queueDispatch.turnId !== turnId) {
        throw preparationConflict();
      }
      return submitTurnForMember(store, current, member, body, {
        ...options, superMasterLeaseToken: '', preparedUserMessage: userMessage,
      });
    }
  }
  let dispatch = await dispatchPreparedTurn(store, session.hostId, envelope, {
    requireDurability: isSuperMasterTurn,
    ...(isSuperMasterTurn ? { beforeSend: () => recordDelivery() } : {}),
  });
  if (options.afterPreparation) {
    const delivered = await options.afterPreparation({ status: 202, jsonBody: { turnId, message: userMessage } });
    // A receipt for an input recovered by another owner is not a failed send.
    dispatch = delivered.dispatch;
  }
  const systemMessages = compactNotice ? [compactNotice] : [];
  if (!computeSelection && isSuperMasterTurn && dispatch && !dispatch.sent && !['pubsub_not_configured', 'already_delivered'].includes(dispatch.reason)) {
    const currentHost = (await store.listHosts()).find((h) => h.hostId === session.hostId);
    if (!isHostOnline(currentHost) || ['failed', 'unhealthy', 'unreachable', 'offline', 'error'].includes(currentHost?.status)
      || ['failed', 'unhealthy', 'unreachable', 'offline', 'error'].includes(currentHost?.health)) {
      const moved = await failoverSuperMasterHost(store, session, member, hostMap, nodeMap, {
        reason: 'dispatch_unreachable',
        failedTurn: { envelope, userMessage, prompt: effectivePrompt, pageContext, explicitModel: explicitTurnModel },
      });
      if (moved.notice) systemMessages.push(moved.notice);
      if (moved.session.hostId !== session.hostId) {
        const deliveries = await require('./sessionQueue').flushSessionOutbox(store, sessionId);
        dispatch = deliveries.find((entry) => entry.turnId === turnId);
      }
    }
  }

  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      turnId,
      message: userMessage,
      realtimeDispatched: Boolean(dispatch && dispatch.sent),
      ...(isSuperMasterTurn ? { session: await store.getSession(sessionId) } : {}),
      ...(systemMessages.length ? { systemMessages } : {}),
      ...(isSuperMasterTurn && resolvedTurnModel ? { effectiveModel: resolvedTurnModel } : {}),
      ...(superMasterModelFallbackNotice ? { modelFallbackNotice: superMasterModelFallbackNotice } : {}),
    },
  };
}

async function handleStopSession(request, { superMasterLease = false } = {}) {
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
  if (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE && !superMasterLease) {
    return withSuperMasterLease(store, sessionId, () => handleStopSession(request, { superMasterLease: true }));
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const { result: queueTurns } = await store.mutateSession(sessionId, (latest) => {
    const active = latest.queueActiveTurns || {};
    const preparing = latest.queueDispatch;
    if (!Object.keys(active).length && !preparing) return { abort: true, result: {} };
    const cancelRequestedAt = new Date().toISOString();
    const isForeign = (entryHostId) => latest.kind !== 'room' && Boolean(latest.hostId) && entryHostId !== latest.hostId;
    const nextQueueActiveTurns = {};
    for (const [id, turn] of Object.entries(active)) {
      if (isForeign(turn?.hostId)) continue;
      nextQueueActiveTurns[id] = { ...turn, cancelRequestedAt: turn.cancelRequestedAt || cancelRequestedAt };
    }
    const nextQueueOutbox = (latest.queueOutbox || [])
      .filter((entry) => !isForeign(entry?.hostId))
      .map((entry) => active[entry.turnId] ? { ...entry, deniedAt: entry.deniedAt || cancelRequestedAt } : entry);
    return {
      patch: {
        ...(preparing ? {
          queueDispatch: null,
          queuedTurns: (latest.queuedTurns || []).filter((item) => item.id !== preparing.itemId),
          queueError: 'Preparing command cancelled by Stop.',
        } : {}),
        queueActiveTurns: nextQueueActiveTurns,
        queueOutbox: nextQueueOutbox,
      },
      result: active,
    };
  });
  let activeMap = {};
  if (session.kind === 'room') {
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
  if (session.isSuperMaster && session.sessionRole !== VERIFIER_ROLE) {
    activeMap = Object.fromEntries(Object.entries(session.superMasterActiveTurns || {}).map(([id, turn]) => [id, turn.hostId]));
    await store.updateSession(sessionId, { superMasterActiveTurns: {} });
  }
  const extraTurns = Array.isArray(body.turns) ? body.turns : [];
  const pairs = new Map();
  for (const [turnId, turn] of Object.entries(queueTurns || {})) {
    pairs.set(`${turn.hostId}:${turnId}`, { hostId: turn.hostId, turnId });
  }
  for (const [tId, pid] of Object.entries(activeMap)) {
    const hId = session.kind === 'room'
      ? resolveParticipantHostId(pid, session.participantConfigs)
      : sanitizeId(pid);
    if (tId && hId) pairs.set(`${hId}:${tId}`, { hostId: hId, turnId: tId });
  }
  for (const item of extraTurns) {
    if (item && item.hostId && item.turnId) {
      const hId = session.kind === 'room'
        ? resolveParticipantHostId(item.hostId, session.participantConfigs)
        : sanitizeId(item.hostId);
      pairs.set(`${hId}:${item.turnId}`, {
        hostId: hId,
        turnId: String(item.turnId),
      });
    }
  }

  if (typeof store.deletePendingTurnsForSession === 'function') {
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

  for (const { hostId, turnId } of pairs.values()) {
    if (!hostId || !turnId) continue;
    await sendToGroup({
      group: hostGroup(hostId),
      message: buildEnvelope(EVENT_TYPES.TURN_CANCEL, {}, { sessionId, turnId, hostId }),
    }).catch(() => {});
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
  return withSuperMasterLease(store, session.sessionId, async (latest) => {
    if (latest.memberId !== member.memberId || !isPrimaryPhase(latest)
      || !canMemberAccessSession(member, latest, nodeMap.get(latest.hostId) || null, nodeMap)) {
      return { status: 403, jsonBody: { error: 'Forbidden' } };
    }
    if (!compact) return rolloverSuperMaster(store, latest, member, nodeMap, hostMap);
    if (latest.archivedAt || latest.rolloverTargetId) return archivedSuperMasterResponse(latest);
    return compactSuperMaster(store, latest, member, nodeMap, hostMap);
  });
}

const handleSuperMasterRollover = (request) => handleSuperMasterPhaseAction(request);
app.http('superMasterSessionRollover', {
  methods: ['POST'], authLevel: 'anonymous', route: 'super-master/session/rollover',
  handler: handleSuperMasterRollover,
});

const handleSuperMasterCompact = (request) => handleSuperMasterPhaseAction(request, { compact: true });
app.http('superMasterSessionCompact', {
  methods: ['POST'], authLevel: 'anonymous', route: 'super-master/session/compact',
  handler: handleSuperMasterCompact,
});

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
  const sessionQueue = require('./sessionQueue');
  const { queueSnapshot } = require('../lib/sessionQueue');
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
  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ...result.jsonBody,
      session: refreshed,
      queue: queueSnapshot(refreshed),
    },
  };
}

app.http('superMasterSessionReset', {
  methods: ['POST'], authLevel: 'anonymous', route: 'super-master/session/reset',
  handler: handleSuperMasterReset,
});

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
  const { nodeMap } = await loadNodeAndHostMaps(store);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  if (session.shared !== true) {
    await store.updateSession(sessionId, { shared: true });
  }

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

app.http('sessionShareCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/share',
  handler: handleCreateShare,
});

app.http('sessionMessagePageRead', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/messages/{messageId}/page',
  handler: handleReadMessagePage,
});

app.http('sessionArtifactsCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/artifacts',
  handler: handleCreateRoomArtifact,
});

app.http('sessionArtifactPageRead', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/artifacts/{artifactId}/page',
  handler: handleReadArtifactPage,
});

app.http('sessionParticipantCursorGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/cursors/{participantId}',
  handler: handleGetParticipantCursor,
});

app.http('sessionParticipantCursorAck', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/cursors/{participantId}',
  handler: handleAckParticipantCursor,
});

app.http('sessionsList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions',
  handler: handleListSessions,
});

app.http('sessionsCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions',
  handler: handleCreateSession,
});

app.http('sessionFavoritesUpdate', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'session-favorites',
  handler: handleSessionFavorites,
});

app.http('sessionUpdate', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}',
  handler: handleUpdateSession,
});

app.http('sessionStop', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/stop',
  handler: handleStopSession,
});

app.http('sessionDelete', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}',
  handler: handleDeleteSession,
});

app.http('sessionMessagesList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/messages',
  handler: handleListMessages,
});

app.http('sessionMessagesAppend', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/messages',
  handler: handlePostMessage,
});

app.http('sessionPeerMessagesSend', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/peer-messages',
  handler: handleSendPeerMessage,
});

app.http('sessionTurnsSubmit', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/turns',
  handler: handleSubmitTurn,
});

app.http('sessionRepoInit', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/repo-init',
  handler: handleInitRoomRepo,
});

app.http('sessionPeerReferencesRead', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/peer-references',
  handler: handleReadPeerReferences,
});

if (typeof app.timer === 'function') {
  app.timer('roomBatchTimeoutSweep', {
    schedule: '0 */1 * * * *',
    handler: async () => {
      await runRoomBatchSweepTick();
      await runSuperMasterAutomationTick();
    },
  });
}

module.exports = {
  handleSuperMasterCompact,
  handleSuperMasterReset,
  buildParticipantInfos,
  submitTurnForMember,
  dispatchTurnStartReliably,
  handleSuperMasterRollover,
  handleListSessions,
  handleSessionFavorites,
  handleCreateSession,
  handleUpdateSession,
  handleStopSession,
  handleDeleteSession,
  handleCreateShare,
  handleListMessages,
  handlePostMessage,
  handleAppendMessage,
  handleReadMessagePage,
  handleCreateRoomArtifact,
  handleReadArtifactPage,
  handleGetParticipantCursor,
  handleAckParticipantCursor,
  handleSendPeerMessage,
  handleSubmitTurn,
  handleInitRoomRepo,
  handleListRoomAgents,
  handleListWorkOrders,
  handleGetWorkOrder,
  handleCreateWorkOrder,
  dispatchAutomaticWorkOrder,
  repairSuperMasterFinding,
  runSuperMasterAutomationTick,
  runRoomBatchSweepTick,
  handleAppendWorkOrder,
  appendHumanDecisionRework,
  handleStopWorkOrder,
  handleUpdateWorkOrderDependencies,
  promoteQueuedBlockedWorkOrder,
  handleVerifyWorkOrder,
  handleWorkOrderMergeResult,
  handleGetWorkOrderFollowup,
  handleUpsertWorkOrderFollowup,
  handleCancelWorkOrderFollowup,
  flushFollowupBatches,
  detectMissedFollowups,
  handleRetryWorkOrder,
  handleReadPeerReferences,
  reconcileWorkOrderLiveness,
  reconcileWorkOrderTimeout,
  pickRandomLeadHost,
  selectFallbackLeadHost,
  dispatchLeadSummaryTurn,
  reconcileRoomBatchTimeout,
  reconcileAllExpiredRoomBatches,
  triggerSuperMasterWorkOrderVerification,
};
