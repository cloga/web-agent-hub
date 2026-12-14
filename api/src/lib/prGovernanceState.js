'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { json } = require('node:stream/consumers');

const memory = new WeakMap();

function repositoryState(store, repo) {
  if (!store.blobContainer) {
    if (!memory.has(store)) memory.set(store, new Map());
    const state = memory.get(store);
    return {
      async load() { return structuredClone(state.get(repo) || { tag: null, value: null }); },
      async save(value, tag) {
        if ((state.get(repo)?.tag || null) !== tag) return null;
        const next = randomUUID();
        state.set(repo, { tag: next, value: structuredClone(value) });
        return next;
      },
    };
  }
  const key = createHash('sha256').update(repo).digest('hex');
  const blob = store.blobContainer.getBlockBlobClient(`pr-governance/${key}.json`);
  return {
    async load() {
      await store._ensureInit();
      try {
        const result = await blob.download();
        if (!result.etag || result.etag === '*' || !result.readableStreamBody) throw new Error('Invalid PR snapshot response.');
        return { tag: result.etag, value: await json(result.readableStreamBody) };
      } catch (error) {
        if (error.statusCode === 404 && error.code === 'BlobNotFound') return { tag: null, value: null };
        throw error;
      }
    },
    async save(value, tag) {
      try {
        const result = await blob.uploadData(Buffer.from(JSON.stringify(value)), {
          conditions: tag ? { ifMatch: tag } : { ifNoneMatch: '*' },
        });
        if (!result.etag || result.etag === '*') throw new Error('Missing PR snapshot ETag.');
        return result.etag;
      } catch (error) {
        if (error.statusCode === 412 || (!tag && error.statusCode === 409 && error.code === 'BlobAlreadyExists')) return null;
        throw error;
      }
    },
  };
}

module.exports = { repositoryState };
