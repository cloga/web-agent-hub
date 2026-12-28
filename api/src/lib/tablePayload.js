'use strict';

const crypto = require('node:crypto');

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

function safeBlobSegment(raw) {
  return String(raw || 'row').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'row';
}

async function prepareJsonRowPayload(rowKeyObj, value, blobContainer) {
  const raw = JSON.stringify(value);
  const packed = packMessagePayloadForTable(raw);
  if (packed.mode !== 'blob') {
    return { fields: packed.fields, cleanupBlob: async () => {} };
  }
  if (!blobContainer) {
    throw new Error('JSON row payload exceeds the bounded Table entity budget and no Blob container is configured.');
  }
  const blobKey = `json-rows/${safeBlobSegment(rowKeyObj?.partitionKey)}/${safeBlobSegment(rowKeyObj?.rowKey)}/${crypto.randomUUID()}.json`;
  await blobContainer.getBlockBlobClient(blobKey).uploadData(Buffer.from(raw, 'utf8'), {
    blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
  });
  return {
    fields: { ...packed.fields, payloadBlobKey: blobKey },
    cleanupBlob: async () => { await blobContainer.getBlockBlobClient(blobKey).deleteIfExists().catch(() => {}); },
  };
}

async function readJsonRowPayload(entity, blobContainer, label = 'JSON row') {
  const unpacked = unpackMessagePayloadFromTable(entity);
  if (unpacked.mode === 'blob' && unpacked.blobKey) {
    if (!blobContainer) {
      throw new Error(`${label} payload is stored in Blob Storage, but no Blob container is configured.`);
    }
    try {
      const buf = await blobContainer.getBlockBlobClient(unpacked.blobKey).downloadToBuffer();
      return buf.toString('utf8');
    } catch (error) {
      if (error?.statusCode === 404) {
        throw new Error(`${label} blob payload is missing (${unpacked.blobKey}).`);
      }
      throw error;
    }
  }
  return unpacked.json;
}

async function saveJsonRowEntity(table, rowKeyObj, expectedEtag, value, blobContainer) {
  const conflictStatus = expectedEtag === undefined ? 409 : 412;
  const { fields, cleanupBlob } = await prepareJsonRowPayload(rowKeyObj, value, blobContainer);
  const row = { ...rowKeyObj, ...fields };
  const blobKey = fields.payloadBlobKey || '';
  try {
    if (expectedEtag === undefined) await table.createEntity(row);
    else await table.updateEntity(row, 'Replace', { etag: expectedEtag });
    return true;
  } catch (error) {
    const status = error?.statusCode;
    if (!blobKey) {
      if (status === conflictStatus) return false;
      throw error;
    }
    if (status === 400 || status === 413 || (expectedEtag !== undefined && status === 404)) {
      await cleanupBlob();
      throw error;
    }
    if (status === 409 || status === 412) {
      // TableClient's retry policy can turn a lost response after a committed write into 409/412.
      // Read back the live row before ever deleting the candidate Blob.
      let current = null;
      let readOk = false;
      try {
        current = await table.getEntity(rowKeyObj.partitionKey, rowKeyObj.rowKey);
        readOk = true;
      } catch (readErr) {
        if (readErr?.statusCode === 404) readOk = true;
      }
      if (readOk && current?.payloadBlobKey === blobKey) return true;
      if (readOk) await cleanupBlob();
      if (status === conflictStatus) return false;
      throw error;
    }
    throw error;
  }
}

module.exports = {
  MESSAGE_TABLE_CHUNK_CHARS,
  MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable,
  packSessionPayloadForTable,
  unpackMessagePayloadFromTable,
  prepareJsonRowPayload,
  readJsonRowPayload,
  saveJsonRowEntity,
};
