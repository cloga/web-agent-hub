'use strict';

const { createHash } = require('node:crypto');

const MAX_PRS_PER_ORDER = 4;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partition = (repo) => `ledger_issue_${hash(repo)}`;
const orderKey = (roomId, workOrderId) => `order_${hash([roomId, workOrderId])}`;
const issuePrefix = (number) => `issue_${number}_`;

function mergeLink(current, input) {
  if (!current) return input;
  if (current.issue.key !== input.issue.key || current.sourceCreatedAt !== input.sourceCreatedAt) return null;
  const prNumbers = [...new Set([...current.prNumbers, ...input.prNumbers])].sort((a, b) => a - b);
  if (prNumbers.length > MAX_PRS_PER_ORDER) return null;
  return prNumbers.length === current.prNumbers.length ? current : { ...current, prNumbers };
}

async function readEntity(table, partitionKey, rowKey) {
  try {
    return await table.getEntity(partitionKey, rowKey);
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

async function getAzureLink(table, repo, roomId, workOrderId) {
  const entity = await readEntity(table, partition(repo), orderKey(roomId, workOrderId));
  return entity ? JSON.parse(entity.payloadJson) : null;
}

async function* listAzureLinks(table, { repo, number }) {
  const partitionKey = partition(repo);
  const prefix = issuePrefix(number);
  const filter = `PartitionKey eq '${partitionKey}' and RowKey ge '${prefix}' and RowKey lt '${prefix}~'`;
  for await (const row of table.listEntities({ queryOptions: { filter, select: ['forwardKey'] } })) {
    const forward = await readEntity(table, partitionKey, row.forwardKey);
    if (forward) yield JSON.parse(forward.payloadJson);
  }
}

async function saveAzureLink(table, input, authorize) {
  const partitionKey = partition(input.issue.repo);
  const rowKey = orderKey(input.roomId, input.workOrderId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const entity = await readEntity(table, partitionKey, rowKey);
    const current = entity ? JSON.parse(entity.payloadJson) : null;
    const next = mergeLink(current, input);
    if (!await authorize()) return { denied: true };
    if (!next) return { conflict: true };
    if (next === current) return { link: current };
    const forward = { partitionKey, rowKey, payloadJson: JSON.stringify(next) };
    try {
      if (entity) {
        if (!entity.etag || entity.etag === '*') throw new Error('Issue link update requires a storage ETag.');
        await table.updateEntity(forward, 'Replace', { etag: entity.etag });
      } else {
        await table.submitTransaction([
          ['create', forward],
          ['create', { partitionKey, rowKey: `${issuePrefix(input.issue.number)}${rowKey}`, forwardKey: rowKey }],
        ]);
      }
      return { link: next };
    } catch (error) {
      if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
    }
  }
  throw new Error('Concurrent Issue link update exceeded retries.');
}

function getMemoryLink(partitions, repo, roomId, workOrderId) {
  const link = partitions.get(repo)?.get(orderKey(roomId, workOrderId));
  return link ? structuredClone(link) : null;
}

function* listMemoryLinks(partitions, { repo, number }) {
  const rows = partitions.get(repo);
  for (const key of rows?.get(issuePrefix(number)) || []) yield structuredClone(rows.get(key));
}

async function saveMemoryLink(partitions, input, authorize) {
  if (!await authorize()) return { denied: true };
  const { issue, roomId, workOrderId } = input;
  const key = orderKey(roomId, workOrderId);
  const rows = partitions.get(issue.repo) || new Map();
  const current = rows.get(key);
  const next = mergeLink(current, input);
  if (!next) return { conflict: true };
  rows.set(key, structuredClone(next));
  if (!current) {
    const prefix = issuePrefix(issue.number);
    rows.set(prefix, [...(rows.get(prefix) || []), key]);
    partitions.set(issue.repo, rows);
  }
  return { link: structuredClone(next) };
}

module.exports = {
  MAX_PRS_PER_ORDER, getAzureLink, listAzureLinks, saveAzureLink, getMemoryLink, listMemoryLinks, saveMemoryLink,
};
