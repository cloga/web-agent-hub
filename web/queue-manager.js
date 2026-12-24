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

  function isQueueSnapshot(snapshot, sessionId) {
    return Boolean(sessionId && snapshot?.sessionId === sessionId && Array.isArray(snapshot.queuedTurns)
      && Number.isSafeInteger(snapshot.queueVersion));
  }

  function createServerQueue({ api, onSnapshot, uuid = () => globalThis.crypto.randomUUID() }) {
    const revisions = new Map();
    const pending = new Map();
    const lockToken = uuid();
    function accept(snapshot, sessionId = snapshot?.sessionId) {
      if (!isQueueSnapshot(snapshot, sessionId) || snapshot.queueVersion <= (revisions.get(sessionId) ?? -1)) return false;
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
    const appendSignature = (sessionId, { clientItemId, ...body }) => JSON.stringify([sessionId, body]);
    const pendingAppendId = (sessionId, body) => pending.get(appendSignature(sessionId, body));
    async function append(sessionId, body, send = (payload) => request(sessionId, 'POST', '', payload)) {
      const signature = appendSignature(sessionId, body);
      const clientItemId = body.clientItemId || pending.get(signature) || uuid();
      pending.delete(signature);
      pending.set(signature, clientItemId);
      while (pending.size > MAX_PENDING_SIGNATURES) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey === undefined) break;
        pending.delete(oldestKey);
      }
      try {
        const result = await send({ ...body, clientItemId });
        pending.delete(signature);
        return result;
      } catch (err) {
        if (isDeterministicClientError(err)) {
          pending.delete(signature);
        }
        throw err;
      }
    }
    const getRevision = (sessionId) => revisions.get(sessionId) ?? -1;
    async function recover(sessionId, action, { turnId = '' } = {}) {
      const payload = { action, ...(turnId ? { turnId } : {}) };
      return request(sessionId, 'POST', '', payload, 'recover');
    }
    return { accept, getRevision, request, append, pendingAppendId, recover, lockToken };
  }

  function formatQueuePausedReason(queuePaused) {
    if (!queuePaused || typeof queuePaused !== 'object') return '';
    if (queuePaused.reason === 'pre_start_retries_exhausted') {
      return '启动前自动重试已达上限，队列已暂停';
    }
    if (queuePaused.reason === 'orphan') {
      return '上一回合因宿主机中断未返回结果，队列已暂停';
    }
    if (queuePaused.reason === 'native_context') {
      return '需要重建上下文，队列已暂停';
    }
    return '上一回合中途中断，后续队列已暂停';
  }

  function upsertTurnErrorMessage(messages, incoming) {
    const list = Array.isArray(messages) ? messages.slice() : [];
    if (!incoming || typeof incoming !== 'object') return list;
    const normalized = {
      ...incoming,
      role: 'system',
      status: incoming.status || 'failed',
    };
    const turnId = String(normalized.turnId || '').trim();
    const messageId = String(normalized.messageId || '').trim();
    const matchIdx = list.findIndex((m) => {
      if (!m || m.role !== 'system') return false;
      if (messageId && m.messageId && m.messageId === messageId) return true;
      if (turnId && m.turnId && m.turnId === turnId) return true;
      return false;
    });
    if (matchIdx >= 0) {
      const prev = list[matchIdx];
      list[matchIdx] = {
        ...prev,
        ...normalized,
        messageId: normalized.messageId || prev.messageId || '',
        content: normalized.messageId ? normalized.content : (prev.messageId ? prev.content : normalized.content),
        recoveryMeta: normalized.recoveryMeta || prev.recoveryMeta || undefined,
      };
      return list;
    }
    list.push(normalized);
    return list;
  }

  function compactQuoteExcerpt(value) {
    if (typeof value !== 'string') return '';
    const text = value.slice(0, 4096)
      .replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gm, '')
      .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
      .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/gm, '')
      .replace(/!?\[([^\]\r\n]*)\]\([^\s)]*(?:\([^)]*\)[^\s)]*)?\)/g, '$1')
      .replace(/<\/?[a-z][^<>]*>/gi, ' ')
      .replace(/(`+|\*{1,3}|_{1,3}|~~)(\S(?:.*?\S)?)\1/g, '$2')
      .replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
    return text.length > 200 ? `${text.slice(0, 199).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
  }

  function summarizeQueuedTurn(item, resolveMessage) {
    const reply = item?.replyTo;
    let quote = null;
    if (reply) {
      const messageId = typeof reply.messageId === 'string' ? reply.messageId.trim() : '';
      const storedExcerpt = [reply.excerpt, reply.preview, reply.snippet].map(compactQuoteExcerpt).find(Boolean);
      const original = messageId && (!storedExcerpt || !reply.senderName) ? resolveMessage?.(messageId) : null;
      const sender = reply.senderName || original?.senderName || '引用消息';
      const excerpt = storedExcerpt || compactQuoteExcerpt(original?.snippet);
      quote = { messageId, text: `↩ ${sender}${excerpt ? `：${excerpt}` : ''}` };
    }
    const prompt = (item?.prompt || '').replace(/\s+/g, ' ').trim();
    const count = item?.attachments?.length || 0;
    const text = [prompt, count ? `（${count} 个附件）` : ''].filter(Boolean).join(' · ');
    return { quote, text, editAttachments: count ? `${count} 个附件（保持不变）` : '' };
  }

  function renderQuote(content, quote, jumpToMessage) {
    const existing = content.querySelector('.queue-item-quote');
    if (!quote) {
      existing?.remove();
      return;
    }
    if (existing?.title === quote.text && (existing.dataset.messageId || '') === quote.messageId) return;
    const chip = content.ownerDocument.createElement(quote.messageId ? 'button' : 'span');
    chip.className = 'queue-item-quote';
    chip.textContent = chip.title = quote.text;
    if (quote.messageId) {
      chip.type = 'button';
      chip.dataset.messageId = quote.messageId;
      chip.setAttribute('aria-label', `定位原消息：${quote.text}`);
      chip.addEventListener('click', () => jumpToMessage(quote.messageId));
    }
    if (existing) existing.replaceWith(chip);
    else content.prepend(chip);
  }

  return {
    moveQueuedTurn,
    editQueuedTurn,
    isQueueEditing,
    isQueueSnapshot,
    createServerQueue,
    compactQuoteExcerpt,
    summarizeQueuedTurn,
    renderQuote,
    formatQueuePausedReason,
    upsertTurnErrorMessage,
  };
});
