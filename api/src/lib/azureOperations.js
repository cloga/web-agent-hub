'use strict';

const crypto = require('node:crypto');
const { uuid, TERMINAL } = require('./azureAuth');
const partitionKey = 'azure_operations';
const slotKey = (record) => `profile_${crypto.createHash('sha256').update(`${record.hostId}\0${record.profileId}`).digest('hex')}`;
const live = (record) => record && Date.parse(record.expiresAt) > Date.now() && !TERMINAL.has(record.state.status);

async function entity(store, rowKey) {
  try { return await store.sessionsTable.getEntity(partitionKey, rowKey); }
  catch (error) { if (error.statusCode === 404) return null; throw error; }
}

async function createAzureOperation(store, record) {
  const key = slotKey(record);
  if (!store.sessionsTable) {
    const previous = store.azureOperations.get(key);
    if (live(previous)) return null;
    store.azureOperations.set(key, structuredClone(record));
    store.azureOperations.set(record.operationId, key);
    return structuredClone(record);
  }
  await store._ensureInit();
  const previous = await entity(store, key);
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

async function getAzureOperation(store, operationId) {
  if (!uuid(operationId)) return null;
  let record;
  if (!store.sessionsTable) {
    record = store.azureOperations.get(store.azureOperations.get(operationId));
  } else {
    await store._ensureInit();
    const index = await entity(store, operationId);
    const slot = index && await entity(store, index.slotKey);
    record = slot && JSON.parse(slot.payloadJson);
  }
  return record?.operationId === operationId ? structuredClone(record) : null;
}

async function updateAzureOperation(store, operationId, mutate) {
  if (!uuid(operationId)) return null;
  if (!store.sessionsTable) {
    const record = await getAzureOperation(store, operationId);
    if (!record) return null;
    // No await between read and write: claims are atomic in the memory implementation.
    const current = store.azureOperations.get(slotKey(record));
    if (current?.operationId !== operationId) return null;
    const next = mutate(structuredClone(current));
    if (!next) return null;
    store.azureOperations.set(slotKey(record), structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit();
  const index = await entity(store, operationId);
  if (!index) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const slot = await entity(store, index.slotKey);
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
