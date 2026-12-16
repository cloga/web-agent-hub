'use strict';

const { isDeployed, allowDevDefaults } = require('./deploymentEnvironment');
const { MemoryStore } = require('./memoryStore');
const { AzureStorageStore } = require('./azureStorageStore');
const {
  MESSAGE_TABLE_CHUNK_CHARS, MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable, unpackMessagePayloadFromTable,
} = require('./tablePayload');
const {
  TABLES, BLOB_CONTAINER, MAX_ATTACHMENT_BYTES, MAX_DIRECT_ATTACHMENT_BYTES, MAX_HOST_PAYLOAD_CHARS,
  fitHostRecordToBudget, fitWorkOrderRecordToBudget, buildWorkOrderListSummary,
  sanitizeHostCapabilities, sanitizeHostProbes, pendingTurnDigest, wakeCheckpointGuard,
  ALLOWED_MIME_TYPES, EXTENSION_TO_MIME, sanitizeRelativePath, resolveAttachmentType,
  validateAttachmentMetadata, validateAttachmentBuffer, buildContentDisposition,
  normalizeBlobPublicBaseUrl, rewriteBlobPublicUrl, parseStorageConnectionString,
} = require('./storeShared');

let cachedStore = null;

function getStore(env = process.env) {
  const dev = allowDevDefaults(env);
  const conn = String(env.HUB_STORAGE_CONNECTION_STRING || '').trim();
  if (!conn && (isDeployed(env) || !(dev || env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT))) {
    throw new Error('HUB_STORAGE_CONNECTION_STRING is required outside explicit local development and tests.');
  }
  if (cachedStore && !(conn && cachedStore instanceof MemoryStore)) return cachedStore;
  const blobPublicBaseUrl = String(env.HUB_BLOB_PUBLIC_BASE_URL || '').trim();
  cachedStore = conn ? new AzureStorageStore(conn, { blobPublicBaseUrl }) : new MemoryStore();
  return cachedStore;
}

function resetStoreForTest(customStore = null) {
  cachedStore = customStore;
}

module.exports = {
  TABLES,
  BLOB_CONTAINER,
  MAX_ATTACHMENT_BYTES,
  MAX_DIRECT_ATTACHMENT_BYTES,
  MAX_HOST_PAYLOAD_CHARS,
  MESSAGE_TABLE_CHUNK_CHARS,
  MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable,
  unpackMessagePayloadFromTable,
  fitHostRecordToBudget,
  fitWorkOrderRecordToBudget,
  buildWorkOrderListSummary,
  sanitizeHostCapabilities,
  sanitizeHostProbes,
  pendingTurnDigest,
  wakeCheckpointGuard,
  ALLOWED_MIME_TYPES,
  EXTENSION_TO_MIME,
  sanitizeRelativePath,
  resolveAttachmentType,
  validateAttachmentMetadata,
  validateAttachmentBuffer,
  buildContentDisposition,
  normalizeBlobPublicBaseUrl,
  rewriteBlobPublicUrl,
  parseStorageConnectionString,
  MemoryStore,
  AzureStorageStore,
  getStore,
  resetStoreForTest,
};
