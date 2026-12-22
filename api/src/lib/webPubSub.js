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

const WORK_ORDER_BROADCAST_OMIT_KEYS = Object.freeze([
  'prompt',
  'acceptanceCriteria',
  'verificationHistory',
  'triageHistory',
  'verificationPrecheck',
  'verificationReworkEvidence',
  'acceptedDelivery',
  'followupHook',
  'blockedAsWork',
  'verificationHostSnapshot',
  'reviewMetrics',
  'deliveryEvidence',
  'releaseEvidence',
]);

function clipBroadcastText(value, maxChars) {
  if (typeof value !== 'string' || value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

function compactWorkOrderForBroadcast(workOrder, inboxState = null) {
  if (!workOrder || typeof workOrder !== 'object') return workOrder;
  const compact = { ...workOrder };
  for (const key of WORK_ORDER_BROADCAST_OMIT_KEYS) delete compact[key];
  if (typeof compact.verificationEvidence === 'string') {
    compact.verificationEvidence = clipBroadcastText(compact.verificationEvidence, 400);
  }
  if (typeof compact.resultPreview === 'string') {
    compact.resultPreview = clipBroadcastText(compact.resultPreview, 300);
  }
  if (typeof compact.summary === 'string') {
    compact.summary = clipBroadcastText(compact.summary, 300);
  }
  if (typeof compact.error === 'string') {
    compact.error = clipBroadcastText(compact.error, 240);
  }
  if (typeof compact.triageReason === 'string') {
    compact.triageReason = clipBroadcastText(compact.triageReason, 240);
  }
  if (compact.configSnapshot && typeof compact.configSnapshot === 'object') {
    const snap = compact.configSnapshot;
    const nextSnap = {};
    if (snap.executionMode !== undefined) nextSnap.executionMode = snap.executionMode;
    if (snap.projectRepo !== undefined) nextSnap.projectRepo = snap.projectRepo;
    if (snap.baselineRef !== undefined) nextSnap.baselineRef = snap.baselineRef;
    if (snap.baselineCommit !== undefined) nextSnap.baselineCommit = snap.baselineCommit;
    if (snap.frozenAt !== undefined) nextSnap.frozenAt = snap.frozenAt;
    if (snap.taskType !== undefined) nextSnap.taskType = snap.taskType;
    compact.configSnapshot = nextSnap;
  }
  if (compact.nodes && typeof compact.nodes === 'object') {
    const nextNodes = {};
    for (const [hid, node] of Object.entries(compact.nodes)) {
      if (!node || typeof node !== 'object') continue;
      nextNodes[hid] = {
        ...(node.hostId !== undefined ? { hostId: node.hostId } : {}),
        ...(node.displayName !== undefined ? { displayName: clipBroadcastText(node.displayName, 120) } : {}),
        ...(node.adapterType !== undefined ? { adapterType: node.adapterType } : {}),
        ...(node.status !== undefined ? { status: node.status } : {}),
        ...(node.attempt !== undefined ? { attempt: node.attempt } : {}),
        ...(node.execSessionId !== undefined ? { execSessionId: node.execSessionId } : {}),
        ...(node.effectiveModel !== undefined ? { effectiveModel: node.effectiveModel } : {}),
        ...(node.startedAt !== undefined ? { startedAt: node.startedAt } : {}),
        ...(node.completedAt !== undefined ? { completedAt: node.completedAt } : {}),
        ...(node.finishedAt !== undefined ? { finishedAt: node.finishedAt } : {}),
        ...(node.error !== undefined ? { error: clipBroadcastText(node.error, 240) } : {}),
        ...(node.resultPreview !== undefined ? { resultPreview: clipBroadcastText(node.resultPreview, 300) } : {}),
        ...(node.latestAppendPreview !== undefined ? { latestAppendPreview: clipBroadcastText(node.latestAppendPreview, 240) } : {}),
      };
    }
    compact.nodes = nextNodes;
  }
  if (Array.isArray(compact.appends)) {
    compact.appends = compact.appends.filter(Boolean).map((append) => ({
      ...(append.appendId !== undefined ? { appendId: append.appendId } : {}),
      ...(append.status !== undefined ? { status: append.status } : {}),
      ...(append.turnId !== undefined ? { turnId: append.turnId } : {}),
      ...(append.createdAt !== undefined ? { createdAt: append.createdAt } : {}),
      ...(append.startedAt !== undefined ? { startedAt: append.startedAt } : {}),
      ...(append.completedAt !== undefined ? { completedAt: append.completedAt } : {}),
      ...(append.finishedAt !== undefined ? { finishedAt: append.finishedAt } : {}),
      ...(append.error !== undefined ? { error: clipBroadcastText(append.error, 160) } : {}),
      ...(append.content !== undefined ? { content: clipBroadcastText(append.content, 160) } : {}),
    }));
  }
  if (compact.escalationMeta && typeof compact.escalationMeta === 'object') {
    const meta = compact.escalationMeta;
    compact.escalationMeta = {
      ...(meta.blockerCategory !== undefined ? { blockerCategory: meta.blockerCategory } : {}),
      ...(meta.reworkFailed !== undefined ? { reworkFailed: meta.reworkFailed } : {}),
      ...(Array.isArray(meta.checkedControlPlanes) ? { checkedControlPlanes: meta.checkedControlPlanes.slice(0, 12) } : {}),
      ...(typeof meta.whyNotSelfHealable === 'string'
        ? { whyNotSelfHealable: clipBroadcastText(meta.whyNotSelfHealable, 240) } : {}),
    };
  }
  const merged = inboxState ? { ...compact, ...inboxState } : compact;
  if (typeof merged.triageReason === 'string') {
    merged.triageReason = clipBroadcastText(merged.triageReason, 240);
  }
  merged.broadcastCompact = true;
  return merged;
}

function compactSummaryForBroadcast(summary) {
  if (!summary || typeof summary !== 'object' || !Array.isArray(summary.acceptanceCriteria)) return summary;
  const { acceptanceCriteria, ...rest } = summary;
  return { ...rest, acceptanceCriteriaCount: acceptanceCriteria.length };
}

async function sendToGroup({ group, message, ...options }) {
  if (message && ['room.work_order', 'turn.start'].includes(message.type)) {
    const { prepareHostEnvelope } = require('./authRouting');
    const targetHostId = typeof group === 'string' && group.startsWith('host:') ? group.slice(5) : message.hostId;
    message = await prepareHostEnvelope(require('./store').getStore(), targetHostId, message);
    if (message.type === 'turn.start') {
      require('./turnTrace').emitTurnTrace('dispatched', {
        turnId: message.turnId, sessionId: message.sessionId, hostId: targetHostId,
        transport: 'pubsub', requestedModel: message.payload?.model,
      });
    }
    if (message.type === 'room.work_order' && message.payload?.workOrder) {
      const { workOrderInboxState } = require('./workOrderInbox');
      const inboxState = workOrderInboxState(message.payload.workOrder);
      const compactOrder = compactWorkOrderForBroadcast(message.payload.workOrder, inboxState);
      const compactSummary = compactSummaryForBroadcast(message.payload.summary);
      message = {
        ...message,
        payload: {
          ...message.payload,
          workOrder: compactOrder,
          ...(compactSummary !== undefined ? { summary: compactSummary } : {}),
        },
      };
    }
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
  compactWorkOrderForBroadcast,
  sendToGroup,
  sendToUser,
};
