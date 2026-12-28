'use strict';

const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { mergeCapabilitiesMonotonic, sanitizeAdapterLabel, sanitizeAdapterType } = require('./cloudAgentSanitizers');
const { ROLES, sanitizeId } = require('./protocol');
const { loadNodeAndHostMaps } = require('./roomParticipants');

const MAX_HANDOFF_LINKS = 20;
const DEFAULT_HANDOFF_BRIEF_MAX_CHARS = 2400;
const MIN_HANDOFF_BRIEF_MAX_CHARS = 160;
const MAX_NOTE_CHARS = 1000;

function cleanLine(value, limit = 260) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function cleanMultiline(value, limit = 8000) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, limit);
}

function clipStartEnd(text, budget) {
  const source = String(text || '').trim();
  if (!source || budget <= 0) return '';
  if (source.length <= budget) return source;
  if (budget <= 24) return source.slice(0, budget);
  const markerTemplate = (omitted) => `\n…[clipped ${omitted} chars]…\n`;
  const approxMarkerLen = markerTemplate(source.length).length;
  const contentBudget = Math.max(8, budget - approxMarkerLen);
  const headLen = Math.ceil(contentBudget * 0.55);
  const tailLen = Math.max(0, contentBudget - headLen);
  const omitted = Math.max(1, source.length - headLen - tailLen);
  const marker = markerTemplate(omitted);
  const finalContentBudget = Math.max(4, budget - marker.length);
  const finalHead = Math.ceil(finalContentBudget * 0.55);
  const finalTail = Math.max(0, finalContentBudget - finalHead);
  const head = source.slice(0, finalHead).trimEnd();
  const tail = finalTail > 0 ? source.slice(source.length - finalTail).trimStart() : '';
  return `${head}${marker}${tail}`.slice(0, budget);
}

function selectLastReplyMessage(recentMessages = []) {
  if (!Array.isArray(recentMessages) || recentMessages.length === 0) return null;
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i];
    if (msg && msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
      return msg;
    }
  }
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i];
    if (msg && msg.role !== 'system' && typeof msg.content === 'string' && msg.content.trim()) {
      return msg;
    }
  }
  return null;
}

function buildHandoffBrief({
  sourceSession = {},
  recentMessages = [],
  note = '',
  maxChars = DEFAULT_HANDOFF_BRIEF_MAX_CHARS,
} = {}) {
  const limit = Number.isFinite(Number(maxChars))
    ? Math.max(MIN_HANDOFF_BRIEF_MAX_CHARS, Math.floor(Number(maxChars)))
    : DEFAULT_HANDOFF_BRIEF_MAX_CHARS;

  const sessionId = sanitizeId(sourceSession.sessionId) || 'unknown';
  const hostId = cleanLine(sourceSession.hostId || '', 64);
  const title = cleanLine(sourceSession.title || 'Untitled session', 120);
  const workspaceTitle = cleanLine(sourceSession.workspaceTitle || '', 80);
  const workspacePath = cleanLine(sourceSession.workspacePath || '', 260);
  const cleanNote = cleanMultiline(note, MAX_NOTE_CHARS);

  const headerLines = [
    '[Cross-Session Handoff Reference]',
    `- Source Session: ${sessionId} (${title})`,
    ...(hostId ? [`- Source Host: ${hostId}`] : []),
    ...(workspacePath
      ? [`- Source Workspace: ${workspacePath}${workspaceTitle && workspaceTitle !== workspacePath ? ` (${workspaceTitle})` : ''}`]
      : (workspaceTitle ? [`- Source Workspace: ${workspaceTitle}`] : [])),
  ];
  const header = headerLines.join('\n');

  const lastReply = selectLastReplyMessage(recentMessages);
  const rawReply = lastReply ? cleanMultiline(lastReply.content, 50000) : '';

  const notePrefix = cleanNote ? '\n\nHandoff Note:\n' : '';
  const replyPrefix = rawReply ? '\n\nLast Reply Excerpt:\n' : '';

  if (header.length >= limit) {
    return header.slice(0, limit);
  }

  let remaining = limit - header.length;
  let noteBlock = '';
  let replyBlock = '';

  if (cleanNote && remaining > notePrefix.length + 12) {
    const noteBudget = rawReply
      ? Math.min(cleanNote.length, Math.max(48, Math.floor((remaining - notePrefix.length) * 0.45)))
      : (remaining - notePrefix.length);
    const clippedNote = clipStartEnd(cleanNote, noteBudget);
    noteBlock = `${notePrefix}${clippedNote}`;
    remaining -= noteBlock.length;
  }

  if (rawReply && remaining > replyPrefix.length + 16) {
    const replyBudget = remaining - replyPrefix.length;
    const clippedReply = clipStartEnd(rawReply, replyBudget);
    replyBlock = `${replyPrefix}${clippedReply}`;
  }

  return `${header}${noteBlock}${replyBlock}`.slice(0, limit);
}

function resolveSessionAgentType(adapterType) {
  const clean = sanitizeAdapterType(adapterType, 'dsh');
  return clean === 'copilot-cli' ? 'copilot' : clean;
}

function normalizeComparePath(value) {
  const cleaned = cleanLine(value, 260);
  if (!cleaned) return '';
  return cleaned.replace(/[\\/]+$/, (m, offset) => (
    offset === 0 || (offset === 2 && cleaned[1] === ':') ? m : ''
  ));
}

async function createSessionHandoff(store, {
  sourceSession,
  member,
  targetHostId,
  targetWorkspacePath = '',
  targetWorkspaceTitle = '',
  targetWorkspaceId = '',
  targetModel = '',
  title = '',
  note = '',
  nodeMap: providedNodeMap = null,
  hostMap: providedHostMap = null,
  recentMessages = null,
} = {}) {
  if (!member || !member.memberId) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  }
  if (!sourceSession || !sourceSession.sessionId) {
    return { ok: false, status: 404, code: 'SOURCE_SESSION_NOT_FOUND', error: 'Source session not found.' };
  }

  let nodeMap = providedNodeMap;
  let hostMap = providedHostMap;
  if (!nodeMap || !hostMap) {
    const maps = await loadNodeAndHostMaps(store);
    nodeMap = nodeMap || maps.nodeMap;
    hostMap = hostMap || maps.hostMap;
  }

  const sourceNode = nodeMap.get(sourceSession.hostId) || null;
  if (!canMemberAccessSession(member, sourceSession, sourceNode, nodeMap)) {
    return { ok: false, status: 403, code: 'SOURCE_SESSION_FORBIDDEN', error: 'Forbidden access to source session.' };
  }

  const cleanTargetHostId = sanitizeId(targetHostId);
  if (!cleanTargetHostId) {
    return { ok: false, status: 400, code: 'INVALID_TARGET_HOST', error: 'targetHostId is required.' };
  }

  const targetNode = nodeMap.get(cleanTargetHostId) || null;
  const targetHost = hostMap.get(cleanTargetHostId) || null;
  if (!targetNode && !targetHost) {
    return { ok: false, status: 404, code: 'TARGET_HOST_NOT_FOUND', error: 'Target host not found.' };
  }
  if (targetNode && (targetNode.enabled === false || targetNode.disabled === true)) {
    return { ok: false, status: 403, code: 'TARGET_HOST_DISABLED', error: 'Target host is disabled.' };
  }
  if (!canMemberAccessAgentNode(member, cleanTargetHostId, targetNode)) {
    return { ok: false, status: 403, code: 'TARGET_HOST_FORBIDDEN', error: 'Target host not permitted for this member.' };
  }

  const targetCaps = mergeCapabilitiesMonotonic(targetHost, targetNode);
  const workspaceMode = targetCaps.workspaceMode || 'local';
  const allowsVirtualWorkspace = workspaceMode === 'cloud' || workspaceMode === 'none';

  const requestedWorkspaceId = cleanLine(targetWorkspaceId, 80);
  const requestedWorkspacePath = cleanLine(targetWorkspacePath, 260);
  const requestedWorkspaceTitle = cleanLine(targetWorkspaceTitle, 60);
  const syncedTree = Array.isArray(targetHost?.workspaceTree) ? targetHost.workspaceTree : [];

  let resolvedWorkspaceId = '';
  let resolvedWorkspacePath = '';
  let resolvedWorkspaceTitle = '';

  if (requestedWorkspaceId === '__ungrouped__' && !allowsVirtualWorkspace) {
    return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Ungrouped workspace cannot be used as a handoff target.' };
  }

  if (requestedWorkspaceId || requestedWorkspacePath) {
    const byId = requestedWorkspaceId
      ? syncedTree.find((ws) => ws && String(ws.workspaceId) === requestedWorkspaceId)
      : null;
    const normRequestedPath = normalizeComparePath(requestedWorkspacePath);
    const byPath = requestedWorkspacePath
      ? syncedTree.find((ws) => ws && typeof ws.path === 'string' && normalizeComparePath(ws.path) === normRequestedPath)
      : null;

    if (!allowsVirtualWorkspace) {
      if (requestedWorkspaceId && !byId) {
        return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Target workspace is not in the synced host workspace list.' };
      }
      if (requestedWorkspacePath && !byPath) {
        return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Target workspace path is not in the synced host workspace list.' };
      }
      if (byId && byPath && String(byId.workspaceId) !== String(byPath.workspaceId)) {
        return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Target workspaceId and workspacePath refer to different workspaces.' };
      }
      const matchedWs = byId || byPath;
      if (!matchedWs || typeof matchedWs.path !== 'string' || !matchedWs.path.trim()) {
        return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Target workspace is missing a valid synced path.' };
      }
      resolvedWorkspaceId = cleanLine(matchedWs.workspaceId, 80);
      resolvedWorkspacePath = cleanLine(matchedWs.path, 260);
      resolvedWorkspaceTitle = cleanLine(matchedWs.title || requestedWorkspaceTitle || resolvedWorkspaceId, 60);
    } else {
      if (byId && byPath && String(byId.workspaceId) !== String(byPath.workspaceId)) {
        return { ok: false, status: 400, code: 'INVALID_TARGET_WORKSPACE', error: 'Target workspaceId and workspacePath refer to different workspaces.' };
      }
      const matchedWs = byId || byPath;
      if (matchedWs) {
        resolvedWorkspaceId = cleanLine(matchedWs.workspaceId, 80);
        resolvedWorkspacePath = typeof matchedWs.path === 'string' ? cleanLine(matchedWs.path, 260) : '';
        resolvedWorkspaceTitle = cleanLine(matchedWs.title || requestedWorkspaceTitle || resolvedWorkspaceId, 60);
      } else {
        resolvedWorkspaceId = requestedWorkspaceId;
        resolvedWorkspacePath = requestedWorkspacePath;
        resolvedWorkspaceTitle = requestedWorkspaceTitle || requestedWorkspaceId.slice(0, 60);
      }
    }
  }

  if (member.role !== ROLES.OWNER && resolvedWorkspaceId) {
    const hiddenForMember = Array.isArray(targetNode?.hiddenWorkspaces?.[member.memberId])
      ? targetNode.hiddenWorkspaces[member.memberId]
      : [];
    if (hiddenForMember.includes(resolvedWorkspaceId)) {
      return { ok: false, status: 403, code: 'TARGET_WORKSPACE_FORBIDDEN', error: 'Target workspace is restricted for this member.' };
    }
  }

  const cleanTargetModel = cleanLine(targetModel, 100);
  const messages = Array.isArray(recentMessages)
    ? recentMessages
    : (typeof store.listMessages === 'function'
      ? await store.listMessages(sourceSession.sessionId, 12).catch(() => [])
      : []);
  const handoffBrief = buildHandoffBrief({
    sourceSession,
    recentMessages: messages,
    note,
  });

  const nowIso = new Date().toISOString();
  const sourceTitle = cleanLine(sourceSession.title || 'Untitled session', 80) || 'Untitled session';
  const handoffFrom = {
    sessionId: sourceSession.sessionId,
    title: sourceTitle,
    hostId: sanitizeId(sourceSession.hostId) || '',
    workspaceTitle: cleanLine(sourceSession.workspaceTitle || '', 60),
    at: nowIso,
  };

  const targetTitle = cleanLine(title || sourceTitle, 80) || sourceTitle;
  const resolvedAdapterType = sanitizeAdapterType(
    (targetNode && targetNode.adapterType) || (targetHost && targetHost.adapterType) || 'dsh',
    'dsh',
  );
  const resolvedAdapterLabel = sanitizeAdapterLabel(
    (targetNode && targetNode.adapterLabel) || (targetHost && targetHost.adapterLabel) || '',
  );
  const isTargetRelayOnly = targetCaps.relayOnly === true;

  const created = await store.createSession({
    memberId: member.memberId,
    hostId: cleanTargetHostId,
    title: targetTitle,
    agentType: resolveSessionAgentType(resolvedAdapterType),
    ...(resolvedAdapterLabel ? { adapterLabel: resolvedAdapterLabel } : {}),
    ...(isTargetRelayOnly ? { relayOnly: true } : {}),
    workspaceKey: member.workspaceKey,
    workspaceId: resolvedWorkspaceId,
    workspaceTitle: resolvedWorkspaceTitle,
    workspacePath: resolvedWorkspacePath,
    sourceSessionId: sourceSession.sessionId,
    sourceSessionTitle: sourceTitle,
    ...(cleanTargetModel ? { preferredModel: cleanTargetModel } : {}),
  });

  const { session: targetSession } = await store.mutateSession(created.sessionId, () => ({
    patch: {
      handoffFrom,
      ...(!isTargetRelayOnly ? { handoffBrief } : {}),
      ...(cleanTargetModel ? { preferredModel: cleanTargetModel } : {}),
    },
  }));

  const handoffToEntry = {
    sessionId: targetSession.sessionId,
    title: targetSession.title,
    hostId: cleanTargetHostId,
    workspaceTitle: resolvedWorkspaceTitle,
    workspacePath: resolvedWorkspacePath,
    at: nowIso,
  };

  const { session: updatedSourceSession } = await store.mutateSession(sourceSession.sessionId, (latest) => {
    const existing = Array.isArray(latest.handoffTo)
      ? latest.handoffTo.filter((entry) => entry && entry.sessionId && entry.sessionId !== targetSession.sessionId)
      : [];
    const next = [...existing, handoffToEntry].slice(-MAX_HANDOFF_LINKS);
    return { patch: { handoffTo: next }, result: next };
  });

  return {
    ok: true,
    status: 201,
    session: targetSession,
    sourceSession: updatedSourceSession || sourceSession,
    handoffFrom,
    handoffTo: handoffToEntry,
    handoffBrief,
  };
}

module.exports = {
  MAX_HANDOFF_LINKS,
  DEFAULT_HANDOFF_BRIEF_MAX_CHARS,
  buildHandoffBrief,
  createSessionHandoff,
};
