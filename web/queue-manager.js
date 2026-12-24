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

  function parseEpochOrder(epoch) {
    if (typeof epoch !== 'string') return null;
    const match = /^(\d{10,})_/.exec(epoch);
    if (!match) return null;
    const n = Number(match[1]);
    return Number.isSafeInteger(n) ? n : null;
  }

  function createServerQueue({ api, onSnapshot, uuid = () => globalThis.crypto.randomUUID() }) {
    const revisions = new Map();
    const epochs = new Map();
    const retiredEpochs = new Map();
    const pendingResyncs = new Map();
    const conflictHandshakes = new Set();
    const pending = new Map();
    const lockToken = uuid();
    function retireEpoch(sessionId, epoch) {
      if (!sessionId || !epoch) return;
      let set = retiredEpochs.get(sessionId);
      if (!set) {
        set = new Set();
        retiredEpochs.set(sessionId, set);
      }
      set.add(epoch);
      while (set.size > 32) {
        set.delete(set.values().next().value);
      }
    }
    function trackResyncRequest(sessionId, resyncRequestId) {
      if (!sessionId || !resyncRequestId) return;
      let map = pendingResyncs.get(sessionId);
      if (!map) {
        map = new Map();
        pendingResyncs.set(sessionId, map);
      }
      map.set(resyncRequestId, epochs.get(sessionId) ?? null);
      while (map.size > 16) {
        map.delete(map.keys().next().value);
      }
    }
    function consumeCorrelatedResync(sessionId, snapshot) {
      if (snapshot?.resync !== true) return { authoritative: false, staleEpoch: false };
      const reqId = typeof snapshot.resyncRequestId === 'string' ? snapshot.resyncRequestId.trim() : '';
      if (!reqId) return { authoritative: false, staleEpoch: false };
      const map = pendingResyncs.get(sessionId);
      if (!map || !map.has(reqId)) return { authoritative: false, staleEpoch: false };
      const requestedEpoch = map.get(reqId);
      map.delete(reqId);
      if (map.size === 0) pendingResyncs.delete(sessionId);
      const currentEpoch = epochs.get(sessionId) ?? null;
      if (requestedEpoch !== currentEpoch) {
        return { authoritative: false, staleEpoch: true };
      }
      return { authoritative: true, staleEpoch: false };
    }
    function triggerEpochHandshake(sessionId) {
      if (!sessionId || conflictHandshakes.has(sessionId) || typeof api !== 'function') return;
      conflictHandshakes.add(sessionId);
      const resyncRequestId = uuid();
      Promise.resolve(request(sessionId, 'GET', '', undefined, '', { resyncRequestId }))
        .catch(() => {})
        .finally(() => { conflictHandshakes.delete(sessionId); });
    }
    function accept(snapshot, sessionId = snapshot?.sessionId, { allowEqual = false } = {}) {
      if (!isQueueSnapshot(snapshot, sessionId)) return false;
      const incomingEpoch = typeof snapshot.queueEpoch === 'string' && snapshot.queueEpoch ? snapshot.queueEpoch : null;
      const { authoritative: isAuthoritativeHandshake, staleEpoch: staleHandshakeEpoch } = consumeCorrelatedResync(sessionId, snapshot);
      const prevEpoch = epochs.get(sessionId) ?? null;
      const epochChanged = Boolean(incomingEpoch && prevEpoch !== incomingEpoch);
      if (!isAuthoritativeHandshake) {
        const retired = retiredEpochs.get(sessionId);
        if (incomingEpoch && retired && retired.has(incomingEpoch)) {
          return false;
        }
        if (staleHandshakeEpoch && epochChanged) {
          // A newer epoch was adopted while this handshake was in flight; never let a delayed
          // correlated response retire the current epoch — revalidate against the current epoch.
          triggerEpochHandshake(sessionId);
          return false;
        }
        if (epochChanged && prevEpoch) {
          const incomingOrder = parseEpochOrder(incomingEpoch);
          const prevOrder = parseEpochOrder(prevEpoch);
          if (incomingOrder !== null && prevOrder !== null
            && (incomingOrder < prevOrder || (incomingOrder === prevOrder && incomingEpoch < prevEpoch))) {
            // Do not permanently retire an unseen lower epoch (could be a host restart after clock rollback);
            // reject the unsolicited snapshot and run a correlated GET handshake to identify the live host.
            triggerEpochHandshake(sessionId);
            return false;
          }
        }
      }
      const prevRev = revisions.get(sessionId) ?? -1;
      const acceptEqual = Boolean(allowEqual || snapshot.resync === true || isAuthoritativeHandshake);
      if (!epochChanged && (acceptEqual ? snapshot.queueVersion < prevRev : snapshot.queueVersion <= prevRev)) {
        return false;
      }
      revisions.set(sessionId, snapshot.queueVersion);
      if (incomingEpoch) {
        if (prevEpoch && prevEpoch !== incomingEpoch) retireEpoch(sessionId, prevEpoch);
        const retired = retiredEpochs.get(sessionId);
        if (retired) retired.delete(incomingEpoch);
        epochs.set(sessionId, incomingEpoch);
      }
      onSnapshot(snapshot);
      return true;
    }
    async function request(sessionId, method = 'GET', itemId = '', body, action = '', query = null) {
      if (method === 'GET' && query && typeof query.resyncRequestId === 'string' && query.resyncRequestId.trim()) {
        trackResyncRequest(sessionId, query.resyncRequestId.trim());
      }
      const qs = query && typeof query === 'object' ? new URLSearchParams(query).toString() : '';
      const path = `/api/sessions/${encodeURIComponent(sessionId)}/queue`
        + (itemId ? `/${encodeURIComponent(itemId)}` : '') + (action ? `/${action}` : '')
        + (qs ? `?${qs}` : '');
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

  function createRelayOptimisticQueue({
    getQueuedTurns,
    setQueuedTurns,
    onChange,
    onSyncUncertain,
    requestResync,
    delayMs = 2500,
    maxPendingMs = 15000,
    now = () => Date.now(),
    uuid = () => (globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `resync_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  }) {
    const timers = new Map();
    const pendingClientIds = new Map();
    const seenIds = new Map();
    const pendingFallbacks = new Map();
    let enqueueSeq = 0;

    function rememberSeen(sessionId, id) {
      if (!sessionId || !id) return;
      let set = seenIds.get(sessionId);
      if (!set) {
        set = new Set();
        seenIds.set(sessionId, set);
      }
      set.delete(id);
      set.add(id);
      while (set.size > 64) {
        set.delete(set.values().next().value);
      }
    }

    function stopTimer(sessionId) {
      const timer = timers.get(sessionId);
      if (timer) {
        clearTimer(timer);
        timers.delete(sessionId);
      }
    }

    function clearResync(sessionId) {
      stopTimer(sessionId);
      pendingFallbacks.delete(sessionId);
    }

    function requestCorrelatedResync(sessionId) {
      if (!sessionId) return Promise.resolve(null);
      const resyncRequestId = uuid();
      pendingFallbacks.set(sessionId, { requestId: resyncRequestId, seq: enqueueSeq });
      return Promise.resolve(requestResync(sessionId, resyncRequestId));
    }

    function hasPending(sessionId) {
      return Boolean(pendingClientIds.get(sessionId)?.size);
    }

    function markExpiredUncertain(sessionId, { emitChange = false } = {}) {
      const pending = pendingClientIds.get(sessionId);
      if (!pending || pending.size === 0) return false;
      const t = now();
      const newlyUncertain = [];
      for (const entry of pending.values()) {
        if (!entry.unconfirmed && entry.deadline <= t) {
          entry.unconfirmed = true;
          entry.item = { ...entry.item, _relayUnconfirmed: true };
          newlyUncertain.push(entry.item);
        }
      }
      if (newlyUncertain.length === 0) return false;
      const uncertainById = new Map();
      for (const item of newlyUncertain) {
        if (item.clientItemId) uncertainById.set(item.clientItemId, item);
        if (item.id) uncertainById.set(item.id, item);
      }
      const current = getQueuedTurns() || [];
      let changed = false;
      const next = current.map((item) => {
        if (item.sessionId !== sessionId || !item._relayOptimistic) return item;
        const updated = uncertainById.get(item.clientItemId) || uncertainById.get(item.id);
        if (!updated) return item;
        changed = true;
        return updated;
      });
      if (changed) {
        setQueuedTurns(next);
        if (emitChange && typeof onChange === 'function') onChange(sessionId);
      }
      if (typeof onSyncUncertain === 'function') onSyncUncertain(sessionId, newlyUncertain);
      return true;
    }

    function earliestActiveDeadline(pending) {
      let min = Infinity;
      for (const entry of pending.values()) {
        if (!entry.unconfirmed && entry.deadline < min) min = entry.deadline;
      }
      return min;
    }

    function scheduleResync(sessionId) {
      if (!sessionId || timers.has(sessionId)) return;
      markExpiredUncertain(sessionId, { emitChange: true });
      const pending = pendingClientIds.get(sessionId);
      if (!pending || pending.size === 0) return;
      const nextDeadline = earliestActiveDeadline(pending);
      if (!Number.isFinite(nextDeadline)) {
        stopTimer(sessionId);
        return;
      }
      const waitMs = Math.min(delayMs, Math.max(0, nextDeadline - now()));
      const timer = setTimer(() => {
        timers.delete(sessionId);
        markExpiredUncertain(sessionId, { emitChange: true });
        const active = pendingClientIds.get(sessionId);
        if (!active || !Number.isFinite(earliestActiveDeadline(active))) {
          stopTimer(sessionId);
          return;
        }
        requestCorrelatedResync(sessionId).catch(() => {});
        scheduleResync(sessionId);
      }, waitMs);
      timers.set(sessionId, timer);
    }

    function reconcileSnapshot(snapshot) {
      const sessionId = snapshot?.sessionId;
      if (!sessionId) return;
      const turns = Array.isArray(snapshot.queuedTurns) ? snapshot.queuedTurns : [];
      const ackId = typeof snapshot.acknowledgedClientItemId === 'string' ? snapshot.acknowledgedClientItemId.trim() : '';
      if (ackId) rememberSeen(sessionId, ackId);
      for (const item of turns) {
        if (item?.clientItemId) rememberSeen(sessionId, item.clientItemId);
        if (item?.id) rememberSeen(sessionId, item.id);
      }
      const pending = pendingClientIds.get(sessionId);
      if (!pending || pending.size === 0) {
        clearResync(sessionId);
        return;
      }
      if (ackId) pending.delete(ackId);
      for (const item of turns) {
        if (item?.clientItemId) pending.delete(item.clientItemId);
        if (item?.id) pending.delete(item.id);
      }
      const resyncReqId = typeof snapshot.resyncRequestId === 'string' ? snapshot.resyncRequestId.trim() : '';
      const fb = pendingFallbacks.get(sessionId);
      if (snapshot.resync === true && fb && resyncReqId && resyncReqId === fb.requestId) {
        pendingFallbacks.delete(sessionId);
        for (const [key, entry] of pending.entries()) {
          if (entry.seq <= fb.seq) pending.delete(key);
        }
      }
      markExpiredUncertain(sessionId, { emitChange: false });
      const remaining = pendingClientIds.get(sessionId);
      if (!remaining || remaining.size === 0) {
        pendingClientIds.delete(sessionId);
        clearResync(sessionId);
      } else if (Number.isFinite(earliestActiveDeadline(remaining))) {
        scheduleResync(sessionId);
      } else {
        stopTimer(sessionId);
      }
    }

    function mergeSnapshotTurns(sessionId, serverTurns) {
      const base = Array.isArray(serverTurns) ? serverTurns : [];
      const pending = pendingClientIds.get(sessionId);
      if (!pending || pending.size === 0) return base;
      const present = new Set();
      for (const item of base) {
        if (item?.clientItemId) present.add(item.clientItemId);
        if (item?.id) present.add(item.id);
      }
      const extras = [];
      for (const [key, entry] of pending.entries()) {
        if (!present.has(key) && (!entry.item.id || !present.has(entry.item.id))) {
          extras.push(entry.item);
        }
      }
      return extras.length > 0 ? base.concat(extras) : base;
    }

    function applyEnqueue(sessionId, data, {
      clientItemId = '',
      prompt = '',
      attachments = [],
      subMode = '',
      model = null,
      executionMode = 'autopilot',
      replyTo = null,
    } = {}) {
      if (!sessionId || !data?.relayOnly || !data?.queued) return false;
      const itemId = String(data.itemId || '').trim();
      const correlationId = String(clientItemId || '').trim();
      const seen = seenIds.get(sessionId);
      if (seen && ((itemId && seen.has(itemId)) || (correlationId && seen.has(correlationId)))) {
        return false;
      }
      const current = getQueuedTurns() || [];
      const alreadyPresent = current.some((item) => item.sessionId === sessionId && (
        (itemId && item.id === itemId)
        || (correlationId && (item.clientItemId === correlationId || item.id === correlationId))
      ));
      if (alreadyPresent) return false;

      enqueueSeq += 1;
      const attachmentNames = Array.isArray(attachments)
        ? attachments.map((att) => att?.relativePath || att?.filename).filter(Boolean).slice(0, 5)
        : [];
      const optimisticItem = {
        id: itemId || correlationId || `relay_pending_${now()}`,
        ...(correlationId ? { clientItemId: correlationId } : {}),
        sessionId,
        prompt: String(prompt || '').trim(),
        createdAt: new Date(now()).toISOString(),
        ...(Array.isArray(attachments) && attachments.length > 0 ? {
          attachmentCount: attachments.length,
          attachmentNames,
        } : {}),
        ...(subMode ? { subMode } : {}),
        ...(model ? { model } : {}),
        executionMode,
        ...(replyTo ? { replyTo } : {}),
        _relayOptimistic: true,
      };
      const trackKey = correlationId || optimisticItem.id;
      let pending = pendingClientIds.get(sessionId);
      if (!pending) {
        pending = new Map();
        pendingClientIds.set(sessionId, pending);
      }
      pending.set(trackKey, { seq: enqueueSeq, deadline: now() + maxPendingMs, item: optimisticItem });
      setQueuedTurns(current.concat(optimisticItem));
      if (typeof onChange === 'function') onChange(sessionId);
      scheduleResync(sessionId);
      return true;
    }

    function clearAll() {
      for (const timer of timers.values()) clearTimer(timer);
      timers.clear();
      pendingClientIds.clear();
      seenIds.clear();
      pendingFallbacks.clear();
    }

    return { applyEnqueue, reconcileSnapshot, mergeSnapshotTurns, requestCorrelatedResync, hasPending, clearResync, clearAll };
  }

  function createAttachmentDraftStore() {
    const drafts = new Map();
    const generations = new Map();
    const activeUploads = new Map();
    let globalGen = 0;

    const keyOf = (sessionId) => sessionId || '__new__';
    const genOf = (key) => generations.get(key) || 0;

    function pruneIfIdleEmpty(key) {
      const list = drafts.get(key);
      if (list && list.length === 0 && !(activeUploads.get(key) > 0)) {
        drafts.delete(key);
      }
    }

    function get(sessionId) {
      const key = keyOf(sessionId);
      let list = drafts.get(key);
      if (!list) {
        list = [];
        drafts.set(key, list);
      }
      return list;
    }

    function stripInlineInPlace(list) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (!list[i] || list[i].inline) list.splice(i, 1);
      }
    }

    function switchSession(prevSessionId, nextSessionId) {
      const prevKey = keyOf(prevSessionId);
      const prevList = drafts.get(prevKey);
      if (prevList) {
        stripInlineInPlace(prevList);
        pruneIfIdleEmpty(prevKey);
      }
      const nextList = get(nextSessionId);
      stripInlineInPlace(nextList);
      return nextList;
    }

    function beginUpload(sessionId, placeholder) {
      const key = keyOf(sessionId);
      const capturedGlobal = globalGen;
      const capturedGen = genOf(key);
      const list = get(sessionId);
      list.push(placeholder);
      activeUploads.set(key, (activeUploads.get(key) || 0) + 1);
      let settled = false;
      const release = () => {
        if (settled) return false;
        settled = true;
        if (capturedGlobal !== globalGen || capturedGen !== genOf(key)) return false;
        const count = Math.max(0, (activeUploads.get(key) || 1) - 1);
        if (count > 0) activeUploads.set(key, count);
        else activeUploads.delete(key);
        return true;
      };
      return {
        isActive() {
          if (settled || capturedGlobal !== globalGen || capturedGen !== genOf(key)) return false;
          const current = drafts.get(key);
          return Boolean(current && current.includes(placeholder));
        },
        finish(uploaded) {
          if (!release()) return false;
          const current = drafts.get(key);
          if (!current) return false;
          const idx = current.indexOf(placeholder);
          if (idx >= 0) current[idx] = uploaded;
          pruneIfIdleEmpty(key);
          return idx >= 0;
        },
        fail() {
          if (!release()) return false;
          const current = drafts.get(key);
          if (!current) return false;
          const idx = current.indexOf(placeholder);
          if (idx >= 0) current.splice(idx, 1);
          pruneIfIdleEmpty(key);
          return idx >= 0;
        },
      };
    }

    function restore(sessionId, items) {
      const list = get(sessionId);
      if (list.length === 0 && Array.isArray(items) && items.length > 0) {
        list.push(...items);
      }
      return list;
    }

    function removeSent(sessionId, sentItems) {
      if (!Array.isArray(sentItems) || sentItems.length === 0) return;
      const key = keyOf(sessionId);
      const list = drafts.get(key);
      if (!list || list.length === 0) return;
      const sentRefs = new Set(sentItems);
      const sentIds = new Set(sentItems.map((a) => a && (a.attachmentId || a.blobKey)).filter(Boolean));
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        const id = item && (item.attachmentId || item.blobKey);
        if (sentRefs.has(item) || (id && sentIds.has(id))) {
          list.splice(i, 1);
        }
      }
      pruneIfIdleEmpty(key);
    }

    function invalidate(sessionId) {
      const key = keyOf(sessionId);
      generations.set(key, genOf(key) + 1);
      activeUploads.delete(key);
      drafts.delete(key);
    }

    function clearAll() {
      globalGen += 1;
      drafts.clear();
      generations.clear();
      activeUploads.clear();
    }

    return { get, switchSession, beginUpload, restore, removeSent, invalidate, clearAll };
  }

  function queueRecoveryFeedback(result, turnId, active) {
    const receipt = result.recoveryResult;
    if (!receipt) return turnId ? '这条消息的恢复状态已变更，请查看当前队列。' : '队列状态已更新。';
    if (receipt.alreadyResolved) {
      return `这条消息${receipt.resolvedAction === 'skipped' ? '已跳过' : '已续跑'}，无需再次操作。`;
    }
    if (receipt.resolvedAction === 'skipped') return '已跳过这条消息，后续队列可继续。';
    if (result.queuedTurns.some((item) => item.recoverOfTurnId === receipt.turnId)) {
      return active ? '续跑已加入队列，等待当前回合结束。' : '续跑已加入队列，等待宿主机接手。';
    }
    return '续跑请求已提交，留意消息区的新进展。';
  }

  function createQueueSyncController({
    getActiveSessionId,
    requestQueue,
    clearError,
    showError,
    formatNetworkError,
    isTransientError,
    delaysMs = [1500, 3000, 6000],
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  }) {
    const state = { sessionId: '', attempt: 0, timer: null, failed: false };

    function clear(sessionId = '') {
      if (sessionId && state.sessionId && state.sessionId !== sessionId) return;
      if (state.timer) {
        clearTimeoutImpl(state.timer);
        state.timer = null;
      }
      state.attempt = 0;
      state.failed = false;
      if (!sessionId || state.sessionId === sessionId) state.sessionId = '';
    }

    async function refresh(sessionId, { resetRetry = false } = {}) {
      if (!sessionId) return;
      if (resetRetry || state.sessionId !== sessionId) {
        if (state.timer) {
          clearTimeoutImpl(state.timer);
          state.timer = null;
        }
        state.sessionId = sessionId;
        state.attempt = 0;
      }
      try {
        await requestQueue(sessionId);
        clear(sessionId);
        if (getActiveSessionId() === sessionId) clearError();
      } catch (err) {
        if (getActiveSessionId() !== sessionId) {
          clear(sessionId);
          return;
        }
        state.sessionId = sessionId;
        state.failed = true;
        const friendly = formatNetworkError(err, '请稍后重试');
        showError(`同步队列失败：${friendly}`, { retrySessionId: sessionId });
        const canRetry = isTransientError(err)
          && state.attempt < delaysMs.length
          && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
          && (typeof navigator === 'undefined' || navigator.onLine !== false);
        if (canRetry) {
          const delayMs = delaysMs[state.attempt];
          state.attempt += 1;
          if (state.timer) clearTimeoutImpl(state.timer);
          state.timer = setTimeoutImpl(() => {
            state.timer = null;
            if (getActiveSessionId() === sessionId && state.failed) {
              refresh(sessionId);
            }
          }, delayMs);
        }
      }
    }

    return { state, clear, refresh };
  }

  return {
    moveQueuedTurn,
    editQueuedTurn,
    isQueueEditing,
    isQueueSnapshot,
    createServerQueue,
    createRelayOptimisticQueue,
    createAttachmentDraftStore,
    queueRecoveryFeedback,
    createQueueSyncController,
    compactQuoteExcerpt,
    summarizeQueuedTurn,
    renderQuote,
    formatQueuePausedReason,
    upsertTurnErrorMessage,
  };
});
