'use strict';

async function fetchMessagePagePayloads(table, partition, rows, escapeOdata, decode) {
  if (!rows.length) return [];
  const keys = rows.map(({ rowKey }) => rowKey).sort();
  const pending = new Map(rows.map((row) => [row.rowKey, row]));
  const matched = new Map();
  const sequences = rows.map(({ seq }) => seq);
  const sequenceFilter = sequences.every(Number.isSafeInteger)
    ? ` and seq ge ${Math.min(...sequences)} and seq le ${Math.max(...sequences)}` : '';
  const filter = `${partition} and RowKey ge '${escapeOdata(keys[0])}' and RowKey le '${escapeOdata(keys.at(-1))}'${sequenceFilter}`;
  for await (const entity of table.listEntities({ queryOptions: { filter } })) {
    const row = pending.get(entity.rowKey);
    if (row && row.seq === entity.seq && row.messageId === entity.messageId && row.createdAt === entity.createdAt) {
      matched.set(entity.rowKey, entity);
      pending.delete(entity.rowKey);
    }
    if (!pending.size) break;
  }
  if (pending.size) throw new Error('Message page changed while reading payloads; retry the page.');
  return Promise.all(rows.map((row) => decode(matched.get(row.rowKey))));
}

module.exports = { fetchMessagePagePayloads };
