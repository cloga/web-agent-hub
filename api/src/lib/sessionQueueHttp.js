'use strict';

const { QueueError } = require('./sessionQueueState');
const { prepareAdaptiveTurn } = require('./adaptiveModelEscalation');

async function readQueueBody(request, optional = false) {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid object');
    return request.method === 'POST' ? prepareAdaptiveTurn(body) : body;
  } catch { if (optional && !request.body) return {}; throw new QueueError(400, 'Invalid JSON body.'); }
}

function isQueueCollapseToggle(method, itemId, body) {
  return method === 'PATCH' && !itemId && typeof body?.queueCollapsed === 'boolean';
}

function queueErrorResponse(error, { method = '', isCollapseToggle = false } = {}) {
  if (!(error instanceof QueueError)) console.error('[session.queue] Operation failed.', error.message);
  if (error instanceof QueueError) {
    return {
      status: error.status,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { error: error.message, ...(error.code ? { code: error.code } : {}) },
    };
  }
  const isConflict = /Concurrent session update conflict exceeded retries/i.test(String(error?.message || ''));
  let message;
  if (method === 'POST') {
    message = 'Queue operation could not complete; refresh and retry with the same clientItemId.';
  } else if (isCollapseToggle) {
    message = isConflict
      ? 'Queue is busy updating; collapse state was not synced yet.'
      : 'Queue collapse state could not be saved right now; please retry.';
  } else {
    message = isConflict
      ? 'Queue is busy updating; please retry.'
      : 'Queue operation could not complete right now; refresh and retry.';
  }
  return {
    status: 503,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { error: message, ...(isConflict ? { code: 'QUEUE_BUSY' } : {}) },
  };
}

module.exports = {
  isQueueCollapseToggle,
  queueErrorResponse,
  readQueueBody,
};
