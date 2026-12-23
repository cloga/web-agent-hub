'use strict';

const error = (statusCode) => Object.assign(new Error(`Table ${statusCode}`), { statusCode });
const keyOf = (pk, rk) => `${pk}\0${rk}`;
const property = (key) => ({ PartitionKey: 'partitionKey', RowKey: 'rowKey' })[key] || key;

function applyTableActions(rows, actions, address, store) {
  if (actions.length > 100) throw error(400);
  const addresses = new Set();
  for (const [kind, row, , options] of actions) {
    const key = address(row.partitionKey, row.rowKey);
    if (row.partitionKey !== actions[0][1].partitionKey || addresses.has(key)) throw error(400);
    addresses.add(key);
    const current = rows.get(key);
    if (kind === 'create' && current) throw error(409);
    if (['update', 'delete'].includes(kind) && !current) throw error(404);
    if (options?.etag && options.etag !== '*' && options.etag !== current?.etag) throw error(412);
  }
  for (const [kind, row, mode] of actions) {
    const key = address(row.partitionKey, row.rowKey);
    if (kind === 'delete') rows.delete(key);
    else store(mode === 'Merge' ? { ...rows.get(key), ...row } : row);
  }
}

function indexedTable({ emptyPage = false, serverPageSize = Infinity } = {}) {
  const rows = new Map();
  const metrics = { reads: [], queries: [], pages: 0, rows: 0, bytes: 0 };
  let version = 0;
  const store = (row) => rows.set(keyOf(row.partitionKey, row.rowKey), { ...structuredClone(row), etag: String(++version) });
  const recordRows = (page) => {
    metrics.rows += page.length;
    metrics.bytes += page.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(
      row, (_key, value) => typeof value === 'bigint' ? String(value) : value,
    )), 0);
  };
  const table = {
    async createTable() {},
    async getEntity(pk, rk) {
      metrics.reads.push([pk, rk]);
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw error(404);
      recordRows([row]);
      return structuredClone(row);
    },
    async createEntity(row) {
      if (rows.has(keyOf(row.partitionKey, row.rowKey))) throw error(409);
      store(row);
    },
    async updateEntity(row, mode, { etag } = {}) {
      await table.submitTransaction([['update', row, mode, { etag }]]);
    },
    async upsertEntity(row, mode) {
      await table.submitTransaction([['upsert', row, mode]]);
    },
    async deleteEntity(partitionKey, rowKey, options) {
      await table.submitTransaction([['delete', { partitionKey, rowKey }, undefined, options]]);
    },
    async submitTransaction(actions) {
      applyTableActions(rows, actions, keyOf, store);
    },
    listEntities({ queryOptions = {}, abortSignal } = {}) {
      const { filter = '', select } = queryOptions;
      const conditions = [...filter.matchAll(/(\w+) (eq|lt|gt|le|ge) '((?:''|[^'])*)'/g)];
      const compare = (a, op, b) => ({
        eq: a === b, gt: a > b, ge: a >= b, lt: a < b, le: a <= b,
      })[op];
      let candidates = [...rows.values()].filter((row) => conditions.every(([, field, op, raw]) => compare(
        row[property(field)], op, raw.replace(/''/g, "'"),
      )));
      // Preserve Table sort order, independent of write order.
      candidates.sort((a, b) => keyOf(a.partitionKey, a.rowKey) < keyOf(b.partitionKey, b.rowKey) ? -1 : 1);
      if (select) candidates = candidates.map((row) => Object.fromEntries(select.map(property).map((field) => [field, row[field]])));
      metrics.queries.push(queryOptions);
      const pages = async function* ({ maxPageSize = 1000, continuationToken } = {}) {
        if (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1) throw error(400);
        const start = continuationToken === 'empty' ? 0 : Number(continuationToken || 0);
        const size = Math.min(maxPageSize, serverPageSize);
        if (emptyPage && !continuationToken && candidates.length) {
          metrics.pages++;
          yield Object.assign([], { continuationToken: 'empty' });
        }
        for (let i = start; i < candidates.length; i += size) {
          abortSignal?.throwIfAborted();
          const page = structuredClone(candidates.slice(i, i + size));
          if (i + size < candidates.length) page.continuationToken = String(i + size);
          metrics.pages++;
          recordRows(page);
          yield page;
        }
      };
      return Object.assign((async function* () {
        for await (const page of pages()) yield* page;
      })(), { byPage: pages });
    },
  };
  return { table, rows, metrics };
}

module.exports = { applyTableActions, indexedTable };
