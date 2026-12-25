'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, authenticateHostRequestAsync, canMemberAccessAgentNode } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { EVENT_TYPES, buildEnvelope, hostGroup } = require('../lib/protocol');
const { sendToUser } = require('../lib/webPubSub');
const { HOST_ONLINE_TTL_MS } = require('../lib/hostCapacity');
const {
  isValidOperationId,
  projectOperation,
  createPruneOperation,
  getPruneOperation,
  completePruneOperation,
  collectHostPruneExemptions,
} = require('../lib/hostSessionPrune');

const VALID_HOST_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const jsonResponse = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

function isHostOnline(hb) {
  return Boolean(hb && hb.lastSeenAt && Date.now() - Date.parse(hb.lastSeenAt) <= HOST_ONLINE_TTL_MS);
}

async function resolveOwnerHost(store, member, hostId) {
  if (typeof hostId !== 'string' || !VALID_HOST_ID_RE.test(hostId) || hostId === '.' || hostId === '..') {
    return null;
  }
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const hb = hosts.find((h) => h.hostId === hostId) || null;
  if (!node && !hb) return null;
  if (node && (node.enabled === false || node.disabled === true)) return null;
  if (!canMemberAccessAgentNode(member, hostId, node)) return null;
  return { node, hb };
}

async function handleStartHostPruneSessions(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return jsonResponse(401, { error: 'Unauthorized' });
  if (member.role !== 'owner') return jsonResponse(403, { error: 'Forbidden' });

  const hostId = String(request.params?.hostId || '').trim();
  const store = getStore();
  const resolved = await resolveOwnerHost(store, member, hostId);
  if (!resolved) return jsonResponse(404, { error: 'Host not found.' });
  if (!isHostOnline(resolved.hb)) return jsonResponse(409, { error: 'Host is offline.', code: 'HOST_OFFLINE' });
  if (!resolved.hb?.capabilities?.sessionPrune) {
    return jsonResponse(409, { error: 'Host adapter does not support local session pruning.', code: 'UNSUPPORTED_ADAPTER' });
  }

  let body = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
  } catch {
    body = {};
  }
  const dryRun = body.dryRun !== false;

  const exemptions = await collectHostPruneExemptions(store, hostId, resolved.hb);
  if (!exemptions.ok) {
    return jsonResponse(503, {
      error: 'Unable to load Favorites/session exemptions; refusing to prune safely.',
      code: exemptions.error.toUpperCase(),
    });
  }

  const op = await createPruneOperation(store, {
    hostId,
    requestedBy: member.memberId,
    dryRun,
    emptyMaxAgeDays: body.emptyMaxAgeDays,
    maxAgeDays: body.maxAgeDays,
    maxDelete: body.maxDelete,
  });
  if (!op) {
    return jsonResponse(409, { error: 'A session prune operation is already running on this host.', code: 'HOST_BUSY' });
  }

  const message = buildEnvelope(EVENT_TYPES.HOST_PRUNE_SESSIONS, {
    operationId: op.operationId,
    hostId,
    dryRun: op.dryRun,
    emptyMaxAgeDays: op.emptyMaxAgeDays,
    maxAgeDays: op.maxAgeDays,
    maxDelete: op.maxDelete,
    activeSessionIds: exemptions.activeSessionIds,
    exemptSessionIds: exemptions.exemptSessionIds,
    expiresAt: op.expiresAt,
  }, { hostId });

  const delivery = await sendToUser({ userId: hostGroup(hostId), message }).catch(() => ({ sent: false }));
  if (!delivery || delivery.sent !== true) {
    await completePruneOperation(store, op.operationId, hostId, { status: 'failed', error: 'operation_failed', message: 'Failed to dispatch prune command to host.' });
    return jsonResponse(502, { error: 'Failed to dispatch prune command to host.', code: 'DISPATCH_FAILED' });
  }

  return jsonResponse(202, { operation: projectOperation(op) });
}

async function handleGetHostPruneSessions(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return jsonResponse(401, { error: 'Unauthorized' });
  if (member.role !== 'owner') return jsonResponse(403, { error: 'Forbidden' });

  const hostId = String(request.params?.hostId || '').trim();
  const operationId = String(request.params?.operationId || '').trim();
  if (!isValidOperationId(operationId)) return jsonResponse(400, { error: 'Invalid operationId.' });

  const store = getStore();
  const resolved = await resolveOwnerHost(store, member, hostId);
  if (!resolved) return jsonResponse(404, { error: 'Host not found.' });

  const op = await getPruneOperation(store, operationId);
  if (!op || op.hostId !== hostId) return jsonResponse(404, { error: 'Prune operation not found.' });
  return jsonResponse(200, { operation: projectOperation(op) });
}

async function handleHostPruneSessionsResult(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) return jsonResponse(401, { error: 'Unauthorized' });

  const hostId = String(request.params?.hostId || '').trim();
  const operationId = String(request.params?.operationId || '').trim();
  if (hostAuth.hostId !== hostId) return jsonResponse(403, { error: 'Host mismatch.' });
  if (!isValidOperationId(operationId)) return jsonResponse(400, { error: 'Invalid operationId.' });

  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse(400, { error: 'Invalid JSON payload.' });
  }

  const updated = await completePruneOperation(store, operationId, hostId, body);
  if (!updated) return jsonResponse(404, { error: 'Prune operation not found.' });
  return jsonResponse(200, { ok: true, operation: projectOperation(updated) });
}

app.http('hostPruneSessionsStart', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/prune-sessions',
  handler: handleStartHostPruneSessions,
});

app.http('hostPruneSessionsGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/prune-sessions/{operationId}',
  handler: handleGetHostPruneSessions,
});

app.http('hostPruneSessionsResult', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/prune-sessions/{operationId}/result',
  handler: handleHostPruneSessionsResult,
});

module.exports = {
  handleStartHostPruneSessions,
  handleGetHostPruneSessions,
  handleHostPruneSessionsResult,
};
