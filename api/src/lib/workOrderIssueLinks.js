'use strict';

const { createHash, randomUUID } = require('node:crypto');

const MAX_PRS_PER_ORDER = 4;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partition = (repo) => `ledger_issue_${hash(repo)}`;
const orderKey = (roomId, workOrderId) => `order_${hash([roomId, workOrderId])}`;
const issuePrefix = (number) => `issue_${number}_`;
const publishedLink = (entity) => entity?.payloadJson ? JSON.parse(entity.payloadJson) : null;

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
  return publishedLink(await readEntity(table, partition(repo), orderKey(roomId, workOrderId)));
}

async function* listAzureLinks(table, { repo, number }) {
  const partitionKey = partition(repo);
  const prefix = issuePrefix(number);
  const filter = `PartitionKey eq '${partitionKey}' and RowKey ge '${prefix}' and RowKey lt '${prefix}~'`;
  for await (const row of table.listEntities({ queryOptions: { filter, select: ['forwardKey'] } })) {
    const link = publishedLink(await readEntity(table, partitionKey, row.forwardKey));
    if (link) yield link;
  }
}

async function* listPublishedRepositoryLinks(store, repo) {
  if (!store.sessionsTable) {
    for (const [key, link] of store.workOrderIssueLinks.get(repo) || []) {
      if (key.startsWith('order_')) yield structuredClone(link);
    }
    return;
  }
  await store._ensureInit();
  const filter = `PartitionKey eq '${partition(repo)}' and RowKey ge 'order_' and RowKey lt 'order_~'`;
  for await (const row of store.sessionsTable.listEntities({ queryOptions: { filter, select: ['payloadJson'] } })) {
    const link = publishedLink(row);
    if (link) yield link;
  }
}

async function saveAzureLink(table, input, authorize) {
  const partitionKey = partition(input.issue.repo);
  const rowKey = orderKey(input.roomId, input.workOrderId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const entity = await readEntity(table, partitionKey, rowKey);
    const current = publishedLink(entity);
    const next = mergeLink(current, input);
    if (!await authorize()) return { denied: true };
    if (!next) return { conflict: true };
    if (next === current) return { link: current };
    const pendingId = randomUUID();
    const pending = { partitionKey, rowKey, pendingId, pendingJson: JSON.stringify(next),
      ...(current ? { payloadJson: entity.payloadJson } : {}) };
    try {
      if (entity) {
        if (!entity.etag || entity.etag === '*') throw new Error('Issue link update requires a storage ETag.');
        await table.updateEntity(pending, 'Replace', { etag: entity.etag });
      } else {
        await table.createEntity(pending);
      }
      const staged = await readEntity(table, partitionKey, rowKey);
      if (staged?.pendingId !== pendingId) continue;
      if (!staged.etag || staged.etag === '*') throw new Error('Issue link publication requires a storage ETag.');
      // A durable intent is invisible until fresh authorization accepts that exact staged version.
      if (!await authorize()) return { denied: true };
      const forward = { partitionKey, rowKey, payloadJson: staged.pendingJson };
      if (current) {
        await table.updateEntity(forward, 'Replace', { etag: staged.etag });
      } else {
        await table.submitTransaction([
          ['update', forward, 'Replace', { etag: staged.etag }],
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
  const { issue, roomId, workOrderId } = input;
  const key = orderKey(roomId, workOrderId);
  if (!await authorize()) return { denied: true };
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
  listPublishedRepositoryLinks,
};
