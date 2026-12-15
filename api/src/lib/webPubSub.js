'use strict';

const crypto = require('node:crypto');
const { DEFAULT_PUBSUB_HUB } = require('./protocol');
const { roomSweepSignal } = require('./roomSweepDeadline');

function parseConnectionString(connectionString) {
  const raw = String(connectionString || '').trim();
  if (!raw) return null;
  const parts = {};
  for (const segment of raw.split(';')) {
    const idx = segment.indexOf('=');
    if (idx <= 0) continue;
    const key = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    parts[key] = val;
  }
  if (!parts.Endpoint || !parts.AccessKey) {
    throw new Error('Invalid WEB_PUBSUB_CONNECTION_STRING: Endpoint and AccessKey are required.');
  }
  const endpoint = parts.Endpoint.replace(/\/+$/, '');
  const port = parts.Port ? `:${parts.Port}` : '';
  const url = new URL(`${endpoint}${port}`);
  return {
    httpOrigin: url.origin,
    wsOrigin: url.origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:'),
    accessKey: parts.AccessKey,
  };
}

function signHs256Jwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function createClientAccessUrl({
  connectionString = process.env.WEB_PUBSUB_CONNECTION_STRING,
  hub = process.env.WEB_PUBSUB_HUB || DEFAULT_PUBSUB_HUB,
  userId,
  roles = [],
  expirationSec = 3600,
}) {
  const parsed = parseConnectionString(connectionString);
  if (!parsed) return null;

  const now = Math.floor(Date.now() / 1000);
  const path = `/client/hubs/${encodeURIComponent(hub)}`;
  const aud = `${parsed.httpOrigin}${path}`;
  const payload = {
    aud,
    iat: now,
    exp: now + expirationSec,
  };
  if (userId) payload.sub = String(userId);
  if (roles.length > 0) payload.role = roles;

  const token = signHs256Jwt(payload, parsed.accessKey);
  return {
    url: `${parsed.wsOrigin}${path}?access_token=${encodeURIComponent(token)}`,
    baseUrl: `${parsed.wsOrigin}${path}`,
    token,
    hub,
    expiresAt: new Date((now + expirationSec) * 1000).toISOString(),
  };
}

async function sendMessage({
  connectionString = process.env.WEB_PUBSUB_CONNECTION_STRING,
  hub = process.env.WEB_PUBSUB_HUB || DEFAULT_PUBSUB_HUB,
  recipient,
  message,
  signal,
  authorizeTransport,
  fetchImpl = globalThis.fetch,
}) {
  const parsed = parseConnectionString(connectionString);
  if (!parsed || !fetchImpl) return { sent: false, reason: 'pubsub_not_configured' };

  const aud = `${parsed.httpOrigin}/api/hubs/${encodeURIComponent(hub)}/${recipient}/:send`;
  const url = `${aud}?api-version=2024-01-01`;
  const now = Math.floor(Date.now() / 1000);
  const jwt = signHs256Jwt({ aud, iat: now, exp: now + 300 }, parsed.accessKey);
  const abortSignal = roomSweepSignal(signal);
  abortSignal?.throwIfAborted();

  if (authorizeTransport && !await authorizeTransport()) return { sent: false, reason: 'already_delivered' };
  const res = await fetchImpl(url, {
    method: 'POST',
    ...(abortSignal ? { signal: abortSignal } : {}),
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(message),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { sent: false, status: res.status, error: text.slice(0, 300) };
  }
  return { sent: true, status: res.status };
}

async function sendToGroup({ group, message, ...options }) {
  if (message && ['room.work_order', 'turn.start'].includes(message.type)) {
    if (message.type === 'room.work_order' && message.payload?.workOrder) {
      const { workOrderInboxState } = require('./workOrderInbox');
      message = { ...message, payload: { ...message.payload, workOrder: {
        ...message.payload.workOrder, ...workOrderInboxState(message.payload.workOrder),
      } } };
    }
    const { prepareHostEnvelope } = require('./authRouting');
    const targetHostId = typeof group === 'string' && group.startsWith('host:') ? group.slice(5) : message.hostId;
    message = await prepareHostEnvelope(require('./store').getStore(), targetHostId, message);
  }
  return sendMessage({ ...options, recipient: `groups/${encodeURIComponent(group)}`, message });
}

function sendToUser({ userId, ...options }) {
  return sendMessage({ ...options, recipient: `users/${encodeURIComponent(userId)}` });
}

module.exports = {
  parseConnectionString,
  signHs256Jwt,
  createClientAccessUrl,
  sendToGroup,
  sendToUser,
};
