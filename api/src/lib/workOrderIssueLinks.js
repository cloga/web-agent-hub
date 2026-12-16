'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { tableRows } = require('./tablePagination');

const MAX_PRS_PER_ORDER = 4;
const MAX_PATROL_LINKS = 8;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partition = (repo) => `ledger_issue_${hash(repo)}`;
const orderKey = (roomId, workOrderId) => `order_${hash([roomId, workOrderId])}`;
const issuePrefix = (number) => `issue_${number}_`;
const issueRow = /^issue_([1-9]\d*)_order_[a-f0-9]{64}$/;
const checkpointKey = 'patrol';
const publishedLink = (entity) => entity?.payloadJson ? JSON.parse(entity.payloadJson) : null;

function mergeLink(current, input) {
  if (!current) return input;
  if (current.issue.key !== input.issue.key || current.sourceCreatedAt !== input.sourceCreatedAt) return null;
  const prNumbers = [...new Set([...current.prNumbers, ...input.prNumbers])].sort((a, b) => a - b);
  if (prNumbers.length > MAX_PRS_PER_ORDER) return null;
  return prNumbers.length === current.prNumbers.length ? current : { ...current, prNumbers };
}

async function readEntity(table, partitionKey, rowKey, signal) {
  try {
    return await table.getEntity(partitionKey, rowKey, { abortSignal: signal });
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

async function getAzureLink(table, repo, roomId, workOrderId) {
  return publishedLink(await readEntity(table, partition(repo), orderKey(roomId, workOrderId)));
}

async function listPublishedAzureLinks(table, repo) {
  const links = [];
  for await (const row of tableRows(table, partition(repo), { ge: 'order_', lt: 'order_~' }, {
    pageSize: 100, select: ['payloadJson'],
  })) {
    const link = publishedLink(row);
    if (link) links.push(link);
  }
  return links;
}

async function* listAzureLinks(table, { repo, number }, { signal, strict = false } = {}) {
  const partitionKey = partition(repo);
  const prefix = issuePrefix(number);
  const filter = `PartitionKey eq '${partitionKey}' and RowKey ge '${prefix}' and RowKey lt '${prefix}~'`;
  const rows = table.listEntities({ queryOptions: { filter, select: ['forwardKey'] }, abortSignal: signal });
  for await (const row of strict ? boundedPatrolRows(rows, MAX_PATROL_LINKS + 1) : rows) {
    const link = publishedLink(await readEntity(table, partitionKey, row.forwardKey, signal));
    if (!link && strict) throw new Error('Published Issue link is unreadable.');
    if (link) yield link;
  }
}

async function* boundedPatrolRows(rows, pageSize) {
  let pageCount = 0;
  for await (const page of rows.byPage({ maxPageSize: pageSize })) {
    yield* page;
    if (++pageCount === pageSize + 8 && page.continuationToken) throw new Error('Issue index scan exceeded page budget.');
  }
}

function patrolLowerBound(after) {
  if (after !== null && (!Number.isSafeInteger(after) || after < 1)) throw new TypeError('Invalid Issue cursor.');
  return after === null ? 'issue_' : `${issuePrefix(after)}~`;
}

async function nextAzurePatrolIssue(table, repo, after, signal) {
  const filter = `PartitionKey eq '${partition(repo)}' and RowKey gt '${patrolLowerBound(after)}' and RowKey lt 'issue_~'`;
  const rows = table.listEntities({ queryOptions: { filter, select: ['RowKey'] }, abortSignal: signal });
  for await (const row of boundedPatrolRows(rows, 1)) {
    const number = Number(issueRow.exec(row.rowKey)?.[1]);
    if (!Number.isSafeInteger(number)) throw new Error('Invalid Issue index row.');
    return number;
  }
  return null;
}

function nextMemoryPatrolIssue(partitions, repo, after) {
  const lower = patrolLowerBound(after);
  let first = 'issue_~';
  for (const [prefix, orders] of partitions.get(repo) || []) {
    if (!Array.isArray(orders)) continue;
    const row = `${prefix}${orders[0]}`;
    if (row > lower && row < first) first = row;
  }
  return first === 'issue_~' ? null : Number(issueRow.exec(first)[1]);
}

async function getAzurePatrolCheckpoint(table, repo, signal) {
  const entity = await readEntity(table, partition(repo), checkpointKey, signal);
  if (entity && (!entity.etag || entity.etag === '*')) throw new Error('Issue patrol checkpoint requires a storage ETag.');
  return { cursor: entity ? JSON.parse(entity.payloadJson) : null, version: entity?.etag ?? null };
}

async function saveAzurePatrolCheckpoint(table, repo, version, cursor) {
  const entity = { partitionKey: partition(repo), rowKey: checkpointKey, payloadJson: JSON.stringify(cursor) };
  try {
    if (version === null) await table.createEntity(entity);
    else await table.updateEntity(entity, 'Replace', { etag: version });
    return true;
  } catch (error) {
    if (error.statusCode === (version === null ? 409 : 412)) return false;
    throw error;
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

function listPublishedMemoryLinks(partitions, repo) {
  return [...(partitions.get(repo) || [])].flatMap(([key, link]) =>
    key.startsWith('order_') ? [structuredClone(link)] : []);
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
  MAX_PRS_PER_ORDER, MAX_PATROL_LINKS, getAzureLink, listAzureLinks, saveAzureLink, getMemoryLink, listMemoryLinks, saveMemoryLink,
  listPublishedAzureLinks, listPublishedMemoryLinks,
  nextAzurePatrolIssue, nextMemoryPatrolIssue, getAzurePatrolCheckpoint, saveAzurePatrolCheckpoint,
};
