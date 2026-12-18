/**
 * Idempotent payload byte-budget bounds and unknown-variant helpers for
 * WebAgentHub wire events (inspired by Paseo's timeline/protocol bounds).
 *
 * Budgets:
 * - Tool events (`turn.tool`): 64 KiB
 * - General session events: 256 KiB
 * - Strings <= 1 KiB (IDs, paths, short labels) are preserved intact.
 */

export const TOOL_PAYLOAD_MAX_BYTES = 64 * 1024;
export const MESSAGE_PAYLOAD_MAX_BYTES = 256 * 1024;
export const PRESERVED_SHORT_STRING_BYTES = 1024;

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
  if (droppedBytes >= 1024 * 1024) {
    return `${(droppedBytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (droppedBytes >= 1024) {
    return `${(droppedBytes / 1024).toFixed(1)} KB`;
  }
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
  // Avoid splitting a UTF-16 surrogate pair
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
  const markerBytes = utf8Bytes(approxMarker);
  const keepBytes = Math.max(0, capBytes - markerBytes);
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
    const out = [];
    for (let i = 0; i < value.length; i += 1) {
      const cloned = cloneJsonSafe(value[i], seen, depth + 1);
      out.push(cloned === undefined ? null : cloned);
    }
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
    for (let i = 0; i < node.length; i += 1) {
      node[i] = replaceOversizedDataUrls(node[i], preserveShortBytes);
    }
    return node;
  }
  for (const key of Object.keys(node)) {
    node[key] = replaceOversizedDataUrls(node[key], preserveShortBytes);
  }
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
  for (const val of Object.values(node)) {
    collectLongStringMaxBytes(val, preserveShortBytes, state);
  }
  return state;
}

function applyStringCap(node, capBytes, preserveShortBytes) {
  if (typeof node === 'string') {
    const bytes = utf8Bytes(node);
    if (bytes <= preserveShortBytes || bytes <= capBytes) return node;
    return truncateStringToBudget(node, capBytes);
  }
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item) => applyStringCap(item, capBytes, preserveShortBytes));
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = applyStringCap(v, capBytes, preserveShortBytes);
  }
  return out;
}

function trimLargestArray(node) {
  let largest = null;
  const walk = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      if (cur.length > 0 && (!largest || cur.length > largest.length)) {
        largest = cur;
      }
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

export function boundPayloadSize(value, {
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

export function boundSessionEventPayload(type, payload) {
  if (!payload || typeof payload !== 'object') return payload || {};
  const maxBytes = type === 'turn.tool' ? TOOL_PAYLOAD_MAX_BYTES : MESSAGE_PAYLOAD_MAX_BYTES;
  return boundPayloadSize(payload, { maxBytes });
}

export function safeFilterKnownVariants(items, knownSet, getKey = (item) => item && item.type) {
  if (!Array.isArray(items)) return [];
  const known = knownSet instanceof Set ? knownSet : new Set(knownSet || []);
  return items.filter((item) => {
    const key = getKey(item);
    return typeof key === 'string' && known.has(key);
  });
}
