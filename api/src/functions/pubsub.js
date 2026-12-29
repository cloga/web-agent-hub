'use strict';

const { app } = require('@azure/functions');
const crypto = require('node:crypto');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('../lib/auth');
const { hostGroup, memberGroup, sessionGroup, sanitizeId, buildEnvelope, ROUTED_FOLLOWUP_ROLE } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { createClientAccessUrl, sendToGroup } = require('../lib/webPubSub');
const { getRoomHostIds, resolveParticipantHostId } = require('../lib/groupChat');
const { isRelayOnlySnapshot } = require('../lib/cloudAgentSanitizers');
const { validateLimitsOverride } = require('../lib/workflowProjections');
const { resolveHostActionApproval } = require('./hostAction');
const { resolveChiefHandoffApproval } = require('../lib/chiefHandoffApproval');

const COMMAND_TYPES = new Set([
  'mcp.list', 'mcp.reconnect', 'turn.cancel', 'turn.approval_decision', 'turn.question_answer', 'file.fetch', 'workflow.resume',
]);
const response = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(value) && !['.', '..'].includes(value);
const text = (value, limit) => typeof value === 'string' && value.length > 0
  && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
const answerText = (value, limit) => typeof value === 'string' && value.length <= limit
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

function commandPayload(type, raw, context) {
  const { member, workspacePath, externalSessionId } = context;
  if (type === 'turn.cancel') return {};
  if (type === 'turn.approval_decision') {
    return text(raw.approvalId, 256) && ['allowed-once', 'rejected'].includes(raw.decision)
      ? { approvalId: raw.approvalId, decision: raw.decision } : null;
  }
  if (type === 'turn.question_answer') {
    if (!text(raw.questionId, 256) || typeof raw.cancelled !== 'boolean'
      || !Array.isArray(raw.answers) || raw.answers.length > 20) return null;
    const answers = [];
    for (const answer of raw.answers) {
      if (!object(answer) || !text(answer.id, 256) || !Array.isArray(answer.selected)
        || answer.selected.length > 32 || answer.selected.some((s) => !answerText(s, 1000))
        || (answer.custom !== undefined && !answerText(answer.custom, 8000))) return null;
      answers.push({ id: answer.id, selected: answer.selected,
        ...(answer.custom !== undefined ? { custom: answer.custom } : {}) });
    }
    return { questionId: raw.questionId, cancelled: raw.cancelled, answers };
  }
  if (type === 'file.fetch') {
    if (!text(raw.requestId, 128) || !text(raw.path, 4096)) return null;
    return {
      requestId: raw.requestId, path: raw.path, workspacePath,
      member: { memberId: member.memberId, role: member.role, workspaceKey: member.workspaceKey },
    };
  }
  if (type === 'workflow.resume') {
    if (!id(raw.runId)) return null;
    if (raw.projectId !== undefined && !text(raw.projectId, 128)) return null;
    let limits;
    if (raw.limits !== undefined) {
      const checked = validateLimitsOverride(raw.limits);
      if (!checked.ok) return null;
      limits = checked.limits;
    }
    return {
      runId: raw.runId,
      ...(raw.projectId ? { projectId: raw.projectId } : {}),
      ...(limits ? { limits } : {}),
      approvedBy: member.memberId,
    };
  }
  if (type === 'mcp.reconnect' && !text(raw.serverId, 120)) return null;
  if (raw.requestId !== undefined && !text(raw.requestId, 128)) return null;
  return {
    requestId: raw.requestId || crypto.randomUUID(), workspacePath, externalSessionId, memberId: member.memberId,
    ...(type === 'mcp.reconnect' ? { serverId: raw.serverId } : {}),
  };
}

async function resolveCommandTarget(store, member, body) {
  if (!id(body.hostId) || !id(body.sessionId)) return { error: response(400, { error: 'invalid_command' }) };
  const [session, nodes, hosts] = await Promise.all([
    store.getSession(body.sessionId), store.listAgentNodes(), store.listHosts(),
  ]);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
    return { error: response(404, { error: 'session_not_found' }) };
  }
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  const node = nodeMap.get(body.hostId), heartbeat = hosts.find((host) => host.hostId === body.hostId);
  const assigned = session.kind === 'room' ? getRoomHostIds(session).includes(body.hostId) : session.hostId === body.hostId;
  if (!assigned || (!node && !heartbeat) || (node && (node.enabled === false || node.disabled === true))
    || !canMemberAccessAgentNode(member, body.hostId, node)
    || !canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { error: response(403, { error: 'Forbidden' }) };
  }
  if (body.type === 'file.fetch' && isRelayOnlySnapshot(session, heartbeat, node)) {
    return {
      error: response(400, {
        error: 'Cloud file fetch is disabled in relay-only mode.',
        code: 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS',
      }),
    };
  }
  let workspace = session;
  if (session.kind === 'room') {
    const configs = session.participantConfigs || {};
    const activeParticipant = session.activeHopChain?.activeTurns?.[body.turnId]
      || session.activeHopChain?.activeBatch?.tasks?.[body.turnId]?.participantId;
    const candidates = (session.participants || []).filter((pid) => resolveParticipantHostId(pid, configs) === body.hostId);
    const participant = candidates.includes(activeParticipant) ? activeParticipant : candidates[0];
    workspace = configs[participant] || {};
    if (body.type === 'file.fetch' && !candidates.includes(activeParticipant)
      && new Set(candidates.map((pid) => configs[pid]?.workspacePath || '')).size > 1) {
      return { error: response(409, { error: 'ambiguous_workspace' }) };
    }
  }
  const hidden = node?.hiddenWorkspaces?.[member.memberId];
  if (member.role !== 'owner' && Array.isArray(hidden) && hidden.includes(workspace.workspaceId)) {
    return { error: response(403, { error: 'Forbidden' }) };
  }
  return {
    member, workspacePath: text(workspace.workspacePath, 500) ? workspace.workspacePath : '',
    externalSessionId: text(workspace.externalSessionId || workspace.dshSessionId, 128)
      ? workspace.externalSessionId || workspace.dshSessionId : '',
  };
}

async function handlePubsubCommand(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return response(401, { error: 'Unauthorized' });
  let body;
  try { body = await request.json(); } catch { return response(400, { error: 'invalid_command' }); }
  if (!object(body) || Buffer.byteLength(JSON.stringify(body)) > 30000
    || !COMMAND_TYPES.has(body.type) || !id(body.hostId) || !id(body.sessionId)
    || (body.payload !== undefined && !object(body.payload))
    || (body.turnId !== undefined && !text(body.turnId, 128))
    || (body.type.startsWith('turn.') && !text(body.turnId, 128))) {
    return response(400, { error: 'invalid_command' });
  }
  const target = await resolveCommandTarget(getStore(), member, body);
  if (target.error) return target.error;
  const payload = commandPayload(body.type, body.payload || {}, target);
  if (!payload) return response(400, { error: 'invalid_command' });
  if (body.type === 'turn.approval_decision' && payload.approvalId.startsWith('apr_chh_')) {
    const resolved = await resolveChiefHandoffApproval({
      store: getStore(),
      approvalId: payload.approvalId,
      expectedSessionId: body.sessionId,
      member,
      decision: payload.decision,
      fromInbox: false,
    });
    if (!resolved.ok) {
      return response(resolved.status || 409, { error: resolved.error || 'chief_handoff_approval_failed', code: resolved.code || 'CHIEF_HANDOFF_APPROVAL_FAILED' });
    }
    return response(202, { ok: true, runId: resolved.runId, status: resolved.status, ...(resolved.turnId ? { turnId: resolved.turnId } : {}) });
  }
  if (body.type === 'turn.approval_decision' && payload.approvalId.startsWith('apr_hac_')) {
    const resolved = await resolveHostActionApproval({
      store: getStore(),
      approvalId: payload.approvalId,
      expectedSessionId: body.sessionId,
      member,
      decision: payload.decision,
      fromInbox: false,
    });
    if (!resolved.ok) {
      return response(resolved.status || 409, { error: resolved.error || 'host_action_approval_failed', code: resolved.code || 'HOST_ACTION_APPROVAL_FAILED' });
    }
    return response(202, { ok: true, runId: resolved.runId, status: resolved.status });
  }
  let sent = false;
  try {
    const result = await sendToGroup({
      group: hostGroup(body.hostId), message: buildEnvelope(body.type, payload, {
        hostId: body.hostId, sessionId: body.sessionId, ...(body.turnId ? { turnId: body.turnId } : {}),
      }),
    });
    sent = result.sent === true;
  } catch { /* Do not expose host transport responses or report failed delivery as success. */ }
  return sent ? response(202, { ok: true }) : response(503, { error: 'command_dispatch_failed' });
}

async function handleNegotiate(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  // 1. Host adapter negotiation (DSH plugin / Copilot worker)
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (hostAuth) {
    const hGroup = hostGroup(hostAuth.hostId);
    const roles = [
      `webpubsub.joinLeaveGroup.${hGroup}`,
      `webpubsub.sendToGroup.${hGroup}`,
      'webpubsub.joinLeaveGroup',
      'webpubsub.sendToGroup',
    ];
    const access = createClientAccessUrl({
      userId: `host:${hostAuth.hostId}`,
      roles,
      expirationSec: 3600,
    });
    if (!access) {
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: {
          mode: 'storage_fallback',
          reason: 'WEB_PUBSUB_CONNECTION_STRING is not configured.',
          hostId: hostAuth.hostId,
          hostGroup: hGroup,
        },
      };
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        mode: 'webpubsub',
        protocol: 'json.webpubsub.azure.v1',
        hostId: hostAuth.hostId,
        hostGroup: hGroup,
        url: access.url,
        expiresAt: access.expiresAt,
      },
    };
  }

  // 2. Member web client negotiation
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }

  const roles = [
    `webpubsub.joinLeaveGroup.${memberGroup(member.memberId)}`,
  ];

  const agentNodes = typeof store.listAgentNodes === 'function' ? await store.listAgentNodes() : [];
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));

  // Scope session group access to requested session or all accessible shared family sessions
  const requestedSessionId = sanitizeId(body.sessionId);
  const sessions = requestedSessionId ? [await store.getSession(requestedSessionId)]
    : await store.listSessionsForMember(member.memberId, true);
  for (const sess of sessions.filter((s) => s && s.sessionRole !== ROUTED_FOLLOWUP_ROLE
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)).slice(0, 25)) {
    roles.push(`webpubsub.joinLeaveGroup.${sessionGroup(sess.sessionId)}`);
  }

  // Browser commands must pass authenticated HTTP routes: group grants cannot restrict event types.

  const uniqueRoles = Array.from(new Set(roles));
  const access = createClientAccessUrl({
    userId: `member:${member.memberId}`,
    roles: uniqueRoles,
    expirationSec: 3600,
  });

  if (!access) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        mode: 'storage_fallback',
        reason: 'WEB_PUBSUB_CONNECTION_STRING is not configured.',
        memberGroup: memberGroup(member.memberId),
      },
    };
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      mode: 'webpubsub',
      protocol: 'json.webpubsub.azure.v1',
      memberGroup: memberGroup(member.memberId),
      url: access.url,
      expiresAt: access.expiresAt,
    },
  };
}

app.http('pubsubNegotiate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'pubsub/negotiate',
  handler: handleNegotiate,
});

app.http('pubsubCommand', {
  methods: ['POST'], authLevel: 'anonymous', route: 'pubsub/command', handler: handlePubsubCommand,
});

module.exports = { handleNegotiate, handlePubsubCommand, resolveCommandTarget };
