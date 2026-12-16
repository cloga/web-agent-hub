'use strict';

const { app } = require('@azure/functions');
const crypto = require('node:crypto');
const { authenticateMemberRequest, authenticateHostRequestAsync, canMemberAccessAgentNode } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { EVENT_TYPES, buildEnvelope, hostGroup } = require('../lib/protocol');
const { sendToUser } = require('../lib/webPubSub');
const {
  OPERATION_TTL_MS,
  OPERATION_STATUSES,
  TERMINAL,
  safeCopilotOperationState,
} = require('../lib/copilotAuthOperations');

const response = (status, jsonBody, headers = {}) => ({
  status,
  headers: { 'Cache-Control': 'no-store', ...headers },
  jsonBody,
});
const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id) && !['.', '..'].includes(id);
const expired = (record) => {
  const deadline = Date.parse(record?.expiresAt);
  return !Number.isFinite(deadline) || deadline <= Date.now();
};
const finished = (record) => expired(record) || TERMINAL.has(record?.state?.status);
const online = (hb) => Boolean(hb && Date.now() - Date.parse(hb.lastSeenAt) <= 90000);

function owner(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { error: response(401, { error: 'Unauthorized' }) };
  if (member.role !== 'owner') return { error: response(403, { error: 'Forbidden' }) };
  return { member };
}

async function bodyOf(request) {
  try {
    const body = await request.json();
    return isObject(body) && Buffer.byteLength(JSON.stringify(body)) <= 16000 ? body : null;
  } catch {
    return null;
  }
}

async function hostForOwner(store, member, hostId) {
  if (!validId(hostId)) return null;
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const hb = hosts.find((h) => h.hostId === hostId);
  return (node || hb) && !(node && (node.enabled === false || node.disabled === true))
    && canMemberAccessAgentNode(member, hostId, node)
    ? { node, hb }
    : null;
}

async function sessionMatchesHost(store, member, sessionId, hostId) {
  if (!validId(sessionId)) return false;
  const session = await store.getSession(sessionId);
  if (!session || session.memberId !== member.memberId) return false;
  if (session.kind === 'room') {
    const roomHosts = new Set([
      ...(Array.isArray(session.hostIds) ? session.hostIds : []),
      ...(Array.isArray(session.participants) ? session.participants.map((p) => p?.hostId).filter(Boolean) : []),
    ]);
    return roomHosts.has(hostId);
  }
  return session.hostId === hostId;
}

async function dispatchCopilotAuthStart(record, payload, signal) {
  const result = await sendToUser({
    userId: hostGroup(record.hostId),
    signal,
    message: buildEnvelope(EVENT_TYPES.COPILOT_AUTH_START, { ...payload, hostId: record.hostId }, {
      hostId: record.hostId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    }),
  });
  return result.sent === true;
}

async function dispatchCopilotAuthCancel(record, payload, signal) {
  const result = await sendToUser({
    userId: hostGroup(record.hostId),
    signal,
    message: buildEnvelope(EVENT_TYPES.COPILOT_AUTH_CANCEL, { ...payload, hostId: record.hostId }, {
      hostId: record.hostId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    }),
  });
  return result.sent === true;
}

async function expireOperation(store, record) {
  if (!expired(record) || TERMINAL.has(record.state.status)) return record;
  return await store.updateCopilotAuthOperation(record.operationId, (current) => {
    if (!expired(current) || TERMINAL.has(current.state.status)) return current;
    return {
      ...current,
      state: safeCopilotOperationState({ status: 'timed_out', error: 'timeout' }, current),
    };
  }) || record;
}

async function handleCopilotLogin(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore();
  const hostId = request.params?.hostId;
  const host = await hostForOwner(store, caller.member, hostId);
  if (!host) return response(404, { error: 'host_unavailable' });
  if (!online(host.hb)) return response(409, { error: 'host_offline' });
  const adapterType = String(host.hb?.adapterType || host.node?.adapterType || '').trim().toLowerCase();
  if (adapterType !== 'copilot-cli') {
    return response(409, { error: 'unsupported_adapter' });
  }
  if (host.hb?.controlPlane?.copilotAuthDeviceLogin !== true) {
    return response(409, { error: 'adapter_upgrade_required' });
  }
  const body = (await bodyOf(request)) || {};
  const sessionId = body.sessionId === undefined ? '' : String(body.sessionId || '').trim();
  if (sessionId && !await sessionMatchesHost(store, caller.member, sessionId, hostId)) {
    return response(404, { error: 'session_not_found' });
  }

  const operationId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + OPERATION_TTL_MS).toISOString();
  const record = {
    operationId,
    hostId,
    memberId: caller.member.memberId,
    expiresAt,
    createdAt: new Date().toISOString(),
    ...(sessionId ? { sessionId } : {}),
  };
  record.state = safeCopilotOperationState({ status: 'pending' }, record);
  if (!await store.createCopilotAuthOperation(record)) {
    let active = null;
    try { active = await store.getActiveCopilotAuthOperation(hostId); } catch {}
    if (active && active.memberId === caller.member.memberId && active.hostId === hostId) {
      const deadline = Date.parse(active.expiresAt);
      if (Number.isFinite(deadline) && deadline > Date.now()) {
        const retryAfterSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        return response(409, {
          error: 'host_busy',
          expiresAt: active.expiresAt,
          retryAfterSec,
          activeOperation: {
            operationId: active.operationId,
            status: active.state?.status || 'pending',
            expiresAt: active.expiresAt,
          },
        }, { 'Retry-After': String(retryAfterSec) });
      }
    }
    return response(409, { error: 'host_busy' });
  }

  let sent = false;
  try {
    sent = await dispatchCopilotAuthStart(record, {
      operationId,
      expiresAt,
      ...(sessionId ? { sessionId } : {}),
    });
  } catch {
    // Transport failure transitions the operation to failed below.
  }
  if (!sent) {
    await store.updateCopilotAuthOperation(operationId, (current) => (finished(current) ? null : {
      ...current,
      state: safeCopilotOperationState({ status: 'failed', error: 'operation_failed' }, current),
    }));
    return response(503, { error: 'dispatch_failed', operationId, expiresAt });
  }
  return response(202, { operationId, expiresAt });
}

async function ownerOperation(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore();
  const record = await store.getCopilotAuthOperation(request.params?.opId);
  if (!record || record.memberId !== caller.member.memberId
    || (request.params?.hostId !== undefined && request.params.hostId !== record.hostId)
    || !await hostForOwner(store, caller.member, record.hostId)) {
    return { error: response(404, { error: 'operation_not_found' }) };
  }
  return { store, record, member: caller.member };
}

async function handleGetCopilotOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const record = await expireOperation(result.store, result.record);
  if (record.state.status === 'code_ready' && Date.parse(record.state.expiresAt) <= Date.now()) {
    return response(200, safeCopilotOperationState({ status: 'timed_out', error: 'timeout' }, record));
  }
  return response(200, record.state);
}

async function handleCancelCopilotOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const { store } = result;
  const record = await expireOperation(store, result.record);
  const leaseId = crypto.randomUUID();
  const next = await store.updateCopilotAuthOperation(record.operationId, (current) => {
    const retry = current.state.status === 'cancelled' && current.cancelRequested;
    if (retry && (current.cancelDelivered || current.cancelLease?.expiresAt > Date.now())) return current;
    if (!retry && finished(current)) return null;
    return {
      ...current,
      cancelRequested: true,
      cancelDelivered: false,
      cancelLease: { id: leaseId, expiresAt: Date.now() + 30000 },
      state: retry ? current.state : safeCopilotOperationState({ status: 'cancelled' }, current),
    };
  });
  if (!next) return response(409, { error: 'operation_terminal' });
  if (next.cancelLease?.id !== leaseId) {
    return response(202, {
      operationId: next.operationId,
      cancelRequested: true,
      cancelDelivered: next.cancelDelivered === true,
    });
  }
  let sent = false;
  try {
    const remaining = next.cancelLease.expiresAt - Date.now();
    if (remaining <= 1000) throw new Error('Cancellation delivery lease is expiring.');
    sent = await dispatchCopilotAuthCancel(next, {
      operationId: next.operationId,
      expiresAt: next.expiresAt,
      ...(next.sessionId ? { sessionId: next.sessionId } : {}),
    }, AbortSignal.timeout(Math.min(8000, remaining - 1000)));
  } catch {
    // Cancellation remains terminal; callers may retry transport delivery.
  }
  await store.updateCopilotAuthOperation(next.operationId, (current) => {
    if (current.cancelLease?.id !== leaseId) return null;
    const { cancelLease, ...rest } = current;
    return { ...rest, cancelDelivered: sent };
  });
  if (!sent) return response(503, { error: 'cancel_dispatch_failed', operationId: next.operationId });
  return response(202, { operationId: next.operationId, cancelRequested: true, cancelDelivered: true });
}

async function handleUpdateCopilotOperation(request) {
  const store = getStore();
  const auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return response(401, { error: 'Unauthorized' });
  const hostId = request.params?.hostId;
  if (!validId(hostId) || hostId !== auth.hostId) {
    return response(404, { error: 'host_unavailable' });
  }
  const body = await bodyOf(request);
  if (!body || !OPERATION_STATUSES.includes(body.status) || body.status === 'pending') {
    return response(400, { error: 'invalid_operation_update' });
  }
  let rejection = null;
  const updated = await store.updateCopilotAuthOperation(request.params?.opId, (current) => {
    if (current.hostId !== auth.hostId) {
      rejection = response(404, { error: 'operation_not_found' });
      return null;
    }
    if (TERMINAL.has(current.state.status)) {
      if (current.state.status === body.status) return current;
      rejection = response(409, { error: 'operation_terminal' });
      return null;
    }
    if (expired(current)) {
      rejection = response(409, { error: 'operation_expired' });
      return null;
    }
    if (body.status === 'code_ready' && current.state.status === 'code_ready') {
      return current;
    }
    const nextState = safeCopilotOperationState(body, current);
    if (!nextState) {
      rejection = response(400, { error: 'invalid_operation_update' });
      return null;
    }
    return { ...current, state: nextState };
  });
  if (rejection) return rejection;
  if (!updated) return response(404, { error: 'operation_not_found' });
  return response(200, { ok: true, state: updated.state });
}

for (const [name, methods, route, handler] of [
  ['copilotLogin', ['POST'], 'copilot-auth/hosts/{hostId}/login', handleCopilotLogin],
  ['copilotOperation', ['GET'], 'copilot-auth/operations/{opId}', handleGetCopilotOperation],
  ['copilotCancel', ['POST'], 'copilot-auth/hosts/{hostId}/operations/{opId}/cancel', handleCancelCopilotOperation],
  ['copilotUpdate', ['POST'], 'copilot-auth/hosts/{hostId}/operations/{opId}/update', handleUpdateCopilotOperation],
]) {
  app.http(name, { methods, authLevel: 'anonymous', route, handler });
}

module.exports = {
  handleCopilotLogin,
  handleGetCopilotOperation,
  handleCancelCopilotOperation,
  handleUpdateCopilotOperation,
};
