'use strict';

const { authenticateMemberRequest, canMemberAccessAgentNode } = require('./auth');
const { sanitizeId } = require('./protocol');
const { getStore } = require('./store');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { sanitizeDeviceId, getDevice } = require('./deviceRegistry');

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

async function handlePingHost(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  const hostId = sanitizeId(request.params?.hostId);
  if (!hostId) return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid hostId.' } };

  const store = getStore();
  let node;
  let hb;
  try {
    [node, hb] = await Promise.all([
      typeof store.getAgentNode === 'function' ? store.getAgentNode(hostId) : null,
      typeof store.getHost === 'function' ? store.getHost(hostId) : null,
    ]);
  } catch {
    return {
      status: 502,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'UPSTREAM_UNAVAILABLE', error: 'Host registry unavailable.' },
    };
  }

  if (!canMemberAccessAgentNode(member, hostId, node || null)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
  }

  const lastSeenMs = hb?.lastSeenAt ? Date.parse(hb.lastSeenAt) : 0;
  const online = Number.isFinite(lastSeenMs) && lastSeenMs > 0 && Date.now() - lastSeenMs <= HOST_ONLINE_TTL_MS;
  if (online) {
    return { status: 204, headers: NO_STORE_HEADERS };
  }
  return {
    status: 404,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: false,
      code: 'HOST_OFFLINE',
      online: false,
      hostId,
      lastSeenAt: hb?.lastSeenAt || null,
    },
  };
}

async function handlePingDevice(request, { resolveCaller } = {}) {
  const store = getStore();
  let caller;
  try {
    if (typeof resolveCaller === 'function') {
      caller = await resolveCaller(request, store);
    } else {
      const member = authenticateMemberRequest(request);
      caller = member ? { member, viaHost: false } : null;
    }
  } catch {
    return {
      status: 502,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'UPSTREAM_UNAVAILABLE', error: 'Device registry unavailable.' },
    };
  }
  if (!caller) return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  const deviceId = sanitizeDeviceId(request.params?.deviceId || '');
  if (!deviceId) return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };

  let device;
  let agentNode = null;
  let aclHostId = deviceId;
  try {
    device = await getDevice(store, deviceId);
    aclHostId = device?.hostId || deviceId;
    if (typeof store.getAgentNode === 'function') {
      agentNode = await store.getAgentNode(aclHostId);
    }
  } catch {
    return {
      status: 502,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'UPSTREAM_UNAVAILABLE', error: 'Device registry unavailable.' },
    };
  }

  if (!canMemberAccessAgentNode(caller.member, aclHostId, agentNode || null)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
  }
  if (device && device.online === true) {
    return { status: 204, headers: NO_STORE_HEADERS };
  }
  return {
    status: 404,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: false,
      code: 'DEVICE_OFFLINE',
      online: false,
      deviceId,
      lastSeenAt: device?.lastSeenAt || null,
    },
  };
}

module.exports = {
  handlePingHost,
  handlePingDevice,
};
