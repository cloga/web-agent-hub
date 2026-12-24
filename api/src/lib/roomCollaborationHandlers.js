'use strict';

const crypto = require('node:crypto');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessSession,
  loadMembers,
} = require('./auth');
const {
  EVENT_TYPES,
  ROLES,
  ROUTED_FOLLOWUP_ROLE,
  buildEnvelope,
  hostGroup,
  sanitizeId,
  sessionGroup,
} = require('./protocol');
const {
  advanceParticipantReadCursor,
  extractMessageArtifacts,
  getParticipantReadCursor,
  getRoomHostIds,
  resolveParticipantHostId,
  resolveTimelinePageBytes,
  sliceUtf8Page,
  utf8ByteLength,
} = require('./groupChat');
const { boundHandoverText, isPrimaryPhase, canReadPrimaryPhase, listAccessibleSuperMasterPhases, resolvePreviousPhase } = require('./superMasterHandover');
const { authorizeProjectCoordinatorTool, isProjectCoordinator, isReadableProjectPhase, PROJECT_COORDINATOR_SCOPE_DENIED } = require('./projects');
const { isAnyRelayOnly, isRelayOnlyTarget, RELAY_ONLY_NO_CLOUD_STORAGE_ERROR } = require('./cloudAgentSanitizers');

const PEER_MESSAGE_MAX_CHARS = 16000;
const PEER_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PEER_RATE_LIMIT_MAX_PER_WINDOW = 5;

function getQueryParam(request, name, fallback = '') {
  if (request && request.query && typeof request.query.get === 'function') {
    const val = request.query.get(name);
    if (val !== null && val !== undefined) return String(val);
  }
  if (request && request.query && typeof request.query === 'object' && request.query[name] !== undefined) {
    return String(request.query[name]);
  }
  if (request && typeof request.url === 'string') {
    try {
      const parsed = new URL(request.url, 'http://localhost');
      const val = parsed.searchParams.get(name);
      if (val !== null && val !== undefined) return String(val);
    } catch {
      // ignore malformed URL
    }
  }
  return fallback;
}

async function authorizeRoomReadAccess(request, store, session) {
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (hostAuth) {
    const isRoom = session.kind === 'room';
    const allowed = isRoom
      ? getRoomHostIds(session).includes(hostAuth.hostId)
      : session.hostId === hostAuth.hostId;
    if (!allowed) {
      return {
        authorized: false,
        status: 403,
        error: 'Host adapter does not have room access for this session.',
        code: 'FORBIDDEN_ROOM_ACL',
      };
    }
    return { authorized: true, actorType: 'host', hostId: hostAuth.hostId };
  }

  const member = authenticateMemberRequest(request);
  if (!member) {
    return { authorized: false, status: 401, error: 'Unauthorized', code: 'UNAUTHORIZED' };
  }
  if (session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return { authorized: false, status: 404, error: 'Session not found', code: 'NOT_FOUND' };
  }
  const canAccess = canMemberAccessSession(member, session);
  if (!canAccess) {
    return {
      authorized: false,
      status: 403,
      error: 'You do not have access to this session.',
      code: 'FORBIDDEN_ROOM_ACL',
    };
  }
  return { authorized: true, actorType: 'member', member };
}

function canActorUpdateParticipantCursor(auth, session, participantId) {
  const cleanPid = sanitizeId(participantId);
  if (!cleanPid) return false;
  if (auth.actorType === 'member') return true;
  if (auth.actorType !== 'host') return false;
  if (session.kind !== 'room') return session.hostId === auth.hostId;
  const participants = Array.isArray(session.participants) ? session.participants : [];
  if (!participants.includes(cleanPid)) return false;
  return resolveParticipantHostId(cleanPid, session.participantConfigs) === auth.hostId;
}

const forbiddenSuperMasterReference = {
  status: 403, jsonBody: { error: 'Reference session not accessible.', code: 'FORBIDDEN_REFERENCE_ACL' },
};
const superMasterReferenceHeaders = { 'Cache-Control': 'no-store' };
const SEARCH_MAX_PHASES = 12;
const SEARCH_MAX_MESSAGES_PER_PHASE = 220;
const SEARCH_MAX_MESSAGES = 600;
const SEARCH_MAX_RESPONSE_BYTES = 16 * 1024;
const SEARCH_SNIPPET_BYTES = 320;
const SEARCH_ROLES = ['user', 'assistant', 'system'];

function phaseIndex(currentSessionId, phases) {
  const ids = new Set(phases.map((phase) => phase.sessionId));
  return {
    mode: 'phases_index', currentSessionId,
    phases: phases.map((phase) => ({
      sessionId: phase.sessionId,
      createdAt: phase.createdAt || null,
      archivedAt: phase.archivedAt || null,
      updatedAt: phase.updatedAt || null,
      previousSessionId: ids.has(phase.previousSessionId) ? phase.previousSessionId : null,
      nextSessionId: ids.has(phase.nextSessionId) ? phase.nextSessionId : null,
      messageCount: phase.messageCount ?? 0,
      isCurrent: phase.sessionId === currentSessionId,
      title: phase.title || 'Super Master',
    })),
  };
}

function searchSnippet(content, index) {
  const ellipsis = '…';
  const prefix = [...content.slice(Math.max(0, index - 128), index)].reverse().join('');
  const before = [...boundHandoverText(prefix, 128)].reverse().join('');
  const leading = (index > before.length ? ellipsis : '') + before;
  const budget = SEARCH_SNIPPET_BYTES - Buffer.byteLength(leading + ellipsis);
  const after = boundHandoverText(content.slice(index), budget);
  return `${leading}${after}${index + after.length < content.length ? ellipsis : ''}`.toWellFormed().replace(/\s+/gu, ' ').trim();
}

async function searchSuperMasterPhases(store, phases, currentSessionId, { query, role, limit }) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/u))]
    .map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'));
  const result = {
    mode: 'search_results', query, searchedPhaseCount: 0, scannedMessageCount: 0, truncated: false, matches: [],
  };
  // Reserve room for the envelope, including its final counters and truncation flag.
  let bytesLeft = SEARCH_MAX_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(result)) - 32;
  for (const phase of phases) {
    const remaining = SEARCH_MAX_MESSAGES - result.scannedMessageCount;
    if (result.searchedPhaseCount >= SEARCH_MAX_PHASES || !remaining) {
      result.truncated = true;
      break;
    }
    const page = await store.listMessagePage(phase.sessionId, {
      limit: Math.min(remaining, SEARCH_MAX_MESSAGES_PER_PHASE), readOnly: true, includeLegacy: true,
    });
    result.searchedPhaseCount++;
    result.truncated ||= page.hasMore;
    for (const message of [...page.messages].reverse()) {
      result.scannedMessageCount++;
      if (message.hidden || (role && message.role !== role) || typeof message.content !== 'string') continue;
      let first = Infinity;
      let matchCount = 0;
      for (const term of terms) {
        let count = 0;
        for (const match of message.content.matchAll(term)) {
          first = Math.min(first, match.index);
          count++;
        }
        if (!count) { matchCount = 0; break; }
        matchCount += count;
      }
      if (!matchCount) continue;
      const hit = {
        refSessionId: phase.sessionId, phaseCreatedAt: phase.createdAt || null, phaseArchivedAt: phase.archivedAt || null,
        isCurrentPhase: phase.sessionId === currentSessionId, messageId: message.messageId, role: message.role,
        createdAt: message.createdAt, snippet: searchSnippet(message.content, first), matchCount,
      };
      bytesLeft -= Buffer.byteLength(JSON.stringify(hit)) + 1;
      if (result.matches.length >= limit || bytesLeft < 0) {
        return { ...result, truncated: true };
      }
      result.matches.push(hit);
    }
  }
  return result;
}

async function authorizeChiefReference(request, store, session) {
  const member = authenticateMemberRequest(request);
  const scope = getQueryParam(request, 'superMasterSessionId');
  if (scope && scope !== session.sessionId) return forbiddenSuperMasterReference;
  if (member) return { member };
  const host = await authenticateHostRequestAsync(request, store);
  if (!host) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const sourceMessageId = getQueryParam(request, 'sourceMessageId');
  if (host.hostId !== session.hostId || host.agentNode?.enabled === false || session.archivedAt || session.rolloverTargetId
    || scope !== session.sessionId || !sourceMessageId
    || !Object.values(session.superMasterActiveTurns || {}).some((turn) => turn.hostId === host.hostId
      && turn.sourceMessageId === sourceMessageId && turn.runnerEpoch === (session.runnerEpoch || 1))) return forbiddenSuperMasterReference;
  const owner = loadMembers().find((entry) => entry.memberId === session.memberId);
  return owner ? { member: owner } : forbiddenSuperMasterReference;
}

async function readPhaseReference(request, store, session, nodeMap, { member, project, forbidden }) {
  const canRead = (candidate) => candidate && !candidate.hidden && candidate.memberId === member.memberId
    && candidate.sessionRole !== ROUTED_FOLLOWUP_ROLE
    && canMemberAccessSession(member, candidate, nodeMap.get(candidate.hostId), nodeMap);
  const canReferencePhase = project
    ? (candidate) => isReadableProjectPhase(project, candidate) && canRead(candidate)
    : (candidate) => canReadPrimaryPhase(candidate, member, nodeMap)
      && (candidate.sessionId === session.sessionId || Boolean(candidate.archivedAt));
  if (!canReferencePhase(session)) return forbidden;
  const listPhases = getQueryParam(request, 'listPhases') === '1';
  const rawQuery = getQueryParam(request, 'query', null);
  const explicitRefId = getQueryParam(request, 'refSessionId');
  const reference = (id) => id === session.sessionId ? session : store.getSession(id);
  const scopedReference = project && explicitRefId && sanitizeId(explicitRefId) === explicitRefId
    ? await reference(explicitRefId) : null;
  if (project && explicitRefId && !canReferencePhase(scopedReference)) return forbidden;
  const headers = superMasterReferenceHeaders;
  if (listPhases || rawQuery !== null) {
    const getPhases = async () => project
      ? [session, ...(await store.listSessionsForMember(member.memberId)).filter((phase) =>
        phase.sessionId !== session.sessionId && canReferencePhase(phase)).sort((a, b) =>
        String(b.archivedAt).localeCompare(String(a.archivedAt)))]
      : listAccessibleSuperMasterPhases(store, session, member, nodeMap);
    if (listPhases) return { status: 200, headers, jsonBody: phaseIndex(session.sessionId, await getPhases()) };

    const query = rawQuery.trim();
    const role = getQueryParam(request, 'role');
    const includeCurrent = getQueryParam(request, 'includeCurrent', 'true');
    const rawLimit = getQueryParam(request, 'limit');
    const limit = rawLimit === '' ? 12 : Number(rawLimit);
    if (!query || rawQuery.length > 200 || (role && !SEARCH_ROLES.includes(role))
      || !['true', 'false'].includes(includeCurrent) || !Number.isSafeInteger(limit) || limit < 1) {
      return { status: 400, jsonBody: { error: 'Invalid phase search query, role, includeCurrent or page size.' } };
    }
    let phases;
    if (explicitRefId) {
      if (sanitizeId(explicitRefId) !== explicitRefId) return forbidden;
      const candidate = scopedReference || await reference(explicitRefId);
      if (!canReferencePhase(candidate)) return forbidden;
      phases = [candidate];
    } else {
      phases = (await getPhases()).filter((phase) => includeCurrent === 'true' || phase.sessionId !== session.sessionId);
    }
    return { status: 200, headers, jsonBody: await searchSuperMasterPhases(store, phases, session.sessionId,
      { query, role, limit: Math.min(limit, 25) }) };
  }

  const refSessionId = explicitRefId || (project ? session.sessionId : session.previousSessionId);
  if (!refSessionId || sanitizeId(refSessionId) !== refSessionId) return forbidden;
  if (explicitRefId) {
    const refSession = scopedReference || await reference(refSessionId);
    if (!canRead(refSession)) return forbidden;
    if ((refSession.isSuperMaster || refSession.sessionRole === 'super_master_verifier')
      && !canReferencePhase(refSession)) return forbidden;
  } else if (!project && !await resolvePreviousPhase(store, session, refSessionId, member, nodeMap)) return forbidden;

  const messageId = getQueryParam(request, 'messageId');
  const before = getQueryParam(request, 'before');
  const rawLimit = getQueryParam(request, 'limit');
  const rawOffset = getQueryParam(request, 'offset');
  const limit = rawLimit === '' ? (messageId ? 4096 : 12) : Number(rawLimit);
  const offset = rawOffset === '' ? 0 : Number(rawOffset);
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0
    || (messageId && (before || sanitizeId(messageId) !== messageId))
    || (!messageId && (offset || (before && sanitizeId(before) !== before)))) {
    return { status: 400, jsonBody: { error: 'Invalid reference cursor or page size.' } };
  }
  if (messageId) {
    const message = await store.getMessage(refSessionId, messageId);
    if (!message || message.hidden) return { status: 404, jsonBody: { error: 'Message not found in reference session.' } };
    return { status: 200, headers, jsonBody: { mode: 'message_page', refSessionId, messageId, role: message.role,
      createdAt: message.createdAt, ...(offset === 0 && message.attachments?.length ? { attachments: message.attachments } : {}),
      ...sliceUtf8Page(message.content, offset, Math.min(8192, Math.max(256, limit))) } };
  }
  if (before && !await store.getMessage(refSessionId, before)) {
    return { status: 400, jsonBody: { error: 'Cursor not found in reference session.' } };
  }
  const page = await store.listMessagePage(refSessionId, { limit: Math.min(12, limit), before });
  const messages = page.messages.filter((message) => !message.hidden).map((message) => {
    const text = String(message.content || '');
    const bytes = utf8ByteLength(text);
    const indexed = bytes > 640;
    return { messageId: message.messageId, role: message.role, createdAt: message.createdAt, bytes, indexed,
      ...(indexed ? { preview: sliceUtf8Page(text, 0, 640).content } : { content: text }) };
  });
  return { status: 200, headers, jsonBody: { mode: 'messages_index', refSessionId, messages,
    nextBeforeCursor: page.hasMore ? page.nextBeforeCursor : null, hasMore: page.hasMore, eof: !page.hasMore } };
}

function createRoomCollaborationHandlers({
  getStore,
  sendToGroup,
  loadNodeAndHostMaps,
  isHostOnline,
  roomTimelineListLimit = 500,
}) {
  async function handleReadPeerReferences(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (getQueryParam(request, 'projectCoordinatorSessionId', null) !== null || isProjectCoordinator(session)) {
      const query = request.query?.getAll ? request.query : new URL(request.url || 'http://localhost/', 'http://localhost').searchParams;
      const auth = await authorizeProjectCoordinatorTool(request, store, query, { sessionId });
      if (!auth.ok) return { status: auth.status, jsonBody: auth };
      const { nodeMap } = await loadNodeAndHostMaps(store);
      return readPhaseReference(request, store, auth.session, nodeMap, {
        ...auth, forbidden: { status: 403, jsonBody: PROJECT_COORDINATOR_SCOPE_DENIED },
      });
    }
    if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };

    const primaryPhase = isPrimaryPhase(session);
    if (!primaryPhase && (getQueryParam(request, 'superMasterSessionId')
      || getQueryParam(request, 'listPhases') === '1' || getQueryParam(request, 'query', null) !== null)) {
      return forbiddenSuperMasterReference;
    }
    const { nodeMap } = await loadNodeAndHostMaps(store);
    if (primaryPhase) {
      const auth = await authorizeChiefReference(request, store, session);
      return auth.member ? readPhaseReference(request, store, session, nodeMap, { ...auth, forbidden: forbiddenSuperMasterReference }) : auth;
    }
    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }

    let effectiveMember = auth.actorType === 'member' ? auth.member : null;
    if (!effectiveMember) {
      const members = loadMembers();
      const ownerMemberId = sanitizeId(session.memberId || '');
      effectiveMember = members.find((m) => m && m.memberId === ownerMemberId)
        || members.find((m) => m && m.role === ROLES.OWNER)
        || null;
    }
    if (!effectiveMember) {
      return { status: 403, jsonBody: { error: 'Forbidden', code: 'FORBIDDEN' } };
    }

    const refSessionId = sanitizeId(getQueryParam(request, 'refSessionId'));
    const messageId = sanitizeId(getQueryParam(request, 'messageId'));
    const rawOffset = getQueryParam(request, 'offset');
    const rawLimit = getQueryParam(request, 'limit');

    // Mode 1: List reference sessions directory accessible under member/room ACL
    if (!refSessionId) {
      const allSessions = typeof store.listSessionsForMember === 'function'
        ? await store.listSessionsForMember(effectiveMember.memberId, effectiveMember.role === ROLES.OWNER).catch(() => [])
        : [];
      const accessible = allSessions
        .filter((s) => s && !s.isSuperMaster && canMemberAccessSession(effectiveMember, s, nodeMap.get(s.hostId) || null, nodeMap))
        .sort((a, b) => {
          const aLinked = (a.workOrderRoomId === sessionId || a.sourceSessionId === sessionId) ? 0 : 1;
          const bLinked = (b.workOrderRoomId === sessionId || b.sourceSessionId === sessionId) ? 0 : 1;
          if (aLinked !== bLinked) return aLinked - bLinked;
          return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
        })
        .slice(0, 30)
        .map((s) => ({
          sessionId: s.sessionId, title: s.title || '未命名会话', kind: s.kind || 'direct',
          hostId: s.hostId || '', workspaceTitle: s.workspaceTitle || '', workOrderId: s.workOrderId || '',
          linkedToRoom: Boolean(s.workOrderRoomId === sessionId || s.sourceSessionId === sessionId),
          ...(s.relayOnly || nodeMap.get(s.hostId)?.relayOnly ? { relayOnly: true } : {}),
          updatedAt: s.updatedAt || s.createdAt || '',
          lastMessagePreview: String(s.lastMessagePreview || '').slice(0, 200),
        }));
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          mode: 'directory',
          roomId: sessionId,
          references: accessible,
        },
      };
    }

    // Mode 2: Read specific reference session (paginated messages or UTF-8 paged single message)
    const refSession = await store.getSession(refSessionId);
    if (!refSession) {
      return { status: 404, jsonBody: { error: 'Reference session not found', code: 'NOT_FOUND' } };
    }
    if (refSession.isSuperMaster || !canMemberAccessSession(effectiveMember, refSession, nodeMap.get(refSession.hostId) || null, nodeMap)) {
      return { status: 403, jsonBody: { error: '无权读取该参考会话。', code: 'FORBIDDEN_REFERENCE_ACL' } };
    }

    if (messageId) {
      const offset = rawOffset === '' ? 0 : Number(rawOffset);
      if (!Number.isInteger(offset) || offset < 0) {
        return { status: 400, jsonBody: { error: 'Invalid offset', code: 'INVALID_OFFSET' } };
      }
      const limit = rawLimit === '' ? resolveTimelinePageBytes() : Math.min(32768, Math.max(256, Number(rawLimit)));
      const targetMsg = typeof store.getMessage === 'function'
        ? await store.getMessage(refSessionId, messageId)
        : ((await store.listMessages(refSessionId, roomTimelineListLimit)).find((m) => m && m.messageId === messageId) || null);
      if (!targetMsg) {
        return { status: 404, jsonBody: { error: 'Message not found in reference session', code: 'NOT_FOUND' } };
      }
      const page = sliceUtf8Page(String(targetMsg.content || ''), offset, limit);
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          mode: 'message_page',
          refSessionId,
          messageId,
          role: targetMsg.role || '',
          senderName: targetMsg.senderName || '',
          createdAt: targetMsg.createdAt || '',
          ...page,
        },
      };
    }

    const allMsgs = await store.listMessages(refSessionId, roomTimelineListLimit);
    const offset = rawOffset === '' ? 0 : Math.max(0, Math.floor(Number(rawOffset) || 0));
    const limit = rawLimit === '' ? 20 : Math.min(50, Math.max(1, Math.floor(Number(rawLimit) || 20)));
    const slice = allMsgs.slice(offset, offset + limit);
    const items = slice.map((m) => {
      const text = String((m && m.content) || '');
      const bytes = utf8ByteLength(text);
      const inline = bytes <= 4096;
      return {
        messageId: m.messageId,
        role: m.role || '',
        senderName: m.senderName || '',
        createdAt: m.createdAt || '',
        bytes,
        indexed: !inline,
        ...(inline ? { content: text } : { preview: text.slice(0, 400) }),
      };
    });
    const refRelayOnly = Boolean(refSession.relayOnly || nodeMap.get(refSession.hostId)?.relayOnly);
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        mode: 'messages_index',
        refSessionId,
        title: refSession.title || '未命名会话',
        offset,
        limit,
        totalMessages: allMsgs.length,
        nextOffset: offset + slice.length < allMsgs.length ? offset + slice.length : null,
        eof: offset + slice.length >= allMsgs.length,
        ...(refRelayOnly ? { relayOnly: true, relayNotice: 'Pure Relay 会话消息不保存在云端；原宿主机离线时无法读取其历史消息。' } : {}),
        messages: items,
      },
    };
  }

  async function handleSendPeerMessage(request) {
    const targetSessionId = sanitizeId(request.params && request.params.sessionId);
    if (!targetSessionId) {
      return { status: 400, jsonBody: { ok: false, error: 'Missing target sessionId' } };
    }

    const store = getStore();

    // 1. Host authentication (hostToken)
    const hostAuth = await authenticateHostRequestAsync(request, store);
    if (!hostAuth) {
      return { status: 401, jsonBody: { ok: false, error: 'Unauthorized host' } };
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return { status: 400, jsonBody: { ok: false, error: 'Invalid JSON body.' } };
    }

    const fromSessionId = sanitizeId(body.fromSessionId);
    const text = String(body.text || '').trim().slice(0, PEER_MESSAGE_MAX_CHARS);
    const replyToMessageId = sanitizeId(body.replyToMessageId);

    if (!fromSessionId) {
      return { status: 400, jsonBody: { ok: false, error: 'fromSessionId is required.' } };
    }
    if (!text) {
      return { status: 400, jsonBody: { ok: false, error: 'text is required.' } };
    }
    if (fromSessionId === targetSessionId) {
      return { status: 400, jsonBody: { ok: false, status: 'rejected', delivered: false, reason: 'self_send', error: '不能向当前会话自身发送跨会话消息。' } };
    }

    // 2. Anti-spoofing: verify fromSession belongs to authenticated host
    const fromSession = await store.getSession(fromSessionId);
    if (!fromSession) {
      return { status: 404, jsonBody: { ok: false, status: 'not_found', delivered: false, error: 'Source session not found.' } };
    }
    const fromHostAllowed = fromSession.kind === 'room'
      ? getRoomHostIds(fromSession).includes(hostAuth.hostId)
      : fromSession.hostId === hostAuth.hostId;
    if (!fromHostAllowed) {
      return { status: 403, jsonBody: { ok: false, error: 'Forbidden: fromSessionId does not belong to authenticated host.' } };
    }

    // 3. Target lookup
    const targetSession = await store.getSession(targetSessionId);
    if (!targetSession) {
      return { status: 404, jsonBody: { ok: false, status: 'not_found', delivered: false, error: '目标会话不存在。' } };
    }

    // 4. Member ACL check (ID is an address, not a capability token)
    const members = loadMembers();
    const member = members.find((m) => m.memberId === fromSession.memberId) || null;
    if (!member) {
      return { status: 403, jsonBody: { ok: false, error: 'Forbidden: source session member is not authorized.' } };
    }
    const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
    if (isAnyRelayOnly([fromSession, targetSession], hostMap, nodeMap)) return RELAY_ONLY_NO_CLOUD_STORAGE_ERROR;
    const targetNode = nodeMap.get(targetSession.hostId) || null;
    if (!canMemberAccessSession(member, targetSession, targetNode, nodeMap)) {
      return { status: 403, jsonBody: { ok: false, error: 'Forbidden: 无权访问目标会话或工作区。' } };
    }

    // 5. Rate limit & anti-loop (default one-way, at most 1 explicit return hop) & blocklist checks
    const recentFromMessages = await store.listMessages(fromSessionId, 80);
    const nowMs = Date.now();
    const recentOutgoingCount = recentFromMessages.filter((m) => {
      if (!m || m.role !== 'peer_agent') return false;
      if (m.peerDirection !== 'outgoing' && m.peerDirection !== 'reply_outgoing') return false;
      const ts = Date.parse(m.createdAt || '');
      return Number.isFinite(ts) && (nowMs - ts) < PEER_RATE_LIMIT_WINDOW_MS;
    }).length;
    if (recentOutgoingCount >= PEER_RATE_LIMIT_MAX_PER_WINDOW) {
      return {
        status: 429,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          ok: false,
          status: 'rejected',
          delivered: false,
          reason: 'rate_limited',
          error: '跨会话发消息过于频繁，请稍后再试。',
        },
      };
    }

    const peerMessageId = `pm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const targetBlockedList = Array.isArray(targetSession.blockedPeerSessionIds)
      ? targetSession.blockedPeerSessionIds
      : [];
    const isBlocked = targetBlockedList.includes(fromSessionId);

    let effectiveReplyToMessageId = replyToMessageId;
    if (!effectiveReplyToMessageId) {
      let lastUserIdx = -1;
      for (let i = recentFromMessages.length - 1; i >= 0; i -= 1) {
        if (recentFromMessages[i] && recentFromMessages[i].role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const sinceLastUser = recentFromMessages.slice(lastUserIdx + 1);
      for (let i = sinceLastUser.length - 1; i >= 0; i -= 1) {
        const m = sinceLastUser[i];
        if (
          m
          && m.role === 'peer_agent'
          && m.peerDirection === 'incoming'
          && m.fromSessionId === targetSessionId
        ) {
          effectiveReplyToMessageId = sanitizeId(m.peerMessageId || m.messageId);
          break;
        }
      }
    }

    let isReply = false;
    let peerDepth = 0;

    if (effectiveReplyToMessageId) {
      const origMsg = recentFromMessages.find((m) => (
        m
        && m.role === 'peer_agent'
        && (m.peerMessageId === effectiveReplyToMessageId || m.messageId === effectiveReplyToMessageId)
        && m.peerDirection === 'incoming'
        && m.fromSessionId === targetSessionId
      ));
      if (!origMsg || Number(origMsg.peerDepth || 0) >= 1) {
        return {
          status: 200,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: {
            ok: false,
            status: 'rejected',
            delivered: false,
            peerMessageId,
            reason: 'loop_prevented',
            error: '跨会话投递连续往返最多允许 1 次回传，禁止循环互聊。',
          },
        };
      }
      const alreadyReplied = recentFromMessages.some((m) => (
        m
        && m.role === 'peer_agent'
        && m.peerDirection === 'reply_outgoing'
        && m.replyToMessageId === effectiveReplyToMessageId
      ));
      if (alreadyReplied) {
        return {
          status: 200,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: {
            ok: false,
            status: 'rejected',
            delivered: false,
            peerMessageId,
            reason: 'already_replied',
            error: '该跨会话来信已回传过，连续往返最多允许回传一次。',
          },
        };
      }
      if (isBlocked) {
        return {
          status: 200,
          headers: { 'Cache-Control': 'no-store' },
          jsonBody: {
            ok: false,
            status: 'rejected',
            delivered: false,
            peerMessageId,
            reason: 'blocked',
            error: '目标会话已屏蔽当前来源会话。',
          },
        };
      }
      isReply = true;
      peerDepth = 1;
    } else if (isBlocked) {
      const reason = 'blocked';
      const errText = '目标会话已拒收当前来源会话。';
      const fromMsg = await store.appendMessage(fromSessionId, {
        role: 'peer_agent',
        content: text,
        fromSessionId,
        fromSessionTitle: fromSession.title || fromSessionId,
        fromHostId: hostAuth.hostId,
        toSessionId: targetSessionId,
        toSessionTitle: targetSession.title || targetSessionId,
        toHostId: targetSession.hostId || '',
        peerMessageId,
        peerDirection: 'outgoing',
        deliveryStatus: 'rejected',
        peerDepth: 0,
        peerReason: reason,
      });
      await sendToGroup({
        group: sessionGroup(fromSessionId),
        message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: fromMsg }, { sessionId: fromSessionId }),
      }).catch(() => {});
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          ok: false,
          status: 'rejected',
          delivered: false,
          peerMessageId,
          fromMessageId: fromMsg.messageId,
          reason,
          error: errText,
        },
      };
    }

    // 6. Delivery & persistence
    const baseMeta = {
      role: 'peer_agent',
      content: text,
      fromSessionId,
      fromSessionTitle: fromSession.title || fromSessionId,
      fromHostId: hostAuth.hostId,
      toSessionId: targetSessionId,
      toSessionTitle: targetSession.title || targetSessionId,
      toHostId: targetSession.hostId || '',
      peerMessageId,
      ...(effectiveReplyToMessageId ? { replyToMessageId: effectiveReplyToMessageId } : {}),
      peerDepth,
    };

    if (isReply) {
      const [fromMsg, targetMsg] = await Promise.all([
        store.appendMessage(fromSessionId, {
          ...baseMeta,
          peerDirection: 'reply_outgoing',
          deliveryStatus: 'delivered',
        }),
        store.appendMessage(targetSessionId, {
          ...baseMeta,
          peerDirection: 'reply_incoming',
          deliveryStatus: 'delivered',
        }),
      ]);
      await Promise.all([
        sendToGroup({
          group: sessionGroup(fromSessionId),
          message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: fromMsg }, { sessionId: fromSessionId }),
        }).catch(() => {}),
        sendToGroup({
          group: sessionGroup(targetSessionId),
          message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: targetMsg }, { sessionId: targetSessionId }),
        }).catch(() => {}),
      ]);
      // Do NOT wake target host on return hop (strict anti-loop guarantee).
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          ok: true,
          status: 'delivered',
          delivered: true,
          peerMessageId,
          replyToMessageId: effectiveReplyToMessageId,
          fromMessageId: fromMsg.messageId,
          targetMessageId: targetMsg.messageId,
        },
      };
    }

    // Initial peer ask (peerDepth === 0): check target host liveness
    const targetHost = hostMap.get(targetSession.hostId) || null;
    if (!isHostOnline(targetHost)) {
      const fromMsg = await store.appendMessage(fromSessionId, {
        ...baseMeta,
        peerDirection: 'outgoing',
        deliveryStatus: 'offline',
        peerReason: 'target_host_offline',
      });
      await sendToGroup({
        group: sessionGroup(fromSessionId),
        message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: fromMsg }, { sessionId: fromSessionId }),
      }).catch(() => {});
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          ok: false,
          status: 'offline',
          delivered: false,
          peerMessageId,
          fromMessageId: fromMsg.messageId,
          reason: 'target_host_offline',
          error: '目标会话所在宿主机当前离线，无法投递。',
        },
      };
    }

    const [fromMsg, targetMsg] = await Promise.all([
      store.appendMessage(fromSessionId, {
        ...baseMeta,
        peerDirection: 'outgoing',
        deliveryStatus: 'queued',
      }),
      store.appendMessage(targetSessionId, {
        ...baseMeta,
        peerDirection: 'incoming',
        deliveryStatus: 'queued',
      }),
    ]);

    const targetHostEnv = buildEnvelope(
      EVENT_TYPES.PEER_MESSAGE,
      {
        peerMessageId,
        fromSessionId,
        fromSessionTitle: fromSession.title || fromSessionId,
        fromHostId: hostAuth.hostId,
        targetSessionId,
        targetSessionTitle: targetSession.title || targetSessionId,
        text,
        peerDepth: 0,
        dshSessionId: targetSession.dshSessionId || '',
        workspacePath: targetSession.workspacePath || '',
        executionMode: 'hitl',
        member: {
          memberId: member.memberId,
          displayName: member.displayName,
          role: member.role,
          workspaceKey: member.workspaceKey,
          approvalPolicy: member.approvalPolicy,
          systemPromptHint: member.systemPromptHint,
        },
      },
      {
        sessionId: targetSessionId,
        hostId: targetSession.hostId,
        sessionGroup: sessionGroup(targetSessionId),
      },
    );

    const [dispatch] = await Promise.all([
      sendToGroup({
        group: hostGroup(targetSession.hostId),
        message: targetHostEnv,
      }).catch(() => ({ sent: false })),
      sendToGroup({
        group: sessionGroup(fromSessionId),
        message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: fromMsg }, { sessionId: fromSessionId }),
      }).catch(() => {}),
      sendToGroup({
        group: sessionGroup(targetSessionId),
        message: buildEnvelope(EVENT_TYPES.PEER_MESSAGE, { message: targetMsg }, { sessionId: targetSessionId }),
      }).catch(() => {}),
    ]);

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        ok: true,
        status: 'queued',
        delivered: true,
        dispatched: Boolean(dispatch && dispatch.sent),
        peerMessageId,
        fromMessageId: fromMsg.messageId,
        targetMessageId: targetMsg.messageId,
      },
    };
  }

  async function handleReadMessagePage(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    const messageId = sanitizeId(request.params && request.params.messageId);
    if (!sessionId || !messageId) {
      return { status: 400, jsonBody: { error: 'Missing sessionId or messageId', code: 'BAD_REQUEST' } };
    }

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found', code: 'NOT_FOUND' } };

    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }

    const message = typeof store.getMessage === 'function'
      ? await store.getMessage(sessionId, messageId)
      : ((await store.listMessages(sessionId, roomTimelineListLimit)).find((m) => m && m.messageId === messageId) || null);
    if (!message) {
      return { status: 404, jsonBody: { error: 'Message not found in this session', code: 'NOT_FOUND' } };
    }

    const rawOffset = getQueryParam(request, 'offset');
    const rawLimit = getQueryParam(request, 'limit');
    const expectedSha256 = getQueryParam(request, 'expectedSha256').trim().toLowerCase();
    const participantId = sanitizeId(getQueryParam(request, 'participantId'));
    const ackOnEof = ['1', 'true', 'yes'].includes(getQueryParam(request, 'ackOnEof').trim().toLowerCase());

    const offset = rawOffset === '' ? 0 : Number(rawOffset);
    if (!Number.isInteger(offset) || offset < 0) {
      return { status: 400, jsonBody: { error: 'Invalid offset: must be a non-negative integer.', code: 'INVALID_OFFSET' } };
    }
    const limit = rawLimit === '' ? resolveTimelinePageBytes() : Number(rawLimit);
    if (!Number.isFinite(limit) || limit < 1) {
      return { status: 400, jsonBody: { error: 'Invalid limit: must be a positive integer.', code: 'INVALID_LIMIT' } };
    }

    const page = sliceUtf8Page(String(message.content || ''), offset, limit);
    if (expectedSha256 && page.sha256.toLowerCase() !== expectedSha256) {
      return {
        status: 409,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          error: 'Message content hash mismatch; re-fetch timeline index before retrying.',
          code: 'HASH_MISMATCH',
          expectedSha256,
          actualSha256: page.sha256,
        },
      };
    }

    let cursor = null;
    if (page.eof && ackOnEof && participantId && canActorUpdateParticipantCursor(auth, session, participantId)) {
      const timeline = await store.listMessages(sessionId, roomTimelineListLimit);
      const { result } = await store.mutateSession(sessionId, (latest) => {
        const prevCursor = getParticipantReadCursor(latest, participantId);
        const nextCursor = advanceParticipantReadCursor(prevCursor, timeline, [messageId]);
        return {
          patch: {
            participantReadCursors: {
              ...(latest.participantReadCursors || {}),
              [participantId]: nextCursor,
            },
          },
          result: nextCursor,
        };
      });
      cursor = result || null;
    }

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        messageId,
        seq: Number.isInteger(message.seq) ? message.seq : 0,
        senderName: message.senderName || (message.role === 'user' ? '用户' : 'Agent'),
        ...page,
        ...(cursor ? { cursor } : {}),
      },
    };
  }

  async function handleCreateRoomArtifact(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId', code: 'BAD_REQUEST' } };

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found', code: 'NOT_FOUND' } };

    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }
    if (await isRelayOnlyTarget(store, session)) return RELAY_ONLY_NO_CLOUD_STORAGE_ERROR;

    let body = {};
    try {
      body = await request.json();
    } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'BAD_REQUEST' } };
    }

    const content = typeof body.content === 'string' ? body.content : '';
    const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
    const buffer = dataBase64 ? Buffer.from(dataBase64, 'base64') : Buffer.from(content, 'utf8');
    if (buffer.length === 0) {
      return { status: 400, jsonBody: { error: 'Artifact content is required.', code: 'BAD_REQUEST' } };
    }

    try {
      const artifact = await store.saveRoomArtifact(sessionId, {
        artifactId: body.artifactId,
        kind: body.kind || 'report',
        filename: body.filename || 'artifact.txt',
        mime: body.mime || 'text/plain; charset=utf-8',
        buffer,
        createdBy: auth.actorType === 'host' ? auth.hostId : (auth.member && auth.member.memberId) || '',
      });
      return {
        status: 201,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { artifact },
      };
    } catch (err) {
      return { status: 400, jsonBody: { error: err.message || 'Failed to save artifact', code: 'ARTIFACT_ERROR' } };
    }
  }

  async function handleReadArtifactPage(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    const artifactId = sanitizeId(request.params && request.params.artifactId);
    if (!sessionId || !artifactId) {
      return { status: 400, jsonBody: { error: 'Missing sessionId or artifactId', code: 'BAD_REQUEST' } };
    }

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found', code: 'NOT_FOUND' } };

    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }

    let record = typeof store.getRoomArtifact === 'function'
      ? await store.getRoomArtifact(sessionId, artifactId)
      : null;

    // Fallback: allow reading an attachment ONLY if it is referenced by a message in this session (Room ACL)
    if (!record && typeof store.getAttachment === 'function') {
      const messages = await store.listMessages(sessionId, roomTimelineListLimit);
      let matchedMeta = null;
      for (const msg of messages) {
        const arts = extractMessageArtifacts(msg);
        const hit = arts.find((a) => a.artifactId === artifactId);
        if (hit) {
          matchedMeta = hit;
          break;
        }
      }
      if (matchedMeta) {
        const att = await store.getAttachment(artifactId);
        if (att && Buffer.isBuffer(att.buffer)) {
          record = {
            artifactId,
            sessionId,
            kind: matchedMeta.kind || 'attachment',
            filename: matchedMeta.filename || att.filename || artifactId,
            mime: att.mime || matchedMeta.mime || 'application/octet-stream',
            version: matchedMeta.version || 1,
            sizeBytes: att.buffer.length,
            buffer: att.buffer,
          };
        }
      }
    }

    if (!record || !Buffer.isBuffer(record.buffer)) {
      return { status: 404, jsonBody: { error: 'Artifact not found in this session', code: 'NOT_FOUND' } };
    }

    const rawOffset = getQueryParam(request, 'offset');
    const rawLimit = getQueryParam(request, 'limit');
    const expectedSha256 = getQueryParam(request, 'expectedSha256').trim().toLowerCase();

    const offset = rawOffset === '' ? 0 : Number(rawOffset);
    if (!Number.isInteger(offset) || offset < 0) {
      return { status: 400, jsonBody: { error: 'Invalid offset: must be a non-negative integer.', code: 'INVALID_OFFSET' } };
    }
    const limit = rawLimit === '' ? resolveTimelinePageBytes() : Number(rawLimit);
    if (!Number.isFinite(limit) || limit < 1) {
      return { status: 400, jsonBody: { error: 'Invalid limit: must be a positive integer.', code: 'INVALID_LIMIT' } };
    }

    const page = sliceUtf8Page(record.buffer, offset, limit);
    if (expectedSha256 && page.sha256.toLowerCase() !== expectedSha256) {
      return {
        status: 409,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          error: 'Artifact hash mismatch; artifact version or digest changed.',
          code: 'HASH_MISMATCH',
          expectedSha256,
          actualSha256: page.sha256,
        },
      };
    }

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        artifactId: record.artifactId,
        filename: record.filename,
        kind: record.kind || 'artifact',
        mime: record.mime || 'text/plain; charset=utf-8',
        version: record.version || 1,
        ...page,
      },
    };
  }

  async function handleGetParticipantCursor(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    const participantId = sanitizeId(request.params && request.params.participantId);
    if (!sessionId || !participantId) {
      return { status: 400, jsonBody: { error: 'Missing sessionId or participantId', code: 'BAD_REQUEST' } };
    }

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found', code: 'NOT_FOUND' } };

    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        participantId,
        cursor: getParticipantReadCursor(session, participantId),
      },
    };
  }

  async function handleAckParticipantCursor(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    const participantId = sanitizeId(request.params && request.params.participantId);
    if (!sessionId || !participantId) {
      return { status: 400, jsonBody: { error: 'Missing sessionId or participantId', code: 'BAD_REQUEST' } };
    }

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found', code: 'NOT_FOUND' } };

    const auth = await authorizeRoomReadAccess(request, store, session);
    if (!auth.authorized) {
      return { status: auth.status, jsonBody: { error: auth.error, code: auth.code } };
    }
    if (!canActorUpdateParticipantCursor(auth, session, participantId)) {
      return {
        status: 403,
        jsonBody: { error: 'Not authorized to update read cursor for this participant.', code: 'FORBIDDEN_CURSOR_ACL' },
      };
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON body.', code: 'BAD_REQUEST' } };
    }

    const readMessageIds = Array.isArray(body.readMessageIds)
      ? body.readMessageIds.map((id) => sanitizeId(id)).filter(Boolean)
      : [];
    const timeline = await store.listMessages(sessionId, roomTimelineListLimit);
    const { result: cursor } = await store.mutateSession(sessionId, (latest) => {
      const prevCursor = getParticipantReadCursor(latest, participantId);
      const nextCursor = advanceParticipantReadCursor(prevCursor, timeline, readMessageIds);
      return {
        patch: {
          participantReadCursors: {
            ...(latest.participantReadCursors || {}),
            [participantId]: nextCursor,
          },
        },
        result: nextCursor,
      };
    });

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        sessionId,
        participantId,
        cursor,
      },
    };
  }

  return {
    handleReadPeerReferences,
    handleSendPeerMessage,
    handleReadMessagePage,
    handleCreateRoomArtifact,
    handleReadArtifactPage,
    handleGetParticipantCursor,
    handleAckParticipantCursor,
  };
}

module.exports = {
  PEER_MESSAGE_MAX_CHARS,
  PEER_RATE_LIMIT_WINDOW_MS,
  PEER_RATE_LIMIT_MAX_PER_WINDOW,
  getQueryParam,
  authorizeRoomReadAccess,
  canActorUpdateParticipantCursor,
  createRoomCollaborationHandlers,
};
