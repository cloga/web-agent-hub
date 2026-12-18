'use strict';

const PROTOCOL_VERSION = '1.0';
const DEFAULT_PUBSUB_HUB = 'agenthub';
const EXECUTION_MODES = Object.freeze(['autopilot', 'hitl', 'readonly', 'no_tools']);
const DEFAULT_EXECUTION_MODE = 'autopilot';
const ROUTED_FOLLOWUP_ROLE = 'super_master_routed_followup';
const PROJECT_COORDINATOR_ROLE = 'project_coordinator';

function resolveDefaultExecutionMode(env = process.env) {
  const raw = String((env && env.HUB_DEFAULT_EXECUTION_MODE) || '').trim().toLowerCase();
  return EXECUTION_MODES.includes(raw) ? raw : DEFAULT_EXECUTION_MODE;
}

const EVENT_TYPES = Object.freeze({
  MESSAGE_CREATED: 'session.message',
  SESSION_QUEUE_UPDATED: 'session.queue.updated',
  TURN_START: 'turn.start',
  TURN_QUEUE_PRESSURE: 'turn.queue_pressure',
  TURN_DELTA: 'turn.delta',
  TURN_TOOL: 'turn.tool',
  TURN_APPROVAL_REQUEST: 'turn.approval_request',
  TURN_APPROVAL_DECISION: 'turn.approval_decision',
  TURN_QUESTION_REQUEST: 'turn.question_request',
  TURN_QUESTION_ANSWER: 'turn.question_answer',
  TURN_DONE: 'turn.done',
  TURN_ERROR: 'turn.error',
  TURN_CANCEL: 'turn.cancel',
  ROOM_HANDOFF: 'room.handoff',
  ROOM_BATCH: 'room.batch',
  ROOM_WORK_ORDER: 'room.work_order',
  WORK_ORDER_MERGE_PR: 'work_order.merge_pr',
  WORK_ORDER_MERGE_PR_RESULT: 'work_order.merge_pr_result',
  SUPER_MASTER_ASK: 'super_master.ask',
  SUPER_MASTER_BOUND_ASK: 'super_master.ask_bound',
  SUPER_MASTER_BOUNDED_ASK: 'super_master.ask_bounded',
  SUPER_MASTER_HANDOVER_BRIEF: 'super_master.handover_brief',
  SUPER_MASTER_RUN: 'super_master.run',
  GAME_TURN: 'game.turn',
  PEER_MESSAGE: 'peer.message',
  REPO_INIT: 'repo.init',
  REPO_INIT_RESULT: 'repo.init_result',
  MCP_STATUS: 'mcp.status',
  MCP_SERVERS: 'mcp.servers',
  MCP_LIST: 'mcp.list',
  MCP_OAUTH_START: 'mcp.oauth_start',
  MCP_OAUTH_CALLBACK: 'mcp.oauth_callback',
  MCP_RECONNECT: 'mcp.reconnect',
  MCP_TOGGLE: 'mcp.toggle',
  HOST_HEARTBEAT: 'host.heartbeat',
  HOST_PROTOCOL_PROBE: 'host.protocol_probe',
  HOST_SESSIONS: 'host.sessions',
  AZURE_AUTH_START: 'azure.auth_start',
  AZURE_AUTH_CANCEL: 'azure.auth_cancel',
  AZURE_AUTH_ACTION: 'azure.auth_action',
  GITHUB_AUTH_START: 'github.auth_start',
  GITHUB_AUTH_CANCEL: 'github.auth_cancel',
  GITHUB_AUTH_ACTION: 'github.auth_action',
  GITHUB_AUTH_PROBE: 'github.auth_probe',
  GITHUB_AUTH_STATUS: 'github.auth_status',
  COPILOT_AUTH_START: 'copilot.auth_start',
  COPILOT_AUTH_CANCEL: 'copilot.auth_cancel',
});

const ROLES = Object.freeze({
  OWNER: 'owner',
  FAMILY: 'family',
  KID: 'kid',
});

const APPROVAL_POLICIES = Object.freeze({
  WORKSPACE_AUTO_RELAY_DANGER: 'workspace_auto_relay_danger',
  RELAY_ALL: 'relay_all',
  SAFE_AUTO_RELAY_REST: 'safe_auto_relay_rest',
  DENY_UNSAFE: 'deny_unsafe',
});

function sanitizeId(raw, fallback = '') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const cleaned = s.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || fallback;
}

function hostGroup(hostId) {
  return `host:${sanitizeId(hostId)}`;
}

function sessionGroup(sessionId) {
  return `session:${sanitizeId(sessionId)}`;
}

function memberGroup(memberId) {
  return `member:${sanitizeId(memberId)}`;
}

function defaultApprovalPolicyForRole(role) {
  if (role === ROLES.KID) return APPROVAL_POLICIES.DENY_UNSAFE;
  return APPROVAL_POLICIES.WORKSPACE_AUTO_RELAY_DANGER;
}

const TOOL_PAYLOAD_MAX_BYTES = 64 * 1024;
const MESSAGE_PAYLOAD_MAX_BYTES = 256 * 1024;
const PRESERVED_SHORT_STRING_BYTES = 1024;
const KNOWN_EVENT_TYPE_SET = new Set(Object.values(EVENT_TYPES));
const DATA_URL_RE = /^data:[^,\s]{1,128},/i;

function utf8Bytes(str) {
  return Buffer.byteLength(String(str), 'utf8');
}

function serializedBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value) || '', 'utf8');
  } catch {
    return Infinity;
  }
}

function formatTruncatedSize(droppedBytes) {
  if (droppedBytes >= 1024 * 1024) return `${(droppedBytes / (1024 * 1024)).toFixed(1)} MB`;
  if (droppedBytes >= 1024) return `${(droppedBytes / 1024).toFixed(1)} KB`;
  return `${Math.max(1, droppedBytes)} B`;
}

function sliceUtf8ToBytes(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(str) <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(str.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return str.slice(0, lo);
}

function truncateStringToBudget(str, capBytes) {
  const totalBytes = utf8Bytes(str);
  if (totalBytes <= capBytes) return str;
  if (DATA_URL_RE.test(str)) {
    return `…[truncated data URL: ${formatTruncatedSize(totalBytes)}]`;
  }
  const approxMarker = `…[truncated ${formatTruncatedSize(Math.max(1, totalBytes - capBytes))}]`;
  const keepBytes = Math.max(0, capBytes - utf8Bytes(approxMarker));
  const prefix = sliceUtf8ToBytes(str, keepBytes);
  const droppedBytes = Math.max(1, totalBytes - utf8Bytes(prefix));
  return `${prefix}…[truncated ${formatTruncatedSize(droppedBytes)}]`;
}

function cloneJsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t !== 'object') return undefined;
  if (depth > 24 || seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => {
      const cloned = cloneJsonSafe(item, seen, depth + 1);
      return cloned === undefined ? null : cloned;
    });
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const cloned = cloneJsonSafe(v, seen, depth + 1);
    if (cloned !== undefined) out[k] = cloned;
  }
  seen.delete(value);
  return out;
}

function replaceOversizedDataUrls(node, preserveShortBytes) {
  if (typeof node === 'string') {
    const bytes = utf8Bytes(node);
    if (bytes > preserveShortBytes && DATA_URL_RE.test(node)) {
      return `…[truncated data URL: ${formatTruncatedSize(bytes)}]`;
    }
    return node;
  }
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) node[i] = replaceOversizedDataUrls(node[i], preserveShortBytes);
    return node;
  }
  for (const key of Object.keys(node)) node[key] = replaceOversizedDataUrls(node[key], preserveShortBytes);
  return node;
}

function collectLongStringMaxBytes(node, preserveShortBytes, state = { max: 0 }) {
  if (typeof node === 'string') {
    const bytes = utf8Bytes(node);
    if (bytes > preserveShortBytes && bytes > state.max) state.max = bytes;
    return state;
  }
  if (!node || typeof node !== 'object') return state;
  if (Array.isArray(node)) {
    for (const item of node) collectLongStringMaxBytes(item, preserveShortBytes, state);
    return state;
  }
  for (const val of Object.values(node)) collectLongStringMaxBytes(val, preserveShortBytes, state);
  return state;
}

function applyStringCap(node, capBytes, preserveShortBytes) {
  if (typeof node === 'string') {
    const bytes = utf8Bytes(node);
    if (bytes <= preserveShortBytes || bytes <= capBytes) return node;
    return truncateStringToBudget(node, capBytes);
  }
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => applyStringCap(item, capBytes, preserveShortBytes));
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = applyStringCap(v, capBytes, preserveShortBytes);
  return out;
}

function trimLargestArray(node) {
  let largest = null;
  const walk = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      if (cur.length > 0 && (!largest || cur.length > largest.length)) largest = cur;
      for (const item of cur) walk(item);
      return;
    }
    for (const val of Object.values(cur)) walk(val);
  };
  walk(node);
  if (!largest || largest.length === 0) return false;
  const dropCount = Math.max(1, Math.ceil(largest.length * 0.25));
  largest.splice(largest.length - dropCount, dropCount);
  return true;
}

function boundPayloadSize(value, {
  maxBytes = MESSAGE_PAYLOAD_MAX_BYTES,
  preserveShortBytes = PRESERVED_SHORT_STRING_BYTES,
} = {}) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  const safeMax = Math.max(2048, Number(maxBytes) || MESSAGE_PAYLOAD_MAX_BYTES);
  const safeShort = Math.max(64, Math.min(safeMax >> 2, Number(preserveShortBytes) || PRESERVED_SHORT_STRING_BYTES));
  if (serializedBytes(value) <= safeMax) return value;

  let working = cloneJsonSafe(value);
  working = replaceOversizedDataUrls(working, safeShort);
  if (serializedBytes(working) <= safeMax) return working;

  const { max: maxStrBytes } = collectLongStringMaxBytes(working, safeShort);
  if (maxStrBytes > safeShort) {
    let lo = safeShort;
    let hi = maxStrBytes;
    let best = applyStringCap(working, lo, safeShort);
    if (serializedBytes(best) <= safeMax) {
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const candidate = applyStringCap(working, mid, safeShort);
        if (serializedBytes(candidate) <= safeMax) {
          lo = mid;
          best = candidate;
        } else {
          hi = mid - 1;
        }
      }
    }
    working = best;
  }

  let guard = 0;
  while (serializedBytes(working) > safeMax && guard < 32) {
    if (!trimLargestArray(working)) break;
    guard += 1;
  }
  return working;
}

function boundEventPayload(type, payload) {
  if (!payload || typeof payload !== 'object') return payload || {};
  const maxBytes = type === EVENT_TYPES.TURN_TOOL ? TOOL_PAYLOAD_MAX_BYTES : MESSAGE_PAYLOAD_MAX_BYTES;
  return boundPayloadSize(payload, { maxBytes });
}

function isKnownEventType(type) {
  return typeof type === 'string' && KNOWN_EVENT_TYPE_SET.has(type);
}

function safeFilterKnownVariants(items, knownSet, getKey = (item) => item && item.type) {
  if (!Array.isArray(items)) return [];
  const known = knownSet instanceof Set ? knownSet : new Set(knownSet || []);
  return items.filter((item) => {
    const key = getKey(item);
    return typeof key === 'string' && known.has(key);
  });
}

function buildEnvelope(type, payload, meta = {}) {
  return {
    v: PROTOCOL_VERSION,
    type,
    ts: new Date().toISOString(),
    ...meta,
    payload: boundEventPayload(type, payload || {}),
  };
}

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_PUBSUB_HUB,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  ROUTED_FOLLOWUP_ROLE,
  PROJECT_COORDINATOR_ROLE,
  resolveDefaultExecutionMode,
  EVENT_TYPES,
  ROLES,
  APPROVAL_POLICIES,
  TOOL_PAYLOAD_MAX_BYTES,
  MESSAGE_PAYLOAD_MAX_BYTES,
  PRESERVED_SHORT_STRING_BYTES,
  sanitizeId,
  hostGroup,
  sessionGroup,
  memberGroup,
  defaultApprovalPolicyForRole,
  boundPayloadSize,
  boundEventPayload,
  isKnownEventType,
  safeFilterKnownVariants,
  buildEnvelope,
};
