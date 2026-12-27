'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessAgentNode } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sanitizeDeviceId, sanitizeCommandPayload, recordDeviceHeartbeat, getDevice, getDeviceAuthorizedGrant, listDevices, enqueueDeviceCommand, deleteDevice } = require('../lib/deviceRegistry');
const { validateAndBuildDeviceGrant } = require('../lib/deviceGatewayAuth');

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

async function handlePostDeviceHeartbeat(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store, process.env);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  const result = await recordDeviceHeartbeat(store, { hostId: hostAuth.hostId, body });
  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      device: result.device,
      commands: result.commands,
      ...(result.restoreConfig ? { restoreConfig: result.restoreConfig } : {}),
    },
  };
}

async function handleGetDevices(request) {
  const member = authenticateMemberRequest(request, process.env);
  if (!member) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  const store = getStore();
  const [allDevices, agentNodes] = await Promise.all([
    listDevices(store),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes().catch(() => []) : [],
  ]);
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).map((n) => [n.agentId, n]));
  const devices = allDevices.filter((d) => canMemberAccessAgentNode(member, d.hostId, nodeMap.get(d.hostId) || null));
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, devices },
  };
}

async function handlePostDeviceCommand(request) {
  const member = authenticateMemberRequest(request, process.env);
  if (!member) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  const store = getStore();
  const deviceId = request.params?.deviceId || '';
  if (!sanitizeDeviceId(deviceId)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };
  }
  const device = await getDevice(store, deviceId);
  if (!device) {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { error: 'Device not found.' } };
  }
  const agentNode = typeof store.getAgentNode === 'function'
    ? await store.getAgentNode(device.hostId).catch(() => null)
    : null;
  if (!canMemberAccessAgentNode(member, device.hostId, agentNode)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
  }
  if (body.action === 'trigger_update' && member.role !== ROLES.OWNER) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only an owner may trigger device updates.' } };
  }

  let authorizedGrant;
  if (body.action === 'bind_session' || body.action === 'bind_compute') {
    const checkedPayload = sanitizeCommandPayload(body.action, body.payload);
    if (!checkedPayload.ok) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: checkedPayload.error } };
    }
    const existingGrant = body.action === 'bind_session' ? await getDeviceAuthorizedGrant(store, deviceId) : null;
    const grantResult = await validateAndBuildDeviceGrant(store, member, body.action, checkedPayload.payload, {
      existingToolPolicy: existingGrant?.toolPolicy || '',
    });
    if (!grantResult.ok) {
      return { status: grantResult.status, headers: NO_STORE_HEADERS, jsonBody: { error: grantResult.error } };
    }
    authorizedGrant = grantResult.grant;
  }

  const requestedBy = member.memberId || member.displayName || member.role || '';
  const result = await enqueueDeviceCommand(store, {
    deviceId,
    action: body.action,
    payload: body.payload,
    requestedBy,
    ...(authorizedGrant !== undefined ? { authorizedGrant } : {}),
  });
  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  return {
    status: 202,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, command: result.command, deviceOnline: result.deviceOnline },
  };
}

async function handleDeleteDevice(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Owner role required.' } };

  const deviceId = request.params?.deviceId || '';
  if (!sanitizeDeviceId(deviceId)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };
  }
  const store = getStore();
  const result = await deleteDevice(store, deviceId);
  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, deleted: true, deviceId: result.deviceId },
  };
}

app.http('postDeviceHeartbeat', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'devices/heartbeat',
  handler: handlePostDeviceHeartbeat,
});

app.http('getDevices', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices',
  handler: handleGetDevices,
});

app.http('postDeviceCommand', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}/command',
  handler: handlePostDeviceCommand,
});

app.http('deleteDevice', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}',
  handler: handleDeleteDevice,
});

module.exports = {
  handlePostDeviceHeartbeat,
  handleGetDevices,
  handlePostDeviceCommand,
  handleDeleteDevice,
};
