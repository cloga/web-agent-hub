'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const store = require('../src/lib/store');

test('store facade preserves the legacy CommonJS exports', () => {
  assert.deepEqual(Object.keys(store), [
    'TABLES', 'BLOB_CONTAINER', 'MAX_ATTACHMENT_BYTES', 'MAX_DIRECT_ATTACHMENT_BYTES', 'MAX_HOST_PAYLOAD_CHARS',
    'MESSAGE_TABLE_CHUNK_CHARS', 'MESSAGE_TABLE_MAX_CHUNKS', 'packMessagePayloadForTable', 'unpackMessagePayloadFromTable',
    'fitHostRecordToBudget', 'fitWorkOrderRecordToBudget', 'buildWorkOrderListSummary',
    'sanitizeHostCapabilities', 'sanitizeHostProbes', 'pendingTurnDigest', 'wakeCheckpointGuard',
    'ALLOWED_MIME_TYPES', 'EXTENSION_TO_MIME', 'sanitizeRelativePath', 'resolveAttachmentType',
    'validateAttachmentMetadata', 'validateAttachmentBuffer', 'buildContentDisposition',
    'normalizeBlobPublicBaseUrl', 'rewriteBlobPublicUrl', 'parseStorageConnectionString',
    'MemoryStore', 'AzureStorageStore', 'getStore', 'resetStoreForTest',
  ]);

  const { getStore, resetStoreForTest, ...reexports } = store;
  assert.equal(typeof getStore, 'function');
  assert.equal(typeof resetStoreForTest, 'function');
  const implementations = {
    ...require('../src/lib/storeShared'),
    ...require('../src/lib/tablePayload'),
    ...require('../src/lib/memoryStore'),
    ...require('../src/lib/azureStorageStore'),
  };
  for (const [name, value] of Object.entries(reexports)) {
    assert.ok(Object.hasOwn(implementations, name), `${name} must come from an implementation module`);
    assert.equal(value, implementations[name], `${name} must be re-exported unchanged`);
  }
});

test('store facade stays within its 300-line ratchet', () => {
  const source = readFileSync(require.resolve('../src/lib/store'), 'utf8');
  const lines = source.split(/\r?\n/).length - Number(source.endsWith('\n'));
  assert.ok(lines <= 300, `store.js has ${lines} lines; keep implementation code out of the facade`);
});
