'use strict';

const DEFAULT_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 64;

class LedgerSnapshotCache {
  constructor({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this._byStore = new WeakMap();
  }

  _bucket(store) {
    let state = this._byStore.get(store);
    if (!state) {
      state = { byKey: new Map(), latestByFilter: new Map() };
      this._byStore.set(store, state);
    }
    return state;
  }

  _filterKey(memberId, role, status, bucket) {
    return JSON.stringify([String(memberId || ''), String(role || ''), String(status || 'all'), String(bucket || 'all')]);
  }

  _snapshotCacheKey(memberId, role, status, bucket, snapshotKey) {
    return JSON.stringify([
      String(memberId || ''), String(role || ''), String(status || 'all'),
      String(bucket || 'all'), String(snapshotKey || ''),
    ]);
  }

  _prune(state, nowMs) {
    for (const [k, entry] of state.byKey.entries()) {
      if (entry.expiresAtMs <= nowMs) state.byKey.delete(k);
    }
    for (const [fk, entry] of state.latestByFilter.entries()) {
      if (entry.expiresAtMs <= nowMs) state.latestByFilter.delete(fk);
    }
    while (state.byKey.size > this.maxEntries) {
      const oldestKey = state.byKey.keys().next().value;
      if (oldestKey === undefined) break;
      state.byKey.delete(oldestKey);
    }
  }

  get(store, { memberId, role, status, bucket, snapshotKey = '', revision = null, nowMs = Date.now() }) {
    if (!store || typeof store !== 'object') return null;
    const state = this._byStore.get(store);
    if (!state) return null;
    this._prune(state, nowMs);
    const entry = snapshotKey
      ? state.byKey.get(this._snapshotCacheKey(memberId, role, status, bucket, snapshotKey))
      : state.latestByFilter.get(this._filterKey(memberId, role, status, bucket));
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) return null;
    if (entry.memberId !== memberId || entry.role !== role
      || entry.status !== status || entry.bucket !== bucket) return null;
    if (revision !== null && entry.revision !== revision) return null;
    if (snapshotKey && entry.snapshotKey !== snapshotKey) return null;
    return entry;
  }

  set(store, { memberId, role, status, bucket, snapshotKey, generatedAt, counts, orders, total, revision = null, nowMs = Date.now() }) {
    if (!store || typeof store !== 'object' || !snapshotKey) return;
    const state = this._bucket(store);
    this._prune(state, nowMs);
    const entry = {
      memberId,
      role,
      status,
      bucket,
      snapshotKey,
      generatedAt,
      counts,
      orders,
      total,
      revision,
      expiresAtMs: nowMs + this.ttlMs,
    };
    const cacheKey = this._snapshotCacheKey(memberId, role, status, bucket, snapshotKey);
    state.byKey.delete(cacheKey);
    state.byKey.set(cacheKey, entry);
    state.latestByFilter.set(this._filterKey(memberId, role, status, bucket), entry);
    this._prune(state, nowMs);
  }

  invalidateStore(store) {
    if (store && typeof store === 'object') this._byStore.delete(store);
  }
}

module.exports = { LedgerSnapshotCache };
