'use strict';

const crypto = require('node:crypto');
const { voiceSessionForViewer } = require('./sessionVoicePrivacy');
const { isHostExecutionHealthy, isHostOnline } = require('./hostCapacity');
const {
  parseChatPreferenceEdits, applyChatPreferenceEdits, parseInitialChatPreferences, withSuperMasterEffectiveModel,
} = require('./chatPreferences');
const { isPlainObject } = require('./pageContext');
const { authenticateMemberRequest, canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { resolveDeviceGatewaySessionCreate } = require('./deviceGatewayAuth');
const { ROUTED_FOLLOWUP_ROLE, ROLES, buildEnvelope, sanitizeId, sessionGroup } = require('./protocol');
const { selectSuperMasterHost } = require('./superMaster');
const { withSuperMasterLease, switchSuperMasterHost, eligibleSuperMasterHosts } = require('./superMasterSessions');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const cloud = require('./cloudAgentSanitizers');
const { isRelayOnlySnapshot, mergeCapabilitiesMonotonic, sanitizeAdapterType, sanitizeAdapterLabel } = cloud;
const {
  clampMaxHops,
  clampMaxParallelWorkers,
  DEFAULT_MAX_HOPS,
  DEFAULT_MAX_PARALLEL_WORKERS,
  normalizeGitRepoSpec,
  normalizeLeadHostId,
  normalizeParticipantConfigs,
  normalizeParticipants,
  normalizeToolkits,
  resolveParticipantHostId,
  summarizeBatchState,
} = require('./groupChat');
const { getStore } = require('./store');
const { createFavoriteResolver, projectFavorites, applyFavoriteEdit } = require('./sessionFavorites');
const { resolveDirectSessionTitle, tryReuseEmptyDirectSession, enforceWorkspaceSessionRetention } = require('./sessionRetention');
const { recordDirectChatPreferenceDefaults, resolveInheritedChatPreferences } = require('./workspaceChatDefaults');
const { sendToGroup } = require('./webPubSub');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');
const { loadNodeAndHostMaps, buildParticipantInfos } = require('./roomParticipants');

const ROOM_BUSY_TTL_MS = 15 * 60 * 1000;
const TERMINAL_WORKER_STATUSES = new Set(['done', 'failed', 'timed_out', 'skipped', 'cancelled']);

function resolveSessionAgentType(adapterType) {
  const clean = sanitizeAdapterType(adapterType, 'dsh');
  if (clean === 'copilot-cli') return 'copilot';
  return clean;
}

function resolveHostCapabilities(hostRecord, agentNode) {
  return mergeCapabilitiesMonotonic(hostRecord, agentNode);
}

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
  if (target.sessionId) return favoriteResponse(200, { session: voiceSessionForViewer(member, sessions.find((s) => s.sessionId === target.sessionId)) });
  if (!target.online) return favoriteResponse(409, { error: 'The original Agent is offline.' });
  const adapterType = maps.nodeMap.get(target.hostId)?.adapterType || maps.hostMap.get(target.hostId)?.adapterType || 'dsh';
  const adapterLabel = sanitizeAdapterLabel(maps.nodeMap.get(target.hostId)?.adapterLabel || maps.hostMap.get(target.hostId)?.adapterLabel || '');
  const hostCaps = resolveHostCapabilities(maps.hostMap.get(target.hostId), maps.nodeMap.get(target.hostId));
  // This is the same Hub alias used to open native history, not a copy of the conversation.
  const session = await store.createSession({
    ...nativeSessionBinding(target.hostId, target.dshSessionId),
    hostId: target.hostId, memberId: member.memberId, workspaceKey: member.workspaceKey,
    workspaceId: target.workspaceId, workspaceTitle: target.workspaceTitle, workspacePath: target.workspacePath,
    dshSessionId: target.dshSessionId, title: target.title, agentType: resolveSessionAgentType(adapterType),
    ...(adapterLabel ? { adapterLabel } : {}),
    ...(hostCaps.relayOnly === true ? { relayOnly: true } : {}),
  });
  if (!createFavoriteResolver(member, [session], maps)({ ...ref, sessionId: session.sessionId })) {
    return favoriteResponse(404, { error: 'Favorite session is not available.' });
  }
  return favoriteResponse(201, { session: voiceSessionForViewer(member, session) });
}

async function updateSessionChatPreferences(store, sessionId, member, body, hostMap) {
  if (Object.keys(body).length !== 1) {
    return { status: 400, jsonBody: { error: 'Update chatPreferences separately from other session settings.' } };
  }
  const edits = parseChatPreferenceEdits(body.chatPreferences);
  if (!edits) return { status: 400, jsonBody: { error: 'Invalid chatPreferences patch.' } };

  const { isInteractiveHumanSession } = require('./sessionQueue');
  const { resolveQueueMember } = require('../functions/sessionQueue');
  const { session, result } = await store.mutateSession(sessionId, async (latest) => {
    // Imported bindings persist even when the host no longer advertises the session.
    if (latest.memberId !== member.memberId || latest.kind === 'room' || latest.dshSessionId || latest.archivedAt
      || latest.rolloverTargetId || !isInteractiveHumanSession(latest)
      || !await resolveQueueMember(store, member.memberId, latest)) {
      return { abort: true, result: 403 };
    }
    const chatPreferences = applyChatPreferenceEdits(latest.chatPreferences, edits);
    if (!chatPreferences) return { abort: true, result: 409 };
    return { patch: { chatPreferences } };
  }, { preserveUpdatedAt: true });

  if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
  if (result === 403) return { status: 403, jsonBody: { error: 'Chat preferences require an editable direct session you own.' } };
  const headers = { 'Cache-Control': 'no-store' };
  if (result === 409) {
    return { status: 409, headers, jsonBody: {
      error: 'Chat preferences changed. Reload the session before retrying.', code: 'CHAT_PREFERENCES_CONFLICT',
    } };
  }
  await recordDirectChatPreferenceDefaults(store, session, edits);
  return { status: 200, headers, jsonBody: { session: voiceSessionForViewer(member, withSuperMasterEffectiveModel(session, hostMap.get(session.hostId))) } };
}

function createSessionCrudHandlers({ pickRandomLeadHost, reconcileRoomBatchTimeout }) {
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
    const retention = await enforceWorkspaceSessionRetention({ store, memberId: member.memberId, allSessions, hostMap, favoriteRecord });
    const effectiveSessions = retention.updatedById.size > 0 ? allSessions.map((s) => retention.updatedById.get(s.sessionId) || s) : allSessions;
    const nowMs = Date.now();
    const includeVerifiers = new URL(request.url || 'http://localhost/').searchParams.get('includeVerifierSessions') === '1';
    const accessible = effectiveSessions.filter((s) =>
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
        sessions.push({ ...voiceSessionForViewer(member, cur), ...computeRoomBusyMeta(cur, completedTurnIds, hostMap) });
      } else {
        const host = hostMap.get(cur.hostId);
        const hostActive = Boolean(
          host && isHostOnline(host, nowMs)
          && Array.isArray(host.activeSessionIds)
          && host.activeSessionIds.includes(cur.sessionId),
        );
        const projected = voiceSessionForViewer(member, withSuperMasterEffectiveModel(cur, host));
        sessions.push(hostActive ? { ...projected, busy: true } : projected);
      }
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { sessions: require('./copilotQuota').redactCopilotAccountForMember(member, { sessions }).sessions, memberId: member.memberId, favorites: favoriteRecord
        ? projectFavorites(member, favoriteRecord, favoriteRecord.refs.length
          ? createFavoriteResolver(member, effectiveSessions, { hostMap, nodeMap }, nowMs) : () => null)
        : null },
    };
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

  async function handleCreateSession(request) {
    const store = getStore();
    let member = authenticateMemberRequest(request), body = {}, recordDeviceSession = null, devicePhaseProfile = '';
    try { body = await request.json(); } catch { body = {}; }
    if (!member) {
      const gw = await resolveDeviceGatewaySessionCreate(store, request, body);
      if (gw.error) return gw.error;
      ({ member, recordCreated: recordDeviceSession, phaseProfile: devicePhaseProfile = '' } = gw);
    }
    const viewer = recordDeviceSession ? null : member;
    if (Object.hasOwn(body || {}, 'favoriteKey')) return openFavoriteSession(store, member, body);
    const isRoom = body.kind === 'room';
    if (isRoom) {
      if (body.relayOnly === true) return cloud.RELAY_ONLY_DIRECT_ONLY_RESPONSE;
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
        if (resolveHostCapabilities(hostMap.get(hid), nodeMap.get(hid)).relayOnly === true) {
          return cloud.RELAY_ONLY_DIRECT_ONLY_RESPONSE;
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
        return { status: 400, jsonBody: { error: err.message || '群成员配置无效。', ...(err.code ? { code: err.code } : {}) } };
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
    const automaticSwitch = isSuperMaster && body.hostId === '';
    let hostId = sanitizeId(body.hostId || '');
    if (!hostId && isSuperMaster) {
      const candidateIds = Array.from(new Set([...nodeMap.keys(), ...hostMap.keys()]))
        .filter((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null) && !isRelayOnlySnapshot(null, hostMap.get(id), nodeMap.get(id)))
        .filter((id) => isHostExecutionHealthy(hostMap.get(id) || {}, { requireSdk: true }));
      const onlineCandidate = selectSuperMasterHost(eligibleSuperMasterHosts(member, hostMap, nodeMap))?.hostId;
      if (automaticSwitch && !onlineCandidate) {
        return { status: 409, jsonBody: { code: 'SUPER_MASTER_NO_HOST', error: 'No healthy online Chief host is available.' } };
      }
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
    const hostCaps = resolveHostCapabilities(hostRecord, agentNode);
    const effectiveRelayOnly = hostCaps.relayOnly === true || body.relayOnly === true;
    if (effectiveRelayOnly && isSuperMaster) return cloud.RELAY_ONLY_DIRECT_ONLY_RESPONSE;
    const workspaceMode = hostCaps.workspaceMode || 'local';
    const allowsVirtualWorkspace = workspaceMode === 'cloud' || workspaceMode === 'none';
    const dshSessionId = body.dshSessionId ? String(body.dshSessionId).trim().slice(0, 100) : '';
    const workspaceId = body.workspaceId ? String(body.workspaceId).trim().slice(0, 80) : '';
    let workspaceTitle = body.workspaceTitle ? String(body.workspaceTitle).trim().slice(0, 60) : '';
    let workspacePath = '';

    // Never trust raw client-supplied workspacePath for local hosts: resolve strictly from synced host workspaceTree whitelist.
    // Hosts declaring workspaceMode 'cloud' or 'none' permit empty or virtual workspace paths.
    if (workspaceId) {
      if (workspaceId === '__ungrouped__') {
        if (!dshSessionId && !allowsVirtualWorkspace) {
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
          if (!allowsVirtualWorkspace && (!matchedWs || !matchedWs.path || typeof matchedWs.path !== 'string')) {
            return { status: 400, jsonBody: { error: '所选工作区不存在或未在目标节点同步。' } };
          }
          if (matchedWs) {
            workspacePath = typeof matchedWs.path === 'string' ? matchedWs.path.trim().slice(0, 260) : '';
            workspaceTitle = String(matchedWs.title || workspaceTitle || workspaceId).trim().slice(0, 60);
          } else if (allowsVirtualWorkspace) {
            workspacePath = typeof body.workspacePath === 'string'
              ? body.workspacePath.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 260)
              : '';
            workspaceTitle = workspaceTitle || workspaceId.slice(0, 60);
          }
        } else if (allowsVirtualWorkspace && typeof body.workspacePath === 'string') {
          workspacePath = body.workspacePath.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 260);
        }
      }
    } else if (allowsVirtualWorkspace && typeof body.workspacePath === 'string') {
      workspacePath = body.workspacePath.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 260);
    }

    if (isSuperMaster) {
      const existingList = await store.listSessionsForMember(member.memberId, true);
      const existingSm = existingList
        .filter((s) => s && s.kind !== 'room' && s.isSuperMaster && !s.archivedAt && !s.hidden && s.sessionRole !== VERIFIER_ROLE && s.memberId === member.memberId)
        .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
      if (existingSm) {
        const requestedHostId = automaticSwitch ? hostId : sanitizeId(body.hostId || '');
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
            await require('../functions/sessionQueue').drainSessionQueue(store, reusable.sessionId).catch((err) => {
              console.warn('[super-master] Queue drain after host switch failed:', err.message);
            });
            reusable = (await store.getSession(reusable.sessionId)) || reusable;
          }
        }
        const targetHostRec = hostMap.get(reusable.hostId) || hostRecord || null;
        return {
          status: 200,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: { session: voiceSessionForViewer(viewer, withSuperMasterEffectiveModel(reusable, targetHostRec)) },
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
          jsonBody: { session: voiceSessionForViewer(viewer, existing) },
        };
      }
    }

    const resolvedAdapterType = sanitizeAdapterType(
      (agentNode && agentNode.adapterType)
      || (hostRecord && hostRecord.adapterType)
      || (body.agentType === 'copilot' ? 'copilot-cli' : (body.agentType || 'dsh')),
      'dsh',
    );
    const resolvedAdapterLabel = sanitizeAdapterLabel(
      (agentNode && agentNode.adapterLabel)
      || (hostRecord && hostRecord.adapterLabel)
      || '',
    );
    const rawSourceSessionId = sanitizeId(body.sourceSessionId || body.sourceRoomSessionId);
    const rawSourceTurnId = String(body.sourceTurnId || body.replyToTurnId || '').trim().slice(0, 80);
    let verifiedSourceSession = null;
    if (rawSourceSessionId) {
      const candidate = await store.getSession(rawSourceSessionId);
      if (candidate && canMemberAccessSession(member, candidate, nodeMap.get(candidate.hostId) || null, nodeMap)) {
        verifiedSourceSession = candidate;
      }
    }

    const hasInitialPrefs = Object.hasOwn(body, 'chatPreferences');
    const explicitChatPreferences = hasInitialPrefs && !dshSessionId ? parseInitialChatPreferences(body.chatPreferences) : null;
    if (hasInitialPrefs && !explicitChatPreferences) {
      return { status: 400, jsonBody: { error: dshSessionId ? 'Imported sessions cannot set chatPreferences.' : 'Invalid chatPreferences.' } };
    }
    const initialChatPreferences = await resolveInheritedChatPreferences(store, {
      memberId: member.memberId, hostId, workspaceId, hostRecord, resolvedAdapterType,
      explicitChatPreferences, isSuperMaster, dshSessionId, sessionRole: body.sessionRole,
    });
    const { title: resolvedTitle, defaultTitle: defaultDirectTitle } = resolveDirectSessionTitle({ rawTitle: body.title, workspaceTitle, workspacePath, isSuperMaster });
    const reused = await tryReuseEmptyDirectSession({
      store, memberId: member.memberId, hostId, workspaceId, relayOnly: effectiveRelayOnly, host: hostRecord, hostMap,
      initialChatPreferences, body, isRoom: false, isSuperMaster, dshSessionId, hasInitialPrefs, rawSourceSessionId, defaultTitle: defaultDirectTitle,
    });
    if (reused) {
      if (devicePhaseProfile && reused.phaseProfile !== devicePhaseProfile) { await store.updateSession(reused.sessionId, { phaseProfile: devicePhaseProfile }).catch(() => {}); reused.phaseProfile = devicePhaseProfile; }
      if (recordDeviceSession) await recordDeviceSession(reused.sessionId);
      return { status: 200, headers: { 'Cache-Control': 'no-store' }, jsonBody: { session: voiceSessionForViewer(viewer, reused), reused: true } };
    }

    const session = await store.createSession({
      ...(dshSessionId && !isSuperMaster ? nativeSessionBinding(hostId, dshSessionId) : {}),
      memberId: member.memberId, hostId, title: resolvedTitle,
      agentType: resolveSessionAgentType(resolvedAdapterType),
      ...(resolvedAdapterLabel ? { adapterLabel: resolvedAdapterLabel } : {}),
      ...(effectiveRelayOnly ? { relayOnly: true } : {}),
      ...(devicePhaseProfile && !isSuperMaster ? { phaseProfile: devicePhaseProfile } : {}),
      ...(initialChatPreferences ? { chatPreferences: initialChatPreferences } : {}),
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
        && !isRelayOnlySnapshot(noticeSource, hostMap.get(noticeSource.hostId), nodeMap.get(noticeSource.hostId))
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

    if (!isSuperMaster && !body.sessionRole) await enforceWorkspaceSessionRetention({ store, memberId: member.memberId, hostMap, hostId, workspaceId, protectSessionIds: [session.sessionId] });
    if (recordDeviceSession) await recordDeviceSession(session.sessionId);
    return {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        session: voiceSessionForViewer(viewer, session),
        ...(dispatchNoticeMessage ? { dispatchNoticeMessage } : {}),
      },
    };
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
      return updateSessionChatPreferences(store, sessionId, member, body, hostMap);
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
    if (Object.hasOwn(body, 'copilotAccount')) {
      const acctRes = require('./copilotQuota').parseSessionCopilotAccountPatch(body, member.role, session.kind);
      if (acctRes?.error) return { status: acctRes.status, jsonBody: { error: acctRes.error } };
      if (acctRes) patch.copilotAccount = acctRes.copilotAccount;
    }
    const relayPatch = await cloud.resolveSessionRelayOnlyPatch(store, session, body, hostMap, nodeMap);
    if (relayPatch.response) return relayPatch.response;
    if (relayPatch.upgrade) patch.relayOnly = true;
    if (session.kind === 'room') {
      const rawConfigsForAcl = body.participantConfigs !== undefined ? body.participantConfigs : (session.participantConfigs || {});
      if (Array.isArray(body.participants)) {
        const nextParticipants = normalizeParticipants(body.participants);
        if (nextParticipants.length === 0) {
          return { status: 400, jsonBody: { error: 'Group Chat 至少需要保留 1 个 Agent 节点。' } };
        }
        patch.participants = nextParticipants;
      }
      const effectiveParticipantsForAcl = patch.participants || session.participants || [];
      if (Array.isArray(body.participants) || body.participantConfigs !== undefined) {
        const prevCfgMap = (session.participantConfigs && typeof session.participantConfigs === 'object') ? session.participantConfigs : {};
        const resolveEffectiveHid = (pid) => sanitizeId(rawConfigsForAcl?.[pid]?.hostId) || sanitizeId(prevCfgMap?.[pid]?.hostId) || pid;
        for (const pid of effectiveParticipantsForAcl) {
          const hid = resolveEffectiveHid(pid);
          if (!canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null)) {
            return { status: 403, jsonBody: { error: `无权将节点 ${hid} 加入群聊。` } };
          }
          if (isRelayOnlySnapshot(null, hostMap.get(hid), nodeMap.get(hid))) {
            return { status: 400, jsonBody: { error: 'Relay-only hosts cannot join group rooms.', code: 'RELAY_ONLY_DIRECT_ONLY' } };
          }
        }
        if (effectiveParticipantsForAcl.length > 0) {
          patch.hostId = resolveEffectiveHid(effectiveParticipantsForAcl[0]);
        }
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
          return { status: 400, jsonBody: { error: err.message || '群成员配置无效。', ...(err.code ? { code: err.code } : {}) } };
        }
      }
    }

    const applied = await cloud.applySessionPatchWithRelayGuard(store, sessionId, patch, relayPatch.upgrade);
    if (applied.response) return applied.response;
    const updated = applied.session;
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
      sessionOut = withSuperMasterEffectiveModel(updated, hostMap.get(updated.hostId));
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { session: voiceSessionForViewer(member, require('./copilotQuota').redactCopilotAccountForMember(member, { session: sessionOut }).session) },
    };
  }

  return {
    handleListSessions,
    handleSessionFavorites,
    handleCreateSession,
    handleUpdateSession,
  };
}

module.exports = {
  computeRoomBusyMeta,
  createSessionCrudHandlers,
};
