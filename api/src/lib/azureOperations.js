'use strict';

const crypto = require('node:crypto');
const { uuid, TERMINAL } = require('./azureAuth');
const slotKey = (record) => `profile_${crypto.createHash('sha256').update(`${record.hostId}\0${record.profileId}`).digest('hex')}`;

async function entity(store, rowKey, partitionKey) {
  try { return await store.sessionsTable.getEntity(partitionKey, rowKey); }
  catch (error) { if (error.statusCode === 404) return null; throw error; }
}

const azureScope = { partitionKey: 'azure_operations', memoryKey: 'azureOperations', terminal: TERMINAL };

async function createAzureOperation(store, record, { partitionKey, memoryKey, terminal } = azureScope) {
  const key = slotKey(record);
  const live = (value) => value && Date.parse(value.expiresAt) > Date.now() && !terminal.has(value.state.status);
  if (!store.sessionsTable) {
    const records = store[memoryKey];
    const previous = records.get(key);
    if (live(previous)) return null;
    if (previous?.operationId) records.delete(previous.operationId);
    records.set(key, structuredClone(record));
    records.set(record.operationId, key);
    return structuredClone(record);
  }
  await store._ensureInit();
  const previous = await entity(store, key, partitionKey);
  if (previous && live(JSON.parse(previous.payloadJson))) return null;
  const slot = { partitionKey, rowKey: key, payloadJson: JSON.stringify(record) };
  try {
    await store.sessionsTable.submitTransaction([
      ['create', { partitionKey, rowKey: record.operationId, slotKey: key }],
      previous ? ['update', slot, 'Replace', { etag: previous.etag }] : ['create', slot],
    ]);
  } catch (error) {
    if ([409, 412].includes(error.statusCode)) return null;
    throw error;
  }
  return structuredClone(record);
}

async function getAzureOperation(store, operationId, { partitionKey, memoryKey, commitTimestamp } = azureScope) {
  if (!uuid(operationId)) return null;
  let record;
  if (!store.sessionsTable) {
    record = store[memoryKey].get(store[memoryKey].get(operationId));
  } else {
    await store._ensureInit();
    const index = await entity(store, operationId, partitionKey);
    const slot = index && await entity(store, index.slotKey, partitionKey);
    record = slot && JSON.parse(slot.payloadJson);
    if (record && commitTimestamp) record.committedAt = slot.timestamp ?? null;
  }
  return record?.operationId === operationId ? structuredClone(record) : null;
}

async function updateAzureOperation(store, operationId, mutate, scope = azureScope) {
  const { partitionKey, memoryKey } = scope;
  if (!uuid(operationId)) return null;
  if (!store.sessionsTable) {
    const record = await getAzureOperation(store, operationId, scope);
    if (!record) return null;
    // No await between read and write: claims are atomic in the memory implementation.
    const current = store[memoryKey].get(slotKey(record));
    if (current?.operationId !== operationId) return null;
    const next = mutate(structuredClone(current));
    if (!next) return null;
    if (scope.commitTimestamp) next.committedAt = new Date().toISOString();
    store[memoryKey].set(slotKey(record), structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit();
  const index = await entity(store, operationId, partitionKey);
  if (!index) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const slot = await entity(store, index.slotKey, partitionKey);
    const record = slot && JSON.parse(slot.payloadJson);
    if (!record || record.operationId !== operationId) return null;
    const next = mutate(record);
    if (!next) return null;
    try {
      await store.sessionsTable.updateEntity({
        partitionKey, rowKey: index.slotKey, payloadJson: JSON.stringify(next),
      }, 'Replace', { etag: slot.etag });
      return next;
    } catch (error) { if (error.statusCode !== 412) throw error; }
  }
  throw new Error('Azure operation update contention.');
}

module.exports = { createAzureOperation, getAzureOperation, updateAzureOperation };
