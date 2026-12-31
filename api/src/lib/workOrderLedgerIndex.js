'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { gzip, gunzip } = require('node:zlib');
const { getRow, tableRows, writeConflict } = require('./tablePagination');
const { WORK_ORDER_INBOX_PR_IDENTITY_VERSION } = require('./storeShared');
const { extractWorkOrderPromptPreview } = require('./workOrderLedgerEvidence');

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const HEAD = '!ledger1';
const CHANGES = `${HEAD}_`;
const RANGE_END = `${HEAD}a`;
const PAGE_SIZE = 100;
const MAX_ROOM_ENTRIES = 256;
const CHECKPOINT_INTERVAL = 100;
const changeKey = (revision) => `${CHANGES}${String(revision).padStart(16, '0')}`;
// Deltas coalesce per order, so missing rows are detected by the set fingerprint, not revision gaps.
const fingerprint = (id, revision) => revision
  ? BigInt(`0x${crypto.createHash('sha256').update(JSON.stringify([id, revision])).digest('hex')}`) : 0n;
const newHead = (partitionKey) => ({
  partitionKey, rowKey: HEAD, revision: 0, generation: crypto.randomUUID(), fingerprint: '0',
});

async function writeOrder(table, orderAction, previous, guard) {
  const [, order] = orderAction;
  let skipMissingDelta = false;
  for (let attempt = 0; attempt < 16; attempt++) {
    const head = await getRow(table, order.partitionKey, HEAD);
    const { partitionKey, rowKey, generation } = head || newHead(order.partitionKey);
    const revision = (head?.revision || 0) + 1;
    const previousRevision = previous?.ledgerGeneration === generation ? previous.ledgerRevision : 0;
    const hash = BigInt(`0x${head?.fingerprint || '0'}`)
      ^ fingerprint(order.rowKey, previousRevision) ^ fingerprint(order.rowKey, revision);
    const next = { partitionKey, rowKey, generation, revision, fingerprint: hash.toString(16) };
    const actions = [
      head ? ['update', next, 'Replace', { etag: head.etag }] : ['create', next],
      ...(guard ? [guard] : []),
      [orderAction[0], { ...order, ledgerRevision: revision, ledgerGeneration: generation }, ...orderAction.slice(2)],
      ['create', { partitionKey, rowKey: changeKey(revision), orderKey: order.rowKey }],
    ];
    if (previousRevision && !skipMissingDelta) {
      actions.push(['delete', { partitionKey, rowKey: changeKey(previousRevision) }]);
    }
    try {
      await table.submitTransaction(actions);
      return;
    } catch (error) {
      if (error.statusCode === 404 && previousRevision && !skipMissingDelta
        && !await getRow(table, partitionKey, changeKey(previousRevision))) {
        skipMissingDelta = true;
        continue;
      }
      if (!writeConflict(error)) throw error;
      const current = await getRow(table, partitionKey, HEAD);
      if (current?.etag === head?.etag) throw error;
      if (previous) {
        const latest = await getRow(table, partitionKey, order.rowKey);
        if (latest?.etag !== previous.etag) throw error;
      } else if (await getRow(table, partitionKey, order.rowKey)) throw error;
    }
  }
  throw new Error('Concurrent work-order ledger update exceeded retries.');
}

class WorkOrderLedgerIndex {
  constructor(table, blobs, decodeRows) {
    this.table = table;
    this.blobs = blobs;
    this.decodeRows = decodeRows;
    this.rooms = new Map();
  }

  async head(roomId) {
    const partitionKey = `wo_${roomId}`;
    for (let attempt = 0; attempt < 16; attempt++) {
      const head = await getRow(this.table, partitionKey, HEAD);
      if (head) return head;
      try {
        await this.table.createEntity(newHead(partitionKey));
      } catch (error) {
        if (!writeConflict(error)) throw error;
        continue;
      }
      return this.table.getEntity(partitionKey, HEAD);
    }
    throw new Error('Concurrent work-order ledger head creation exceeded retries.');
  }

  async _loadCheckpoint(blob, head) {
    let raw;
    try {
      raw = await blob.downloadToBuffer();
    } catch (error) {
      if (error.statusCode !== 404) throw error;
      return null;
    }
    const rebuild = () => {
      console.warn('Invalid work-order ledger checkpoint; rebuilding from canonical Table rows.');
      return null;
    };
    let checkpoint;
    try {
      checkpoint = JSON.parse((await decompress(raw)).toString('utf8'));
    } catch (error) {
      if (error instanceof SyntaxError || ['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT'].includes(error.code)) return rebuild();
      throw error;
    }
    if (typeof checkpoint?.generation !== 'string'
      || !Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 0
      || typeof checkpoint.fingerprint !== 'string' || !/^[0-9a-f]{1,64}$/.test(checkpoint.fingerprint)
      || !Array.isArray(checkpoint.records)) return rebuild();
    if (checkpoint.generation !== head.generation || checkpoint.revision > head.revision) return null;
    const records = new Map();
    for (const record of checkpoint.records) {
      if (!Array.isArray(record) || typeof record[0] !== 'string' || !Array.isArray(record[1])) return rebuild();
      const [rowKey, [revision, order]] = record;
      if (!Number.isSafeInteger(revision) || revision < 0 || revision > checkpoint.revision
        || !order || typeof order !== 'object' || Array.isArray(order) || records.has(rowKey)) return rebuild();
      records.set(rowKey, [revision, order]);
    }
    return {
      generation: checkpoint.generation, revision: checkpoint.revision, checkpointRevision: checkpoint.revision,
      records, fingerprint: BigInt(`0x${checkpoint.fingerprint}`),
    };
  }

  async load(roomId, head) {
    const cached = this.rooms.get(roomId);
    if (cached?.generation === head.generation && cached.revision === head.revision) return cached;
    const blob = this.blobs.getBlockBlobClient(`ledger-checkpoints/v${WORK_ORDER_INBOX_PR_IDENTITY_VERSION}/${roomId}/${head.generation}.json.gz`);
    const baseline = cached?.generation === head.generation && cached.revision <= head.revision
      ? cached : await this._loadCheckpoint(blob, head);
    const entry = {
      generation: head.generation, revision: head.revision, records: new Map(baseline?.records),
      checkpointRevision: baseline?.checkpointRevision, fingerprint: baseline?.fingerprint ?? 0n,
    };
    if (!baseline) {
      await this._rebuild(entry, head);
    } else if (baseline.revision < head.revision) {
      let changes = [];
      for await (const row of tableRows(this.table, head.partitionKey, {
        gt: changeKey(baseline.revision), lt: RANGE_END, le: changeKey(head.revision),
      }, { pageSize: PAGE_SIZE, select: ['orderKey'] })) {
        changes.push(row.orderKey);
        if (changes.length !== PAGE_SIZE) continue;
        await this._apply(entry, head.partitionKey, changes);
        changes = [];
      }
      await this._apply(entry, head.partitionKey, changes);
    }
    const isCurrent = async () => (await getRow(this.table, head.partitionKey, HEAD))?.etag === head.etag;
    if (!await isCurrent()) return null;
    let rebuilt = !baseline;
    if (entry.fingerprint.toString(16) !== head.fingerprint) {
      if (!rebuilt) {
        await this._rebuild(entry, head);
        if (!await isCurrent()) return null;
        rebuilt = true;
      }
      if (entry.fingerprint.toString(16) !== head.fingerprint) throw new Error('Ledger source revision does not match canonical work orders.');
    }
    if (rebuilt || head.revision - baseline.checkpointRevision >= CHECKPOINT_INTERVAL) {
      await blob.uploadData(await compress(JSON.stringify({
        generation: head.generation, revision: head.revision, records: [...entry.records],
        fingerprint: entry.fingerprint.toString(16),
      })), { blobHTTPHeaders: { blobContentType: 'application/gzip' } });
      entry.checkpointRevision = head.revision;
    }
    this.rooms.delete(roomId);
    this.rooms.set(roomId, entry);
    if (this.rooms.size > MAX_ROOM_ENTRIES) this.rooms.delete(this.rooms.keys().next().value);
    return entry;
  }

  async _rebuild(entry, head) {
    entry.records.clear();
    entry.fingerprint = 0n;
    let page = [];
    for await (const row of tableRows(this.table, head.partitionKey, { ge: '-' }, { pageSize: PAGE_SIZE })) {
      page.push(row);
      if (page.length !== PAGE_SIZE) continue;
      await this._merge(entry, page);
      page = [];
    }
    await this._merge(entry, page);
  }

  async _apply(entry, partition, changes) {
    for (let i = 0; i < changes.length; i += 8) {
      const rows = await Promise.all(changes.slice(i, i + 8).map((id) => getRow(this.table, partition, id)));
      await this._merge(entry, rows.filter(Boolean));
    }
  }

  async _merge(entry, rows) {
    const decoded = await this.decodeRows(rows);
    for (let i = 0; i < rows.length; i++) {
      const { prompt, ...rest } = decoded[i];
      const promptPreview = !rest.promptPreview && typeof prompt === 'string' && prompt
        ? extractWorkOrderPromptPreview(prompt, rest.title, 220)
        : '';
      const order = promptPreview ? { ...rest, promptPreview } : rest;
      const { rowKey, ledgerGeneration, ledgerRevision } = rows[i];
      const revision = ledgerGeneration === entry.generation ? ledgerRevision : 0;
      entry.fingerprint ^= fingerprint(rowKey, entry.records.get(rowKey)?.[0]) ^ fingerprint(rowKey, revision);
      entry.records.set(rowKey, [revision, order]);
    }
  }
}

module.exports = { WorkOrderLedgerIndex, writeOrder };
