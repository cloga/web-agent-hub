'use strict';

const escapeKey = (value) => String(value).replace(/'/g, "''");
const ordinal = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const keyFilter = (partitionKey, range) => [
  `PartitionKey eq '${escapeKey(partitionKey)}'`,
  ...Object.entries(range).map(([op, key]) => `RowKey ${op} '${escapeKey(key)}'`),
].join(' and ');

async function* tableRows(table, partitionKey, range, { pageSize, select, abortSignal } = {}) {
  const filter = keyFilter(partitionKey, range);
  const query = table.listEntities({ queryOptions: { filter, select }, abortSignal });
  for await (const page of query.byPage({ maxPageSize: pageSize })) yield* page;
}

async function readRange(table, partitionKey, range, limit, { select, abortSignal } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError(`readRange limit must be a positive integer, received ${typeof limit}`);
  }
  const filter = keyFilter(partitionKey, range);
  const query = table.listEntities({ queryOptions: { filter, select }, abortSignal });
  const rows = [];
  let continuationToken;
  do {
    const { value: page } = await query.byPage({ maxPageSize: limit - rows.length, continuationToken }).next();
    if (!page) break;
    rows.push(...page);
    continuationToken = page.continuationToken;
  } while (continuationToken && rows.length < limit);
  return rows;
}

async function getRow(table, partitionKey, rowKey) {
  try {
    return await table.getEntity(partitionKey, rowKey);
  } catch (error) {
    if (error.statusCode !== 404) throw error;
    return null;
  }
}

const writeConflict = (error) => [409, 412].includes(error.statusCode);

module.exports = { getRow, keyFilter, ordinal, readRange, tableRows, writeConflict };
