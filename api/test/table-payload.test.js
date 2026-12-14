'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const store = require('../src/lib/store');

test('the extracted Table codec preserves the store facade and reads existing entity shapes', () => {
  const codec = require('../src/lib/tablePayload');
  for (const key of ['MESSAGE_TABLE_CHUNK_CHARS', 'MESSAGE_TABLE_MAX_CHUNKS',
    'packMessagePayloadForTable', 'unpackMessagePayloadFromTable']) {
    assert.equal(store[key], codec[key]);
  }

  assert.deepEqual(codec.unpackMessagePayloadFromTable({ payloadJson: '{"content":"legacy 中"}' }),
    { mode: 'inline', json: '{"content":"legacy 中"}' });
  assert.deepEqual(codec.unpackMessagePayloadFromTable({
    payloadJson: '', payloadChunkCount: '3', payloadChunk0: '{"content":"', payloadChunk2: '中"}',
  }), { mode: 'chunked', json: '{"content":"中"}' });
  assert.deepEqual(codec.unpackMessagePayloadFromTable({
    payloadBlobKey: 'messages/example/message.json', payloadChunkCount: 1, payloadChunk0: 'stale',
  }), { mode: 'blob', blobKey: 'messages/example/message.json' });

  const size = codec.MESSAGE_TABLE_CHUNK_CHARS;
  const json = JSON.stringify({ content: 'x'.repeat(size - 13) + '🙂' });
  const packed = codec.packMessagePayloadForTable(json);
  assert.equal(packed.fields.payloadChunk0.length, size);
  assert.equal(packed.fields.payloadChunk0.at(-1), '🙂'[0]);
  assert.equal(codec.unpackMessagePayloadFromTable(packed.fields).json, json);
  assert.throws(() => codec.packSessionPayloadForTable({ title: 'x'.repeat(size * codec.MESSAGE_TABLE_MAX_CHUNKS) }),
    /Session metadata exceeds the bounded Table entity budget/);
});
