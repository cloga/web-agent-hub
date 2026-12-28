((root) => {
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
  const ALLOWED_LIST_PATCH_KEYS = new Set(['upsert', 'remove', 'order']);
  const ALLOWED_DELTA_KEYS = new Set(['set', 'unset', 'lists', 'type', 'seq', 'baseSeq', 'epoch', 'ok']);
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (Object.prototype.toString.call(value) !== '[object Object]') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || Object.getPrototypeOf(proto) === null;
  }

  function containsUnsafeKeys(value, seen = new Set()) {
    if (value === null || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (containsUnsafeKeys(value[i], seen)) return true;
      }
      return false;
    }
    if (isPlainObject(value)) {
      const keys = Object.getOwnPropertyNames(value);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (UNSAFE_KEYS.has(k)) return true;
        if (containsUnsafeKeys(value[k], seen)) return true;
      }
    }
    return false;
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

  function isValidListKeysMap(map) {
    if (!isPlainObject(map)) return false;
    const keys = Object.getOwnPropertyNames(map);
    if (keys.length === 0) return false;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (UNSAFE_KEYS.has(k)) return false;
      const v = map[k];
      if (typeof v !== 'string' || v.length === 0 || UNSAFE_KEYS.has(v)) return false;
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
      if (!isPlainObject(item) || !hasOwn(item, idKey)) return null;
      const id = item[idKey];
      if (typeof id !== 'string' || id.length === 0) return null;
      if (byId.has(id)) return null;
      byId.set(id, item);
      order.push(id);
    }
    return { byId, order };
  }

  function applyListPatch(existingList, patch, idKey) {
    if (!Array.isArray(existingList) || !isPlainObject(patch)) return null;
    const patchKeys = Object.getOwnPropertyNames(patch);
    if (patchKeys.length === 0) return null;
    let hasDefinedOp = false;
    for (let i = 0; i < patchKeys.length; i += 1) {
      const key = patchKeys[i];
      if (!ALLOWED_LIST_PATCH_KEYS.has(key)) return null;
      if (patch[key] !== undefined) hasDefinedOp = true;
    }
    if (!hasDefinedOp) return null;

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
    let upsertCount = 0;
    if (patch.upsert !== undefined) {
      if (!Array.isArray(patch.upsert)) return null;
      const seenUpsert = new Set();
      for (let i = 0; i < patch.upsert.length; i += 1) {
        const item = patch.upsert[i];
        if (!isPlainObject(item) || !hasOwn(item, idKey)) return null;
        if (containsUnsafeKeys(item)) return null;
        const id = item[idKey];
        if (typeof id !== 'string' || id.length === 0) return null;
        if (seenUpsert.has(id) || seenRemove.has(id)) return null;
        seenUpsert.add(id);
        upsertCount += 1;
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

    if (seenRemove.size === 0 && upsertCount === 0) return null;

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

    const deltaKeys = Object.getOwnPropertyNames(delta);
    for (let i = 0; i < deltaKeys.length; i += 1) {
      if (!ALLOWED_DELTA_KEYS.has(deltaKeys[i])) return null;
    }
    if (delta.type !== undefined && delta.type !== 'snapshot_delta') return null;
    if (delta.ok !== undefined && delta.ok !== true) return null;
    if (delta.seq !== undefined && (!Number.isSafeInteger(delta.seq) || delta.seq <= 0)) return null;
    if (delta.baseSeq !== undefined && (!Number.isSafeInteger(delta.baseSeq) || delta.baseSeq <= 0)) return null;
    if (delta.epoch !== undefined && (typeof delta.epoch !== 'string' || delta.epoch.length === 0)) return null;

    const touched = new Set();

    if (delta.unset !== undefined) {
      if (!Array.isArray(delta.unset)) return null;
      for (let i = 0; i < delta.unset.length; i += 1) {
        const key = delta.unset[i];
        if (typeof key !== 'string' || key.length === 0 || UNSAFE_KEYS.has(key) || touched.has(key)) return null;
        touched.add(key);
      }
    }

    let setKeys = [];
    if (delta.set !== undefined) {
      if (!isPlainObject(delta.set)) return null;
      setKeys = Object.getOwnPropertyNames(delta.set);
      for (let i = 0; i < setKeys.length; i += 1) {
        const key = setKeys[i];
        if (UNSAFE_KEYS.has(key) || touched.has(key)) return null;
        if (containsUnsafeKeys(delta.set[key])) return null;
        touched.add(key);
      }
    }

    let listPatchKeys = [];
    if (delta.lists !== undefined) {
      if (!isPlainObject(delta.lists)) return null;
      listPatchKeys = Object.getOwnPropertyNames(delta.lists);
      for (let i = 0; i < listPatchKeys.length; i += 1) {
        const key = listPatchKeys[i];
        if (UNSAFE_KEYS.has(key) || touched.has(key)) return null;
        touched.add(key);
      }
    }

    const unsetCount = Array.isArray(delta.unset) ? delta.unset.length : 0;
    if (setKeys.length === 0 && unsetCount === 0 && listPatchKeys.length === 0) return null;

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

  function createDeltaReceiver({ onSnapshot, onResyncNeeded, listKeys } = {}) {
    if (listKeys !== undefined && !isValidListKeysMap(listKeys)) {
      throw new TypeError('createDeltaReceiver listKeys must be a non-empty plain object of string ID field names.');
    }
    const explicitListKeys = listKeys !== undefined ? Object.freeze({ ...listKeys }) : null;
    let activeListKeys = explicitListKeys || DEFAULT_DELTA_LISTS;
    let currentSnapshot = null;
    let currentSeq = 0;
    let currentEpoch = null;

    function reset() {
      currentSnapshot = null;
      currentSeq = 0;
      currentEpoch = null;
      activeListKeys = explicitListKeys || DEFAULT_DELTA_LISTS;
    }

    function triggerResync(reason, expectedSeq, gotSeq) {
      reset();
      const info = { reason, expectedSeq, gotSeq };
      if (typeof onResyncNeeded === 'function') {
        onResyncNeeded(info);
      }
      return {
        applied: false,
        resyncNeeded: true,
        unchanged: false,
        reason,
        expectedSeq,
        gotSeq,
        seq: 0,
        epoch: null,
        snapshot: null,
      };
    }

    function receive(msg) {
      if (!isPlainObject(msg) || typeof msg.type !== 'string') {
        return triggerResync('invalid_frame', currentSeq > 0 ? currentSeq + 1 : 1, null);
      }

      const seq = msg.seq;
      const hasValidSeq = Number.isSafeInteger(seq) && seq > 0;

      if (msg.type === 'snapshot') {
        if (
          !hasValidSeq
          || !isPlainObject(msg.snapshot)
          || (msg.ok !== undefined && msg.ok !== true)
          || (msg.epoch !== undefined && (typeof msg.epoch !== 'string' || msg.epoch.length === 0))
          || (msg.listKeys !== undefined && !isValidListKeysMap(msg.listKeys))
          || containsUnsafeKeys(msg.snapshot)
        ) {
          return triggerResync('invalid_snapshot', currentSeq > 0 ? currentSeq + 1 : 1, seq ?? null);
        }
        if (!explicitListKeys) {
          activeListKeys = msg.listKeys !== undefined
            ? Object.freeze({ ...msg.listKeys })
            : DEFAULT_DELTA_LISTS;
        }
        currentSnapshot = cloneValue(msg.snapshot);
        currentSeq = seq;
        currentEpoch = msg.epoch !== undefined ? msg.epoch : null;
        const exposed = cloneValue(currentSnapshot);
        if (typeof onSnapshot === 'function') {
          onSnapshot(exposed, { seq: currentSeq, epoch: currentEpoch, type: 'snapshot', unchanged: false });
        }
        return {
          applied: true,
          resyncNeeded: false,
          unchanged: false,
          type: 'snapshot',
          seq: currentSeq,
          epoch: currentEpoch,
          snapshot: exposed,
        };
      }

      if (msg.type === 'snapshot_unchanged') {
        if (msg.ok !== undefined && msg.ok !== true) {
          return triggerResync('invalid_frame', currentSeq > 0 ? currentSeq : 1, seq ?? null);
        }
        if (currentSnapshot === null || currentSeq === 0) {
          return triggerResync('missing_baseline', 1, seq ?? null);
        }
        const incomingEpoch = msg.epoch === undefined ? null : msg.epoch;
        if (incomingEpoch !== null && (typeof incomingEpoch !== 'string' || incomingEpoch.length === 0)) {
          return triggerResync('epoch_mismatch', currentSeq, seq ?? null);
        }
        if (incomingEpoch !== currentEpoch) {
          return triggerResync('epoch_mismatch', currentSeq, seq ?? null);
        }
        if (!hasValidSeq || seq !== currentSeq) {
          return triggerResync('seq_mismatch', currentSeq, seq ?? null);
        }
        return {
          applied: true,
          resyncNeeded: false,
          unchanged: true,
          type: 'snapshot_unchanged',
          seq: currentSeq,
          epoch: currentEpoch,
          snapshot: cloneValue(currentSnapshot),
        };
      }

      if (msg.type === 'snapshot_delta') {
        if (msg.ok !== undefined && msg.ok !== true) {
          return triggerResync('invalid_frame', currentSeq > 0 ? currentSeq + 1 : 1, seq ?? null);
        }
        if (currentSnapshot === null || currentSeq === 0) {
          return triggerResync('missing_baseline', 1, seq ?? null);
        }
        if (!hasValidSeq) {
          return triggerResync('invalid_seq', currentSeq + 1, seq ?? null);
        }

        const expectedSeq = currentSeq + 1;
        const incomingEpoch = msg.epoch === undefined ? null : msg.epoch;
        if (incomingEpoch !== null && (typeof incomingEpoch !== 'string' || incomingEpoch.length === 0)) {
          return triggerResync('epoch_mismatch', expectedSeq, seq);
        }
        if (incomingEpoch !== currentEpoch) {
          return triggerResync('epoch_mismatch', expectedSeq, seq);
        }

        const hasBaseSeq = msg.baseSeq !== undefined;
        const seqContinuous = hasBaseSeq
          ? (Number.isSafeInteger(msg.baseSeq) && msg.baseSeq === currentSeq && seq > currentSeq)
          : (seq === expectedSeq);
        if (!seqContinuous) {
          return triggerResync('seq_gap', expectedSeq, seq);
        }

        const nextSnapshot = applySnapshotDelta(currentSnapshot, msg, activeListKeys);
        if (nextSnapshot === null) {
          return triggerResync('delta_apply_failed', expectedSeq, seq);
        }

        currentSnapshot = nextSnapshot;
        currentSeq = seq;
        const exposed = cloneValue(currentSnapshot);
        if (typeof onSnapshot === 'function') {
          onSnapshot(exposed, { seq: currentSeq, epoch: currentEpoch, type: 'snapshot_delta', unchanged: false });
        }
        return {
          applied: true,
          resyncNeeded: false,
          unchanged: false,
          type: 'snapshot_delta',
          seq: currentSeq,
          epoch: currentEpoch,
          snapshot: exposed,
        };
      }

      return triggerResync('unknown_frame_type', currentSeq > 0 ? currentSeq + 1 : 1, seq ?? null);
    }

    return {
      receive,
      reset,
      getSeq: () => currentSeq,
      getEpoch: () => currentEpoch,
      getSnapshot: () => (currentSnapshot ? cloneValue(currentSnapshot) : null),
      hasBaseline: () => currentSnapshot !== null,
    };
  }

  const api = Object.freeze({
    DEFAULT_DELTA_LISTS,
    CLUSTER_TOPOLOGY_DELTA_LISTS,
    applySnapshotDelta,
    createDeltaReceiver,
  });

  if (typeof window !== 'undefined') {
    window.HubSnapshotDelta = api;
  }
  if (root && typeof root === 'object') {
    root.HubSnapshotDelta = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : undefined));
