'use strict';

const { app } = require('@azure/functions');
const crypto = require('node:crypto');
const { authenticateMemberRequest, authenticateHostRequestAsync, canMemberAccessAgentNode, canMemberAccessSession, findMemberById } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { EVENT_TYPES, buildEnvelope, hostGroup } = require('../lib/protocol');
const { sendToGroup, sendToUser } = require('../lib/webPubSub');
const { authorizeStoredAzureEnvelope } = require('../lib/azureRouting');
const { isHostOnline, projectHostTelemetry } = require('../lib/hostCapacity');
const { isInteractiveHumanSession } = require('../lib/sessionQueue');
const { isObject, display, sanitizeAzureAuth, sanitizeAzureConfig,
  isValidProfileId, uuid, OPERATION_STATUSES, TERMINAL, safeOperationStatus } = require('../lib/azureAuth');

const response = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
function owner(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { error: response(401, { error: 'Unauthorized' }) };
  if (member.role !== 'owner') return { error: response(403, { error: 'Forbidden' }) };
  return { member };
}
async function hostForOwner(store, member, hostId) {
  if (typeof hostId !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(hostId)) return null;
  const node = await store.getAgentNode(hostId);
  const hb = (await store.listHosts()).find((host) => host.hostId === hostId);
  return (node || hb) && !(node && (node.enabled === false || node.disabled === true))
    && canMemberAccessAgentNode(member, hostId, node) ? { node, hb } : null;
}
async function handleGetAzureConfig(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore();
  const [config, nodes, heartbeats] = await Promise.all([
    store.getAzureConfig(caller.member.memberId), store.listAgentNodes(), store.listHosts(),
  ]);
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  const hbMap = new Map(heartbeats.map((hb) => [hb.hostId, hb]));
  const hosts = [];
  const now = Date.now();
  for (const hostId of new Set([...nodeMap.keys(), ...hbMap.keys()])) {
    const node = nodeMap.get(hostId);
    if (node && (node.enabled === false || node.disabled === true)) continue;
    if (!canMemberAccessAgentNode(caller.member, hostId, node)) continue;
    const hb = hbMap.get(hostId);
    const { machineGroupId } = projectHostTelemetry(hb, now);
    hosts.push({
      hostId, displayName: display((node && node.displayName) || (hb && hb.displayName) || hostId, 80),
      online: isHostOnline(hb, now),
      ...(machineGroupId ? { machineGroupId } : {}),
      azureAuth: sanitizeAzureAuth(hb && hb.azureAuth),
    });
  }
  return response(200, { bindings: (config && config.bindings) || {}, hosts });
}
async function handleListAzureSessions(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore(), hostId = request.params?.hostId;
  const host = await hostForOwner(store, caller.member, hostId);
  if (!host) return response(404, { error: 'host_unavailable' });
  const watched = host.hb?.adapterType === 'copilot-cli'
    ? new Set((host.hb.workspaceTree || []).flatMap((ws) => (ws.sessions || []).map((session) => session.sessionId)))
    : new Set();
  const sessions = (await store.listSessionsForMember(caller.member.memberId, true))
    .filter((session) => session.memberId === caller.member.memberId && session.hostId === hostId
      && session.kind !== 'room' && !session.archivedAt && !session.rolloverTargetId
      && isInteractiveHumanSession(session) && canMemberAccessSession(caller.member, session, host.node)
      && (!session.dshSessionId || !watched.has(session.dshSessionId)))
    .map(({ sessionId, title, azureProfileId, azureSubscriptionId }) => ({
      sessionId, title,
      azureProfileId: isValidProfileId(azureProfileId) ? azureProfileId : null,
      azureSubscriptionId: uuid(azureSubscriptionId) || null,
    }));
  return response(200, { sessions });
}
async function handlePutAzureBindings(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  let config;
  try {
    const body = await request.json();
    if (!isObject(body) || Buffer.byteLength(JSON.stringify(body)) > 30000) throw new Error();
    config = sanitizeAzureConfig(body);
  } catch { return response(400, { error: 'invalid_azure_config' }); }
  const saved = await getStore().saveAzureConfig(caller.member.memberId, config);
  return response(200, { bindings: saved.bindings });
}
async function handleAzureTaskContext(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) return response(401, { error: 'Unauthorized' });
  let query;
  try { query = new URL(request.url, 'https://localhost').searchParams; }
  catch { return response(400, { error: 'invalid_request' }); }
  const sessionId = query.get('sessionId');
  const turnId = query.get('turnId');
  if (![sessionId, turnId].every((id) => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id))) {
    return response(400, { error: 'invalid_request' });
  }
  const pending = await store.getPendingTurn(hostAuth.hostId, turnId);
  if (!pending || pending.hostId !== hostAuth.hostId || pending.sessionId !== sessionId
    || !pending.envelope || pending.envelope.sessionId !== sessionId || pending.envelope.turnId !== turnId
    || pending.envelope.type !== EVENT_TYPES.TURN_START
    || (pending.envelope.hostId && pending.envelope.hostId !== hostAuth.hostId)) {
    return response(404, { error: 'turn_not_found' });
  }
  const session = await store.getSession(sessionId);
  const member = session && findMemberById(session.memberId);
  const actorId = pending.envelope.payload && pending.envelope.payload.member && pending.envelope.payload.member.memberId;
  if (!member || member.role !== 'owner' || (actorId && actorId !== member.memberId)) {
    return response(403, { error: 'Forbidden' });
  }
  if (!await hostForOwner(store, member, hostAuth.hostId)) return response(404, { error: 'host_unavailable' });
  const envelope = await authorizeStoredAzureEnvelope(store, pending.envelope);
  return response(200, { azureContext: envelope.payload.azureContext || null, envelope });
}

async function bodyOf(request) {
  try {
    const body = await request.json();
    return isObject(body) && Buffer.byteLength(JSON.stringify(body)) <= 30000 ? body : null;
  } catch { return null; }
}
const expired = (record) => Date.parse(record.expiresAt) <= Date.now();
const finished = (record) => expired(record) || TERMINAL.has(record.state.status);
const changesProfile = (record) => record.profileId !== 'default' && ['login', 'set-subscription', 'logout'].includes(record.action);

async function siblingRefreshTargets(store, member, sourceHostId) {
  const [hosts, nodes] = await Promise.all([store.listHosts(), store.listAgentNodes()]);
  const now = Date.now();
  const source = hosts.find((host) => host.hostId === sourceHostId);
  const group = projectHostTelemetry(source, now).machineGroupId;
  if (!group || !isHostOnline(source, now)) return [];
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  return hosts.filter((host) => {
    const node = nodeMap.get(host.hostId);
    return host.hostId !== sourceHostId && isHostOnline(host, now) && host.machineGroupId === group
      && node?.enabled !== false && node?.disabled !== true && canMemberAccessAgentNode(member, host.hostId, node);
  }).map((host) => host.hostId);
}
async function dispatch(record, type, payload) {
  const result = await sendToGroup({
    group: hostGroup(record.hostId),
    message: buildEnvelope(type, payload, { hostId: record.hostId }),
  });
  return result.sent === true;
}
async function startOperation(request, login) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore(), hostId = request.params?.hostId;
  const host = await hostForOwner(store, caller.member, hostId);
  if (!host) return response(404, { error: 'host_unavailable' });
  if (!host.hb || !(Date.now() - Date.parse(host.hb.lastSeenAt) <= 90000)) return response(409, { error: 'host_offline' });
  const body = await bodyOf(request);
  if (!body || !isValidProfileId(body.profileId)) return response(400, { error: 'invalid_profile' });
  const action = login ? 'login' : body.action;
  if (!['login', 'refresh', 'set-subscription', 'logout'].includes(action)) return response(400, { error: 'invalid_action' });
  if (!login && action === 'login') return response(400, { error: 'invalid_action' });
  if (body.profileId === 'default' && action !== 'refresh') return response(400, { error: 'default_profile_forbidden' });
  if (body.tenantId !== undefined && !uuid(body.tenantId)) return response(400, { error: 'invalid_tenant' });
  if (action === 'set-subscription' && !uuid(body.subscriptionId)) return response(400, { error: 'invalid_subscription' });
  const operationId = crypto.randomUUID(), expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
  const payload = {
    operationId, profileId: body.profileId, expiresAt,
    ...(login && body.tenantId ? { tenantId: uuid(body.tenantId) } : {}),
    ...(!login ? { action } : {}),
    ...(action === 'set-subscription' ? { subscriptionId: uuid(body.subscriptionId) } : {}),
  };
  const type = login ? EVENT_TYPES.AZURE_AUTH_START : EVENT_TYPES.AZURE_AUTH_ACTION;
  const record = {
    operationId, hostId, memberId: caller.member.memberId, profileId: body.profileId, action, expiresAt,
    command: { type, payload }, claimed: false, cancelRequested: false, cancelClaimed: false,
  };
  record.state = safeOperationStatus({ status: 'pending' }, record);
  if (!await store.createAzureOperation(record)) return response(409, { error: 'profile_busy' });
  let sent = false;
  try { sent = await dispatch(record, type, payload); } catch { /* Persist an explicit failure below. */ }
  if (!sent) {
    await store.updateAzureOperation(operationId, (current) => ({
      ...current, state: current.claimed ? current.state : safeOperationStatus({ status: 'failed', error: 'operation_failed' }, current),
    }));
    return response(503, { error: 'dispatch_failed', operationId, expiresAt });
  }
  return response(202, { operationId, expiresAt });
}
const handleAzureLogin = (request) => startOperation(request, true);
const handleAzureAction = (request) => startOperation(request, false);
async function ownerOperation(request) {
  const caller = owner(request);
  if (caller.error) return caller;
  const store = getStore();
  const record = await store.getAzureOperation(request.params?.operationId);
  if (!record || record.memberId !== caller.member.memberId
    || !await hostForOwner(store, caller.member, record.hostId)) return { error: response(404, { error: 'operation_not_found' }) };
  return { store, record };
}
async function handleGetAzureOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const { record } = result;
  if (TERMINAL.has(record.state.status)) return response(200, record.state);
  if (expired(record)) return response(200, safeOperationStatus({ status: 'timed_out', error: 'timeout' }, record));
  if (record.cancelRequested) {
    return response(200, { ...safeOperationStatus({ status: 'pending' }, record), phase: 'cancelling' });
  }
  if (record.state.status === 'pending') {
    return response(200, { ...record.state, phase: record.claimed ? 'host_claimed' : 'awaiting_host' });
  }
  return response(200, record.state);
}
async function handleCancelAzureOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const { store, record } = result;
  const next = await store.updateAzureOperation(record.operationId, (current) => {
    if (finished(current)) return null;
    current.cancelRequested = true;
    if (!current.claimed) current.state = safeOperationStatus({ status: 'cancelled' }, current);
    return current;
  });
  if (!next) return response(409, { error: 'operation_terminal' });
  if (next.claimed) {
    let sent = false;
    try { sent = await dispatch(next, EVENT_TYPES.AZURE_AUTH_CANCEL, next.command.payload); } catch { /* Caller can retry cancellation. */ }
    if (!sent) return response(503, { error: 'cancel_dispatch_failed' });
  }
  return response(202, { operationId: next.operationId, cancelRequested: true });
}
async function hostOperation(request, operationId, profileId) {
  const store = getStore(), auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return { error: response(401, { error: 'Unauthorized' }) };
  const record = await store.getAzureOperation(operationId);
  const member = record && findMemberById(record.memberId);
  if (!record || record.hostId !== auth.hostId || record.profileId !== profileId
    || !member || member.role !== 'owner' || !await hostForOwner(store, member, auth.hostId)) {
    return { error: response(404, { error: 'operation_not_found' }) };
  }
  return { store, record, auth };
}
async function authorizeSiblingRefresh(request, type, operationId, profileId) {
  const store = getStore(), auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return response(401, { error: 'Unauthorized' });
  const record = uuid(operationId) ? await store.getAzureOperation(operationId) : null;
  const member = record && findMemberById(record.memberId);
  if (!record || record.profileId !== profileId || !changesProfile(record)
    || record.state.status !== 'succeeded' || !(Date.parse(record.refreshUntil) > Date.now())
    || member?.role !== 'owner' || !await hostForOwner(store, member, record.hostId)
    || !(await siblingRefreshTargets(store, member, record.hostId)).includes(auth.hostId)) {
    return response(404, { error: 'command_unavailable' });
  }
  return response(200, { command: { type, payload: { operationId, profileId } } });
}
async function handleValidateAzureCommand(request) {
  let query;
  try { query = new URL(request.url).searchParams; } catch { return response(400, { error: 'invalid_request' }); }
  const type = query.get('type');
  if (type === EVENT_TYPES.AZURE_AUTH_REFRESH) return authorizeSiblingRefresh(request, type, query.get('operationId'), query.get('profileId'));
  const result = await hostOperation(request, query.get('operationId'), query.get('profileId'));
  if (result.error) return result.error;
  const { store, record } = result;
  const cancelling = type === EVENT_TYPES.AZURE_AUTH_CANCEL;
  const next = await store.updateAzureOperation(record.operationId, (current) => {
    if (finished(current)) return null;
    if (cancelling) {
      if (!current.cancelRequested || !current.claimed || current.cancelClaimed) return null;
      current.cancelClaimed = true;
    } else {
      if (current.command.type !== type || current.claimed || current.cancelRequested) return null;
      current.claimed = true;
    }
    return current;
  });
  return next ? response(200, { command: { type, payload: next.command.payload } })
    : response(409, { error: 'command_unavailable' });
}
async function handleAzureAuthStatus(request) {
  const body = await bodyOf(request);
  const result = await hostOperation(request, body?.operationId, body?.profileId);
  if (result.error) return result.error;
  if (!OPERATION_STATUSES.has(body.status)) return response(400, { error: 'invalid_status' });
  if (body.hostId !== undefined && body.hostId !== result.auth.hostId) return response(404, { error: 'operation_not_found' });
  const { store, record } = result;
  const next = await store.updateAzureOperation(record.operationId, (current) => {
    if (finished(current) || !current.claimed) return null;
    if (current.state.status === 'code_ready' && body.status === 'pending') return current;
    current.state = safeOperationStatus(body, current);
    if (current.state.status === 'succeeded' && changesProfile(current)) {
      current.refreshUntil = new Date(Date.now() + 30000).toISOString();
    }
    return current;
  });
  if (next?.refreshUntil) {
    try {
      const { operationId, profileId } = next;
      const targets = await siblingRefreshTargets(store, findMemberById(record.memberId), record.hostId);
      const signal = AbortSignal.timeout(2500);
      const deliveries = await Promise.allSettled(targets.map((hostId) => sendToUser({
        userId: hostGroup(hostId),
        message: buildEnvelope(EVENT_TYPES.AZURE_AUTH_REFRESH, { operationId, profileId }, { hostId }),
        signal,
      })));
      if (deliveries.some((item) => item.status !== 'fulfilled' || item.value.sent !== true)) throw new Error('Refresh delivery failed.');
    } catch {
      console.warn('[azure.auth] Sibling refresh could not be dispatched to all hosts; hosts will reconcile on heartbeat.');
      return response(200, { ok: true, warning: 'sibling_refresh_dispatch_failed' });
    }
  }
  return response(next || TERMINAL.has(record.state.status) ? 200 : 409, { ok: Boolean(next || TERMINAL.has(record.state.status)) });
}

for (const [name, methods, route, handler] of [
  ['azureConfig', ['GET'], 'azure/config', handleGetAzureConfig],
  ['azureBindings', ['PUT'], 'azure/bindings', handlePutAzureBindings],
  ['azureSessions', ['GET'], 'azure/hosts/{hostId}/sessions', handleListAzureSessions],
  ['azureTaskContext', ['GET'], 'hosts/azure/task-context', handleAzureTaskContext],
  ['azureLogin', ['POST'], 'azure/hosts/{hostId}/login/start', handleAzureLogin],
  ['azureAction', ['POST'], 'azure/hosts/{hostId}/action', handleAzureAction],
  ['azureOperation', ['GET'], 'azure/operations/{operationId}', handleGetAzureOperation],
  ['azureCancel', ['POST'], 'azure/operations/{operationId}/cancel', handleCancelAzureOperation],
  ['azureCommand', ['GET'], 'hosts/azure/command', handleValidateAzureCommand],
  ['azureStatus', ['POST'], 'hosts/azure/auth-status', handleAzureAuthStatus],
]) app.http(name, { methods, authLevel: 'anonymous', route, handler });

module.exports = { handleGetAzureConfig, handlePutAzureBindings, handleListAzureSessions, handleAzureTaskContext,
  handleAzureLogin, handleAzureAction, handleGetAzureOperation, handleCancelAzureOperation,
  handleValidateAzureCommand, handleAzureAuthStatus };
