'use strict';

const { authenticateMemberRequest, canMemberAccessAgentNode } = require('./auth');

const HOST_ONLINE_THRESHOLD_MS = 90000;
const DEFAULT_MAX_BODY_BYTES = 30000;
const VALID_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function response(status, jsonBody, headers = {}) {
  return {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
    jsonBody,
  };
}

function validId(id) {
  return typeof id === 'string' && VALID_ID_RE.test(id) && !['.', '..'].includes(id);
}

function online(hb) {
  return Boolean(hb && Date.now() - Date.parse(hb.lastSeenAt) <= HOST_ONLINE_THRESHOLD_MS);
}

function owner(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { error: response(401, { error: 'Unauthorized' }) };
  if (member.role !== 'owner') return { error: response(403, { error: 'Forbidden' }) };
  return { member };
}

async function bodyOf(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  try {
    const body = await request.json();
    return isObject(body) && Buffer.byteLength(JSON.stringify(body)) <= maxBytes ? body : null;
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

module.exports = {
  HOST_ONLINE_THRESHOLD_MS,
  DEFAULT_MAX_BODY_BYTES,
  response,
  validId,
  online,
  owner,
  bodyOf,
  hostForOwner,
};
