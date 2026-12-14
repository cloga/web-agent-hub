'use strict';

// Azure Table Storage single String property limit is 64 KiB (32,768 UTF-16 code units).
// Keep each chunk safely below 32,768 chars, and offload ultra-large messages (> 336K chars) to Blob.
const MESSAGE_TABLE_CHUNK_CHARS = 28000;
const MESSAGE_TABLE_MAX_CHUNKS = 12;

function packMessagePayloadForTable(rawJson) {
  const text = String(rawJson || '');
  if (text.length <= MESSAGE_TABLE_CHUNK_CHARS) {
    return { mode: 'inline', fields: { payloadJson: text } };
  }

  const chunkCount = Math.ceil(text.length / MESSAGE_TABLE_CHUNK_CHARS);
  if (chunkCount <= MESSAGE_TABLE_MAX_CHUNKS) {
    const fields = { payloadJson: '', payloadChunkCount: chunkCount };
    for (let i = 0; i < chunkCount; i += 1) {
      fields[`payloadChunk${i}`] = text.slice(i * MESSAGE_TABLE_CHUNK_CHARS, (i + 1) * MESSAGE_TABLE_CHUNK_CHARS);
    }
    return { mode: 'chunked', fields };
  }
  return { mode: 'blob', fields: { payloadJson: '' } };
}

function packSessionPayloadForTable(session) {
  const packed = packMessagePayloadForTable(JSON.stringify(session));
  if (packed.mode === 'blob') throw new Error('Session metadata exceeds the bounded Table entity budget.');
  return packed.fields;
}

function unpackMessagePayloadFromTable(entity) {
  if (!entity || typeof entity !== 'object') return { mode: 'inline', json: '' };
  if (entity.payloadBlobKey) {
    return { mode: 'blob', blobKey: String(entity.payloadBlobKey) };
  }
  const chunkCount = Number(entity.payloadChunkCount || 0);
  if (Number.isInteger(chunkCount) && chunkCount > 0) {
    let combined = '';
    for (let i = 0; i < chunkCount; i += 1) {
      const part = entity[`payloadChunk${i}`];
      if (typeof part === 'string') combined += part;
    }
    return { mode: 'chunked', json: combined };
  }
  return { mode: 'inline', json: typeof entity.payloadJson === 'string' ? entity.payloadJson : '' };
}

module.exports = {
  MESSAGE_TABLE_CHUNK_CHARS,
  MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable,
  packSessionPayloadForTable,
  unpackMessagePayloadFromTable,
};
