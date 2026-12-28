'use strict';

const DEFAULT_DELTA_LISTS = Object.freeze({
  hosts: 'hostId',
  machines: 'machineGroupId',
  nodes: 'agentId',
  sessions: 'sessionId',
  devices: 'deviceId',
  workOrders: 'workOrderId',
});

const CLUSTER_TOPOLOGY_DELTA_LISTS = Object.freeze({
  machines: 'machineId',
  runtimes: 'hostId',
});

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function hasDefinedOwn(obj, key) {
  return hasOwn(obj, key) && obj[key] !== undefined;
}

function definedOwnKeys(obj) {
  const keys = Object.keys(obj);
  const out = [];
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (!UNSAFE_KEYS.has(k) && obj[k] !== undefined) out.push(k);
  }
  return out;
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneValue(value[i]);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (UNSAFE_KEYS.has(k)) continue;
      const v = value[k];
      if (v === undefined) continue;
      out[k] = cloneValue(v);
    }
    return out;
  }
  return value;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const aKeys = definedOwnKeys(a);
  const bKeys = definedOwnKeys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i];
    if (!hasDefinedOwn(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function resolveListIdKey(listKeys, key) {
  if (!isPlainObject(listKeys) || UNSAFE_KEYS.has(key) || !hasOwn(listKeys, key)) return null;
  const idKey = listKeys[key];
  if (typeof idKey !== 'string' || idKey.length === 0 || UNSAFE_KEYS.has(idKey)) return null;
  return idKey;
}

function indexListById(list, idKey) {
  if (!Array.isArray(list)) return null;
  const byId = new Map();
  const order = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isPlainObject(item)) return null;
    if (!hasOwn(item, idKey)) return null;
    const id = item[idKey];
    if (typeof id !== 'string' || id.length === 0) return null;
    if (byId.has(id)) return null;
    byId.set(id, item);
    order.push(id);
  }
  return { byId, order };
}

function arraysEqualStrings(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffList(prevList, nextList, idKey) {
  const prevIdx = indexListById(prevList, idKey);
  const nextIdx = indexListById(nextList, idKey);
  if (!prevIdx || !nextIdx) return { fallback: true };

  const remove = [];
  for (let i = 0; i < prevIdx.order.length; i += 1) {
    const id = prevIdx.order[i];
    if (!nextIdx.byId.has(id)) remove.push(id);
  }

  const upsert = [];
  for (let i = 0; i < nextList.length; i += 1) {
    const item = nextList[i];
    const id = item[idKey];
    const prevItem = prevIdx.byId.get(id);
    if (prevItem === undefined || !deepEqual(prevItem, item)) {
      upsert.push(cloneValue(item));
    }
  }

  const orderChanged = !arraysEqualStrings(prevIdx.order, nextIdx.order);
  if (upsert.length === 0 && remove.length === 0 && !orderChanged) {
    return { fallback: false, delta: null };
  }

  const patch = {};
  if (upsert.length > 0) patch.upsert = upsert;
  if (remove.length > 0) patch.remove = remove;
  if (orderChanged) patch.order = nextIdx.order;
  return { fallback: false, delta: patch };
}

function diffSnapshot(prev, next, listKeys = DEFAULT_DELTA_LISTS) {
  if (!isPlainObject(prev) || !isPlainObject(next)) {
    throw new TypeError('diffSnapshot expects plain object snapshots.');
  }

  const set = {};
  const unset = [];
  const lists = {};
  let hasSet = false;
  let hasLists = false;

  const prevKeys = definedOwnKeys(prev);
  for (let i = 0; i < prevKeys.length; i += 1) {
    const key = prevKeys[i];
    if (!hasDefinedOwn(next, key)) unset.push(key);
  }

  const nextKeys = definedOwnKeys(next);
  for (let i = 0; i < nextKeys.length; i += 1) {
    const key = nextKeys[i];
    const nextVal = next[key];
    const hasPrev = hasDefinedOwn(prev, key);
    const prevVal = hasPrev ? prev[key] : undefined;
    const idKey = resolveListIdKey(listKeys, key);

    if (idKey && hasPrev && Array.isArray(prevVal) && Array.isArray(nextVal)) {
      const listDiff = diffList(prevVal, nextVal, idKey);
      if (!listDiff.fallback) {
        if (listDiff.delta !== null) {
          lists[key] = listDiff.delta;
          hasLists = true;
        }
        continue;
      }
    }

    if (!hasPrev || !deepEqual(prevVal, nextVal)) {
      set[key] = cloneValue(nextVal);
      hasSet = true;
    }
  }

  if (!hasSet && unset.length === 0 && !hasLists) return null;

  const delta = {};
  if (hasSet) delta.set = set;
  if (unset.length > 0) delta.unset = unset;
  if (hasLists) delta.lists = lists;
  return delta;
}

function applyListPatch(existingList, patch, idKey) {
  if (!Array.isArray(existingList) || !isPlainObject(patch)) return null;
  const indexed = indexListById(existingList, idKey);
  if (!indexed) return null;

  const { byId, order: prevOrder } = indexed;

  const seenRemove = new Set();
  if (patch.remove !== undefined) {
    if (!Array.isArray(patch.remove)) return null;
    for (let i = 0; i < patch.remove.length; i += 1) {
      const id = patch.remove[i];
      if (typeof id !== 'string' || id.length === 0) return null;
      if (seenRemove.has(id) || !byId.has(id)) return null;
      seenRemove.add(id);
      byId.delete(id);
    }
  }

  const insertedOrder = [];
  if (patch.upsert !== undefined) {
    if (!Array.isArray(patch.upsert)) return null;
    const seenUpsert = new Set();
    for (let i = 0; i < patch.upsert.length; i += 1) {
      const item = patch.upsert[i];
      if (!isPlainObject(item) || !hasOwn(item, idKey)) return null;
      const id = item[idKey];
      if (typeof id !== 'string' || id.length === 0) return null;
      if (seenUpsert.has(id) || seenRemove.has(id)) return null;
      seenUpsert.add(id);
      if (!byId.has(id)) insertedOrder.push(id);
      byId.set(id, cloneValue(item));
    }
  }

  if (patch.order !== undefined) {
    if (!Array.isArray(patch.order)) return null;
    if (patch.order.length !== byId.size) return null;
    const seenOrder = new Set();
    const out = new Array(patch.order.length);
    for (let i = 0; i < patch.order.length; i += 1) {
      const id = patch.order[i];
      if (typeof id !== 'string' || id.length === 0) return null;
      if (seenOrder.has(id) || !byId.has(id)) return null;
      seenOrder.add(id);
      out[i] = byId.get(id);
    }
    return out;
  }

  const out = [];
  for (let i = 0; i < prevOrder.length; i += 1) {
    const id = prevOrder[i];
    if (byId.has(id)) out.push(byId.get(id));
  }
  for (let i = 0; i < insertedOrder.length; i += 1) {
    out.push(byId.get(insertedOrder[i]));
  }
  return out;
}

function applySnapshotDelta(prev, delta, listKeys = DEFAULT_DELTA_LISTS) {
  if (!isPlainObject(prev) || !isPlainObject(delta)) return null;

  const touched = new Set();

  if (delta.unset !== undefined) {
    if (!Array.isArray(delta.unset)) return null;
    for (let i = 0; i < delta.unset.length; i += 1) {
      const key = delta.unset[i];
      if (typeof key !== 'string' || key.length === 0 || UNSAFE_KEYS.has(key)) return null;
      touched.add(key);
    }
  }

  let setKeys = [];
  if (delta.set !== undefined) {
    if (!isPlainObject(delta.set)) return null;
    setKeys = Object.keys(delta.set);
    for (let i = 0; i < setKeys.length; i += 1) {
      const key = setKeys[i];
      if (UNSAFE_KEYS.has(key) || touched.has(key)) return null;
      touched.add(key);
    }
  }

  let listPatchKeys = [];
  if (delta.lists !== undefined) {
    if (!isPlainObject(delta.lists)) return null;
    listPatchKeys = Object.keys(delta.lists);
    for (let i = 0; i < listPatchKeys.length; i += 1) {
      const key = listPatchKeys[i];
      if (UNSAFE_KEYS.has(key) || touched.has(key)) return null;
      touched.add(key);
    }
  }

  const next = cloneValue(prev);

  if (delta.unset !== undefined) {
    for (let i = 0; i < delta.unset.length; i += 1) {
      delete next[delta.unset[i]];
    }
  }

  for (let i = 0; i < setKeys.length; i += 1) {
    const key = setKeys[i];
    const value = delta.set[key];
    if (value === undefined) delete next[key];
    else next[key] = cloneValue(value);
  }

  for (let i = 0; i < listPatchKeys.length; i += 1) {
    const listKey = listPatchKeys[i];
    const idKey = resolveListIdKey(listKeys, listKey);
    if (!idKey) return null;
    if (!hasOwn(next, listKey)) return null;
    const updatedList = applyListPatch(next[listKey], delta.lists[listKey], idKey);
    if (updatedList === null) return null;
    next[listKey] = updatedList;
  }

  return next;
}

function createSnapshotSender(sendFn, { listKeys = DEFAULT_DELTA_LISTS } = {}) {
  if (typeof sendFn !== 'function') {
    throw new TypeError('createSnapshotSender requires a sendFn function.');
  }

  let sent = null;
  let seq = 0;

  function send(next) {
    if (!isPlainObject(next)) {
      throw new TypeError('Snapshot must be a plain object.');
    }

    if (sent === null) {
      const nextSeq = seq + 1;
      const cloned = cloneValue(next);
      const frame = { type: 'snapshot', seq: nextSeq, snapshot: cloneValue(cloned) };
      let ok;
      try {
        ok = sendFn(frame);
      } catch (err) {
        sent = null;
        throw err;
      }
      if (ok === false) {
        sent = null;
        return { sent: false, unchanged: false, dropped: true, type: 'snapshot', seq: nextSeq };
      }
      seq = nextSeq;
      sent = cloned;
      return { sent: true, unchanged: false, type: 'snapshot', seq };
    }

    const delta = diffSnapshot(sent, next, listKeys);
    if (delta === null) {
      return { sent: false, unchanged: true, seq };
    }

    const nextSeq = seq + 1;
    const frame = { type: 'snapshot_delta', seq: nextSeq, ...delta };
    let ok;
    try {
      ok = sendFn(frame);
    } catch (err) {
      sent = null;
      throw err;
    }
    if (ok === false) {
      sent = null;
      return { sent: false, unchanged: false, dropped: true, type: 'snapshot_delta', seq: nextSeq };
    }
    seq = nextSeq;
    sent = cloneValue(next);
    return { sent: true, unchanged: false, type: 'snapshot_delta', seq };
  }

  function reset() {
    sent = null;
  }

  return {
    send,
    reset,
    getSeq: () => seq,
    hasBaseline: () => sent !== null,
  };
}

function createDeltaWindowCache({
  maxEntries = 64,
  maxAgeMs = 10 * 60 * 1000,
  listKeys = DEFAULT_DELTA_LISTS,
  now = Date.now,
} = {}) {
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 64;
  const ttlMs = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 10 * 60 * 1000;
  const clock = typeof now === 'function' ? now : Date.now;
  const entries = new Map();

  function pruneExpired(currentNow) {
    for (const [key, entry] of entries) {
      if (currentNow - entry.updatedAt > ttlMs) entries.delete(key);
    }
  }

  function setEntry(scopeKey, entry, currentNow) {
    if (entries.has(scopeKey)) {
      entries.delete(scopeKey);
    } else if (entries.size >= limit) {
      pruneExpired(currentNow);
      while (entries.size >= limit) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    }
    entries.set(scopeKey, entry);
  }

  function produce(scopeKey, nextSnapshot, { sinceSeq } = {}) {
    if (typeof scopeKey !== 'string' || scopeKey.length === 0) {
      throw new TypeError('scopeKey must be a non-empty string.');
    }
    if (!isPlainObject(nextSnapshot)) {
      throw new TypeError('nextSnapshot must be a plain object.');
    }

    const currentNow = clock();
    let cached = entries.get(scopeKey);
    if (cached && currentNow - cached.updatedAt > ttlMs) {
      entries.delete(scopeKey);
      cached = undefined;
    }

    const validSinceSeq = Number.isSafeInteger(sinceSeq) && sinceSeq > 0 ? sinceSeq : null;

    if (cached && validSinceSeq !== null && validSinceSeq === cached.seq) {
      const delta = diffSnapshot(cached.snapshot, nextSnapshot, listKeys);
      if (delta === null) {
        cached.updatedAt = currentNow;
        setEntry(scopeKey, cached, currentNow);
        return { type: 'snapshot_unchanged', seq: cached.seq, unchanged: true };
      }
      const nextSeq = cached.seq + 1;
      const cloned = cloneValue(nextSnapshot);
      setEntry(scopeKey, { seq: nextSeq, snapshot: cloned, updatedAt: currentNow }, currentNow);
      return { type: 'snapshot_delta', seq: nextSeq, baseSeq: validSinceSeq, ...delta };
    }

    const nextSeq = cached ? cached.seq + 1 : 1;
    const cloned = cloneValue(nextSnapshot);
    setEntry(scopeKey, { seq: nextSeq, snapshot: cloned, updatedAt: currentNow }, currentNow);
    return { type: 'snapshot', seq: nextSeq, snapshot: cloneValue(cloned) };
  }

  return {
    produce,
    invalidate: (scopeKey) => entries.delete(scopeKey),
    clear: () => entries.clear(),
    size: () => entries.size,
  };
}

module.exports = {
  DEFAULT_DELTA_LISTS,
  CLUSTER_TOPOLOGY_DELTA_LISTS,
  diffSnapshot,
  applySnapshotDelta,
  createSnapshotSender,
  createDeltaWindowCache,
};
