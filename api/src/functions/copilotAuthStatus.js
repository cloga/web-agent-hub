'use strict';

const { app } = require('@azure/functions');
const { randomUUID } = require('node:crypto');
const { authenticateMemberRequest, authenticateHostRequestAsync, canMemberAccessAgentNode, findMemberById } = require('../lib/auth');
const { buildEnvelope, hostGroup } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sendToGroup } = require('../lib/webPubSub');
const { createAzureOperation, getAzureOperation, updateAzureOperation } = require('../lib/azureOperations');

const results = new Set(['not_authenticated', 'reported_authenticated', 'alternate_auth', 'indeterminate', 'unsupported']);
const scope = {
  partitionKey: 'copilot_auth_probes', memoryKey: 'copilotAuthProbes', commitTimestamp: true,
  terminal: new Set([...results, 'cancelled', 'dispatch_failed', 'revoked']),
};
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const error = (status, code) => reply(status, { error: code });
const expired = (record) => Date.parse(record.expiresAt) <= Date.now();
const open = (record) => !expired(record) && record.state.status === 'pending';
const online = ({ heartbeat }) => Date.now() - Date.parse(heartbeat.lastSeenAt) <= 90000;
const capable = ({ node, heartbeat }) => (node?.adapterType || heartbeat.adapterType) === 'copilot-cli'
  && heartbeat.adapterType === 'copilot-cli' && heartbeat.copilotAuthProbe === true
  && Number.isFinite(Date.parse(heartbeat.startedAt));
const sameWorker = (host, record) => host.heartbeat.startedAt === record.startedAt
  && (host.node?.updatedAt ?? null) === record.nodeRevision;
const committedInTime = (record) => Date.parse(record.committedAt) < Date.parse(record.expiresAt);
const project = (record) => ({
  operationId: record.operationId, expiresAt: record.expiresAt,
  status: expired(record) || (record.claimed && (open(record) || results.has(record.state.status)) && !committedInTime(record))
    ? 'expired' : record.state.status,
});
const change = (store, record, mutate) => updateAzureOperation(store, record.operationId, mutate, scope);
const revoke = (store, record) => change(store, record, (current) =>
  !expired(current) && (open(current) || results.has(current.state.status))
    ? { ...current, state: { status: 'revoked' } } : null);
const owner = (request) => {
  const member = authenticateMemberRequest(request);
  if (!member) return error(401, 'Unauthorized');
  return member.role === 'owner' ? member : error(403, 'Forbidden');
};

async function target(store, member, hostId) {
  if (!member || member.role !== 'owner' || !/^[a-zA-Z0-9._-]{1,64}$/.test(hostId || '')) return null;
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const heartbeat = hosts.find((record) => record.hostId === hostId);
  if (!heartbeat || node?.enabled === false || node?.disabled === true
    || !canMemberAccessAgentNode(member, hostId, node)) return null;
  return { node, heartbeat };
}

async function parseBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

async function startProbe(request) {
  const member = owner(request);
  if (!member.memberId) return member;
  const body = await parseBody(request);
  if (!body || Object.keys(body).length !== 0) return error(400, 'invalid_request');
  const store = getStore(), hostId = request.params?.hostId;
  const host = await target(store, member, hostId);
  if (!host) return error(404, 'host_unavailable');
  if (!online(host)) return error(409, 'host_offline');
  if (!capable(host)) return error(409, 'unsupported');
  const record = {
    hostId, memberId: member.memberId, profileId: 'worker',
    startedAt: host.heartbeat.startedAt,
    nodeRevision: host.node?.updatedAt ?? null,
    operationId: randomUUID(), expiresAt: new Date(Date.now() + 45000).toISOString(),
    claimed: false, state: { status: 'pending' },
  };
  if (!await createAzureOperation(store, record, scope)) return error(409, 'probe_busy');
  const { operationId } = record;
  let sent;
  try {
    sent = await sendToGroup({ group: hostGroup(hostId),
      message: buildEnvelope('copilot.auth_probe', { operationId, startedAt: record.startedAt }, { hostId }),
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    // Transport failure is projected without exposing the underlying response.
  }
  if (sent?.sent !== true) {
    const failed = await change(store, record, (current) => open(current) && !current.claimed
      ? { ...current, state: { status: 'dispatch_failed' } } : null);
    if (failed) return error(503, 'dispatch_failed');
  }
  return reply(202, project(record));
}

async function ownerProbe(request, cancel) {
  const member = authenticateMemberRequest(request);
  if (!member) return error(401, 'Unauthorized');
  const store = getStore();
  const record = await getAzureOperation(store, request.params?.operationId, scope);
  const owned = record && record.memberId === member.memberId;
  if (member.role !== 'owner') {
    if (owned) await revoke(store, record);
    return error(403, 'Forbidden');
  }
  if (!owned) return error(404, 'probe_not_found');
  const host = await target(store, member, record.hostId);
  const currentMember = authenticateMemberRequest(request);
  if (currentMember?.memberId !== record.memberId || currentMember?.role !== 'owner') {
    await revoke(store, record);
    return error(currentMember ? 403 : 401, currentMember ? 'Forbidden' : 'Unauthorized');
  }
  if (!host || !online(host) || !sameWorker(host, record) || !capable(host)) {
    await revoke(store, record);
    return error(404, 'probe_not_found');
  }
  if (!cancel) return reply(200, project(record));
  const updated = await change(store, record, (current) => open(current)
    ? { ...current, state: { status: 'cancelled' } } : null);
  return updated ? reply(200, project(updated)) : error(409, 'probe_unavailable');
}

async function hostProbe(request, complete) {
  const store = getStore(), auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return error(401, 'Unauthorized');
  const body = await parseBody(request);
  if (!body || typeof body.startedAt !== 'string' || Object.keys(body).length !== (complete ? 3 : 2)
    || (complete && !results.has(body.status))) return error(400, 'invalid_request');
  const record = await getAzureOperation(store, body.operationId, scope);
  if (!record || record.hostId !== auth.hostId || body.startedAt !== record.startedAt) {
    return error(404, 'probe_not_found');
  }
  const checkTarget = async () => {
    const host = await target(store, findMemberById(record.memberId), auth.hostId);
    if (host && online(host) && capable(host) && sameWorker(host, record)
      && findMemberById(record.memberId)?.role === 'owner') return true;
    await revoke(store, record);
    return false;
  };
  if (!await checkTarget()) {
    return error(404, 'probe_not_found');
  }
  if (complete && (!record.claimConfirmed || !committedInTime(record))) return error(409, 'probe_unavailable');
  const updated = await change(store, record, (current) => {
    if (!open(current) || (complete ? !current.claimConfirmed : current.claimed)) return null;
    return complete ? { ...current, state: { status: body.status } } : { ...current, claimed: true };
  });
  if (!updated) return error(409, 'probe_unavailable');
  const committed = await getAzureOperation(store, record.operationId, scope);
  if (!committed || !await checkTarget() || !committed.claimed || !committedInTime(committed)
    || expired(committed) || (complete ? committed.state.status !== body.status : !open(committed))) {
    return error(409, 'probe_unavailable');
  }
  if (complete) return reply(200, project(committed));

  // Serialize the execution grant with cancellation after checking eligibility.
  const confirmed = await change(store, record, (current) => open(current) && current.claimed && !current.claimConfirmed
    ? { ...current, claimConfirmed: true } : null);
  if (!confirmed) return error(409, 'probe_unavailable');
  const grant = await getAzureOperation(store, record.operationId, scope);
  if (!grant?.claimConfirmed || !open(grant) || !committedInTime(grant)) return error(409, 'probe_unavailable');
  return reply(200, project(grant));
}

const getProbe = (request) => ownerProbe(request, false);
const cancelProbe = (request) => ownerProbe(request, true);
const claimProbe = (request) => hostProbe(request, false);
const finishProbe = (request) => hostProbe(request, true);
for (const [name, methods, route, handler] of [
  ['copilotAuthProbeStart', ['POST'], 'copilot-auth/hosts/{hostId}/probe', startProbe],
  ['copilotAuthProbeGet', ['GET'], 'copilot-auth/probes/{operationId}', getProbe],
  ['copilotAuthProbeCancel', ['DELETE'], 'copilot-auth/probes/{operationId}', cancelProbe],
  ['copilotAuthProbeClaim', ['POST'], 'hosts/copilot-auth/claim', claimProbe],
  ['copilotAuthProbeFinish', ['POST'], 'hosts/copilot-auth/result', finishProbe],
]) app.http(name, { methods, authLevel: 'anonymous', route, handler });

module.exports = { startProbe, getProbe, cancelProbe, claimProbe, finishProbe };
