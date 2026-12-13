(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QueueManager = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  function moveQueuedTurn(queue, sessionId, itemId, targetIndex) {
    const items = queue.filter((item) => item.sessionId === sessionId);
    const index = items.findIndex((item) => item.id === itemId);
    if (index < 0) throw new RangeError('Queue item does not belong to this session.');
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= items.length) {
      throw new RangeError('Queue target index is out of range.');
    }
    const [item] = items.splice(index, 1);
    items.splice(targetIndex, 0, item);
    let next = 0;
    // Replace only this session's slots; other sessions keep even their absolute positions.
    return queue.map((entry) => entry.sessionId === sessionId ? items[next++] : entry);
  }

  function editQueuedTurn(queue, sessionId, itemId, prompt) {
    const item = queue.find((entry) => entry.sessionId === sessionId && entry.id === itemId);
    if (!item) throw new RangeError('Queue item does not belong to this session.');
    if (typeof prompt !== 'string') throw new TypeError('Queue text must be a string.');
    if (!prompt.trim() && !item.attachments?.length) {
      throw new RangeError('Enter a message or remove this queue item.');
    }
    return queue.map((entry) => entry === item ? { ...entry, prompt } : entry);
  }

  function isQueueEditing(queue, sessionId, editingItemId) {
    return Boolean(editingItemId && queue.some((item) =>
      item.sessionId === sessionId && item.id === editingItemId));
  }

  const MAX_PENDING_SIGNATURES = 64;

  function isDeterministicClientError(err) {
    const status = err && typeof err.status === 'number' ? err.status : NaN;
    return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
  }

  function createServerQueue({ api, onSnapshot, uuid = () => globalThis.crypto.randomUUID() }) {
    const revisions = new Map();
    const pending = new Map();
    const lockToken = uuid();
    function accept(snapshot, sessionId = snapshot?.sessionId) {
      if (!sessionId || snapshot?.sessionId !== sessionId || !Array.isArray(snapshot.queuedTurns)
        || !Number.isSafeInteger(snapshot.queueVersion)
        || snapshot.queueVersion <= (revisions.get(sessionId) ?? -1)) return false;
      revisions.set(sessionId, snapshot.queueVersion);
      onSnapshot(snapshot);
      return true;
    }
    async function request(sessionId, method = 'GET', itemId = '', body, action = '') {
      const path = `/api/sessions/${encodeURIComponent(sessionId)}/queue`
        + (itemId ? `/${encodeURIComponent(itemId)}` : '') + (action ? `/${action}` : '');
      const result = await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      accept(result, sessionId);
      return result;
    }
    async function append(sessionId, body) {
      const signature = JSON.stringify([sessionId, body]);
      const clientItemId = pending.get(signature) || uuid();
      pending.delete(signature);
      pending.set(signature, clientItemId);
      while (pending.size > MAX_PENDING_SIGNATURES) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey === undefined) break;
        pending.delete(oldestKey);
      }
      try {
        const result = await request(sessionId, 'POST', '', { ...body, clientItemId });
        pending.delete(signature);
        return result;
      } catch (err) {
        if (isDeterministicClientError(err)) {
          pending.delete(signature);
        }
        throw err;
      }
    }
    return { accept, request, append, lockToken };
  }

  function summarizeQueuedTurn(item) {
    if (!item) return '';
    const quote = item.replyTo ? `↩ ${item.replyTo.senderName || '引用消息'} · ` : '';
    const text = (item.prompt || '').replace(/\s+/g, ' ').trim();
    const attachments = item.attachments?.length || 0;
    return `${quote}${text}${attachments ? `${text ? ' · ' : ''}（${attachments} 个附件）` : ''}`;
  }

  return { moveQueuedTurn, editQueuedTurn, isQueueEditing, createServerQueue, summarizeQueuedTurn };
});
