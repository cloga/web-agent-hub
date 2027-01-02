'use strict';

const {
  authenticateHostRequestAsync,
  canMemberAccessAgentNode,
  canMemberAccessSession,
  canMemberDispatchHost,
  findMemberById,
} = require('./auth');
const { recordDeviceCreatedSession } = require('./deviceRegistry');
const { confirmedOwnerProfileId, confirmedOwnerSettings } = require('./deviceVoiceprintOwner');
const { ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('./protocol');

function isDirectDeviceBindableSession(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.kind === 'room') return false;
  if (session.isSuperMaster) return false;
  if (session.sessionRole) return false;
  return true;
}

async function loadAgentNode(store, hostId, nodeMap = null) {
  if (!hostId) return null;
  if (nodeMap && typeof nodeMap.get === 'function' && nodeMap.has(hostId)) {
    return nodeMap.get(hostId) || null;
  }
  if (store && typeof store.getAgentNode === 'function') {
    return store.getAgentNode(hostId).catch(() => null);
  }
  return null;
}

async function listOwnedDeviceRecords(store, hostId) {
  const safeHostId = sanitizeId(hostId);
  if (!safeHostId || !store || typeof store.getDeviceRegistry !== 'function') return [];
  const current = await store.getDeviceRegistry().catch(() => null);
  const devices = current?.value?.devices;
  if (!devices || typeof devices !== 'object' || Array.isArray(devices)) return [];
  return Object.values(devices).filter(
    (record) => record && typeof record === 'object' && record.hostId === safeHostId && record.authorizedGrant,
  );
}

async function validateAndBuildDeviceGrant(store, member, action, payload, { nodeMap = null } = {}) {
  if (!member || !member.memberId) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  if (action === 'bind_session') {
    const sessionId = sanitizeId(payload?.sessionId);
    if (!sessionId) return { ok: false, status: 400, error: 'bind_session requires sessionId.' };
    const session = typeof store.getSession === 'function' ? await store.getSession(sessionId) : null;
    if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
      return { ok: false, status: 404, error: 'Session not found.' };
    }
    if (!isDirectDeviceBindableSession(session)) {
      return { ok: false, status: 403, error: 'Device can only be bound to a direct session.' };
    }
    const sessionNode = await loadAgentNode(store, session.hostId, nodeMap);
    const effectiveNodeMap = nodeMap || (sessionNode ? new Map([[session.hostId, sessionNode]]) : new Map());
    if (!canMemberAccessSession(member, session, sessionNode, effectiveNodeMap)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, effectiveNodeMap);
    if (!dispatchPerm || !dispatchPerm.allowed) {
      return { ok: false, status: 403, error: dispatchPerm?.reason || 'Forbidden' };
    }
    return {
      ok: true,
      grant: {
        memberId: member.memberId,
        allowedHostId: '',
        allowedSessionId: session.sessionId,
        createdSessionId: '',
        toolPolicy: 'safe_readonly',
        updatedAt: new Date().toISOString(),
      },
    };
  }

  if (action === 'bind_compute') {
    let targetHostId = sanitizeId(payload?.hostId || '');
    const targetSessionId = sanitizeId(payload?.sessionId || '');
    if (!targetHostId && !targetSessionId) {
      return { ok: false, status: 400, error: 'bind_compute requires hostId or sessionId.' };
    }
    if (targetSessionId) {
      const session = typeof store.getSession === 'function' ? await store.getSession(targetSessionId) : null;
      if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) {
        return { ok: false, status: 404, error: 'Session not found.' };
      }
      if (!isDirectDeviceBindableSession(session)) {
        return { ok: false, status: 403, error: 'Device can only be bound to a direct session.' };
      }
      if (targetHostId && session.hostId && session.hostId !== targetHostId) {
        return { ok: false, status: 400, error: 'Bound session does not belong to the selected host.' };
      }
      if (!targetHostId) targetHostId = sanitizeId(session.hostId || '');
      const sessionNode = await loadAgentNode(store, session.hostId, nodeMap);
      const effectiveNodeMap = nodeMap || (sessionNode ? new Map([[session.hostId, sessionNode]]) : new Map());
      if (!canMemberAccessSession(member, session, sessionNode, effectiveNodeMap)) {
        return { ok: false, status: 403, error: 'Forbidden' };
      }
      const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, effectiveNodeMap);
      if (!dispatchPerm || !dispatchPerm.allowed) {
        return { ok: false, status: 403, error: dispatchPerm?.reason || 'Forbidden' };
      }
    }
    if (targetHostId) {
      const targetNode = await loadAgentNode(store, targetHostId, nodeMap);
      if (!canMemberAccessAgentNode(member, targetHostId, targetNode)) {
        return { ok: false, status: 403, error: 'Host not permitted for this member.' };
      }
    }
    return {
      ok: true,
      grant: {
        memberId: member.memberId,
        allowedHostId: targetHostId,
        allowedSessionId: targetSessionId,
        createdSessionId: '',
        toolPolicy: 'safe_readonly',
        updatedAt: new Date().toISOString(),
      },
    };
  }

  return { ok: false, status: 400, error: 'Unsupported device grant action.' };
}

function clampDeviceGatewayExecutionMode(requestedMode) {
  // StackChan is permanently locked to read-only voice front desk (never hitl/autopilot,
  // even for legacy persisted grants). Write/engineering requests delegate via Chief handoff.
  const req = String(requestedMode || '').trim().toLowerCase();
  return req === 'no_tools' ? 'no_tools' : 'readonly';
}

async function authorizeDeviceGatewaySessionCreate(store, hostAuth, targetHostId, { nodeMap = null, env = process.env } = {}) {
  const cleanTargetHostId = sanitizeId(targetHostId);
  if (!hostAuth?.hostId || !cleanTargetHostId) return null;
  const records = await listOwnedDeviceRecords(store, hostAuth.hostId);
  if (records.length === 0) return null;

  const deviceNode = await loadAgentNode(store, hostAuth.hostId, nodeMap);
  const targetNode = await loadAgentNode(store, cleanTargetHostId, nodeMap);

  for (const record of records) {
    const grant = record.authorizedGrant;
    if (!grant || grant.allowedHostId !== cleanTargetHostId || !grant.memberId) continue;
    const member = findMemberById(grant.memberId, env);
    if (!member) continue;
    if (!canMemberAccessAgentNode(member, hostAuth.hostId, deviceNode)) continue;
    if (!canMemberAccessAgentNode(member, cleanTargetHostId, targetNode)) continue;
    return { member, deviceId: record.deviceId, deviceKind: record.kind || 'stackchan', grant };
  }
  return null;
}

async function authorizeDeviceGatewaySessionAccess(store, hostAuth, session, { nodeMap = null, env = process.env, preferredDeviceId } = {}) {
  if (!hostAuth?.hostId || !isDirectDeviceBindableSession(session)) return null;
  const sessionId = sanitizeId(session.sessionId);
  if (!sessionId) return null;
  const records = await listOwnedDeviceRecords(store, hostAuth.hostId);
  if (records.length === 0) return null;

  const deviceNode = await loadAgentNode(store, hostAuth.hostId, nodeMap);
  const sessionNode = await loadAgentNode(store, session.hostId, nodeMap);
  const effectiveNodeMap = nodeMap || (sessionNode ? new Map([[session.hostId, sessionNode]]) : new Map());

  // A device hint can only disambiguate grants already held by this authenticated host.
  const preferred = records.findIndex((record) => record.deviceId === preferredDeviceId);
  if (preferred > 0) records.unshift(...records.splice(preferred, 1));
  for (const record of records) {
    const grant = record.authorizedGrant;
    if (!grant || !grant.memberId) continue;
    if (grant.allowedSessionId !== sessionId && grant.createdSessionId !== sessionId) continue;
    const member = findMemberById(grant.memberId, env);
    if (!member) continue;
    if (!canMemberAccessAgentNode(member, hostAuth.hostId, deviceNode)) continue;
    if (!canMemberAccessSession(member, session, sessionNode, effectiveNodeMap)) continue;
    const dispatchPerm = canMemberDispatchHost(member, session.hostId, session, effectiveNodeMap);
    if (!dispatchPerm || !dispatchPerm.allowed) continue;
    return {
      member, deviceId: record.deviceId, deviceKind: record.kind || 'stackchan', grant, desiredConfig: confirmedOwnerSettings(record),
      routingOwnerProfileId: confirmedOwnerProfileId(record),
      ...(record.diagnostics?.voiceprints?.backend ? { voiceprintBackend: record.diagnostics.voiceprints.backend } : {}),
      ...(record.desiredConfig?.ownerProfileId ? { ownerVoiceprintBound: true } : {}),
      ...(record.desiredConfig?.computeBinding?.adaptiveModelEscalation === 'off' ? { adaptiveModelEscalation: 'off' } : {}),
    };
  }
  return null;
}

async function resolveDeviceGatewaySessionCreate(store, request, body, { nodeMap = null, env = process.env } = {}) {
  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth) return { error: { status: 401, jsonBody: { error: 'Unauthorized' } } };
  const requestedHostId = sanitizeId(body?.hostId || '');
  const forbidden = !requestedHostId || !body || typeof body !== 'object' || Array.isArray(body)
    || Object.hasOwn(body, 'favoriteKey') || body.kind === 'room' || Boolean(body.isSuperMaster)
    || Boolean(body.sessionRole) || Boolean(body.dshSessionId) || Boolean(body.workspaceId)
    || Boolean(body.workspacePath) || Boolean(body.sourceSessionId) || Boolean(body.sourceRoomSessionId)
    || Object.hasOwn(body, 'chatPreferences');
  if (forbidden) {
    return { error: { status: 403, jsonBody: { error: 'Device gateway may only create a direct session on its authorized compute host.' } } };
  }
  const deviceAuth = await authorizeDeviceGatewaySessionCreate(store, hostAuth, requestedHostId, { nodeMap, env });
  if (!deviceAuth) {
    return { error: { status: 403, jsonBody: { error: 'Device gateway is not authorized to create a session on this host.' } } };
  }
  return {
    member: deviceAuth.member,
    deviceKind: deviceAuth.deviceKind || 'stackchan',
    phaseProfile: require('./deviceRelayProjection').isStackChanKind(deviceAuth.deviceKind) ? 'stackchan' : '',
    recordCreated: (sessionId) => recordDeviceCreatedSession(store, {
      hostId: hostAuth.hostId,
      deviceId: deviceAuth.deviceId,
      sessionId,
    }),
  };
}

async function resolveDeviceGatewayArchivedPhase(store, hostAuth, session, { nodeMap = null, env = process.env } = {}) {
  if (!hostAuth?.hostId || !session || (!session.archivedAt && !session.rolloverTargetId)) return null;
  let cursor = session;
  const visited = new Set([session.sessionId]);
  for (let hop = 0; hop < 5; hop += 1) {
    const nextId = sanitizeId(cursor?.nextSessionId || cursor?.rolloverTargetId || '');
    if (!nextId || visited.has(nextId)) return null;
    visited.add(nextId);
    const nextSession = typeof store.getSession === 'function' ? await store.getSession(nextId) : null;
    if (!nextSession) return null;
    const auth = await authorizeDeviceGatewaySessionAccess(store, hostAuth, nextSession, { nodeMap, env });
    if (auth) {
      return {
        status: 409,
        jsonBody: {
          error: '该单聊阶段已归档，请在新阶段继续对话。',
          code: 'DIRECT_PHASE_ARCHIVED',
          nextSessionId: nextSession.sessionId,
        },
      };
    }
    cursor = nextSession;
  }
  return null;
}

module.exports = {
  isDirectDeviceBindableSession,
  validateAndBuildDeviceGrant,
  clampDeviceGatewayExecutionMode,
  authorizeDeviceGatewaySessionCreate,
  authorizeDeviceGatewaySessionAccess,
  resolveDeviceGatewayArchivedPhase,
  resolveDeviceGatewaySessionCreate,
};
