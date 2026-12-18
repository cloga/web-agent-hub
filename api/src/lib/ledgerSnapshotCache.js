'use strict';

const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { gzip, gunzip } = require('node:zlib');
const { getRow, writeConflict } = require('./tablePagination');
const { WORK_ORDER_INBOX_PR_IDENTITY_VERSION } = require('./storeShared');

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const DEFAULT_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 64;
const VIEW_PARTITION = 'ledgerView1';
const VIEW_BLOCK = 100;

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
      const { memberId, role, status, bucket } = state.byKey.get(oldestKey);
      const filterKey = this._filterKey(memberId, role, status, bucket);
      if (state.latestByFilter.get(filterKey) === state.byKey.get(oldestKey)) state.latestByFilter.delete(filterKey);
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

  set(store, { memberId, role, status, bucket, snapshotKey, generatedAt, counts, orders, total,
    revision = null, nowMs = Date.now(), expiresAt = null }) {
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
      expiresAtMs: Math.min(nowMs + this.ttlMs, expiresAt ?? Infinity),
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

class AzureLedgerPageCache {
  constructor(table, blobs) {
    this.table = table;
    this.blobs = blobs;
  }

  async read(key, revision, { offset, limit, nowMs }) {
    const meta = await getRow(this.table, VIEW_PARTITION, key);
    if (!meta || meta.revision !== revision || meta.projectionVersion !== WORK_ORDER_INBOX_PR_IDENTITY_VERSION
      || (meta.expiresAt !== undefined && meta.expiresAt <= nowMs)) return null;
    const { counts, total, snapshotKey } = JSON.parse(meta.summary);
    if (offset >= total) return { counts, total, snapshotKey, orders: [] };
    const end = Math.min(total, offset + limit);
    const first = Math.floor(offset / VIEW_BLOCK);
    const last = Math.floor((end - 1) / VIEW_BLOCK);
    const positions = JSON.parse(meta.positions);
    const blob = this.blobs.getBlockBlobClient(meta.blobKey);
    const blocks = await Promise.all(positions.slice(first, last + 1).map(async (start, i) => {
      try {
        return await blob.downloadToBuffer(start, positions[first + i + 1] - start, { conditions: { ifMatch: meta.blobEtag } });
      } catch (error) {
        if ([404, 412].includes(error.statusCode)) return null;
        throw error;
      }
    }));
    if (blocks.some((block) => !block)) return null;
    const orders = (await Promise.all(blocks.map(async (block) => JSON.parse((await decompress(block)).toString('utf8'))))).flat();
    return { counts, total, snapshotKey, orders: orders.slice(offset % VIEW_BLOCK, offset % VIEW_BLOCK + limit) };
  }

  async save(key, revision, { counts, total, snapshotKey, orders, expiresAt = null }) {
    const previous = await getRow(this.table, VIEW_PARTITION, key);
    const positions = [0];
    const blocks = [];
    for (let offset = 0; offset < orders.length; offset += VIEW_BLOCK) {
      const block = await compress(JSON.stringify(orders.slice(offset, offset + VIEW_BLOCK)));
      blocks.push(block);
      positions.push(positions.at(-1) + block.length);
    }
    const directory = JSON.stringify(positions);
    if (directory.length > 28_000) return;
    const meta = {
      partitionKey: VIEW_PARTITION, rowKey: key, revision, positions: directory,
      projectionVersion: WORK_ORDER_INBOX_PR_IDENTITY_VERSION,
      summary: JSON.stringify({ counts, total, snapshotKey }),
      // The Table SDK encodes bigint as Edm.Int64; untyped JSON integers are Edm.Int32.
      ...(expiresAt !== null ? { expiresAt: BigInt(expiresAt) } : {}),
    };
    let blob;
    if (blocks.length) {
      meta.blobKey = `ledger-views/v1/${key}/${randomUUID()}.gz`;
      blob = this.blobs.getBlockBlobClient(meta.blobKey);
      ({ etag: meta.blobEtag } = await blob.uploadData(Buffer.concat(blocks)));
      if (!meta.blobEtag) {
        await blob.deleteIfExists();
        throw new Error('Ledger view upload did not return a Blob ETag.');
      }
    }
    const deletePreviousBlob = async () => {
      if (previous?.blobKey) await this.blobs.getBlockBlobClient(previous.blobKey).deleteIfExists();
    };
    try {
      if (previous) await this.table.updateEntity(meta, 'Replace', { etag: previous.etag });
      else await this.table.createEntity(meta);
    } catch (error) {
      const conflict = writeConflict(error);
      try {
        if ([400, 413].includes(error.statusCode)) {
          await blob?.deleteIfExists();
        } else {
          // A lost response can follow a committed write. Never delete its live blob.
          const current = await getRow(this.table, VIEW_PARTITION, key);
          if (current && current.blobKey === meta.blobKey) await deletePreviousBlob();
          else if (conflict) await blob?.deleteIfExists();
        }
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Ledger manifest write and Blob reconciliation failed.');
      }
      if (!conflict) throw error;
      return;
    }
    await deletePreviousBlob();
  }
}

module.exports = { AzureLedgerPageCache, LedgerSnapshotCache };
