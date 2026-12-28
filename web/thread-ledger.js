(function (root) {
  'use strict';

  const MAX_LEDGER_ENTRIES = 1000;
  const DEFAULT_VANISH_WINDOW_MS = 10 * 60 * 1000;

  function setBounded(map, key, value, limit) {
    if (!key) return;
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function messageIdOf(message) {
    if (!message || typeof message !== 'object') return '';
    return String(message.messageId || message.id || '');
  }

  function claimKeyOf(message) {
    if (!message || typeof message !== 'object') return '';
    return String(message.optimisticId || message.clientMessageId || '');
  }

  function sendKey(message) {
    if (!message || typeof message !== 'object') return '';
    return String(
      message.optimisticId
      || message.clientMessageId
      || message.messageId
      || message.id
      || '',
    );
  }

  function isTurnTransition(event) {
    if (!event || typeof event !== 'object') return false;
    if (event.reason === 'reset') return false;
    if (event.payload && typeof event.payload === 'object' && event.payload.reason === 'reset') return false;
    return true;
  }

  function decideSnapshotApplication({
    isGenuineFetch = false,
    hasLiveState = false,
    isNewChatHandshake = false,
  } = {}) {
    if (isNewChatHandshake) return 'block';
    if (isGenuineFetch) return 'reconcile';
    if (hasLiveState) return 'cache-metadata';
    return 'reconcile';
  }

  function defaultIsSameMessage(a, b) {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const idA = messageIdOf(a);
    const idB = messageIdOf(b);
    if (idA && idB && idA === idB) return true;
    const claimA = claimKeyOf(a);
    const claimB = claimKeyOf(b);
    if (claimA && claimB && claimA === claimB) return true;
    if (claimA && idB && claimA === idB) return true;
    if (claimB && idA && claimB === idA) return true;
    const keyA = sendKey(a);
    const keyB = sendKey(b);
    return Boolean(keyA && keyB && keyA === keyB);
  }

  function matchesRowInList(list, candidate, isSame) {
    if (!Array.isArray(list) || !candidate) return -1;
    const candId = messageIdOf(candidate);
    const candClaim = claimKeyOf(candidate);
    const candSend = sendKey(candidate);
    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      if (!row) continue;
      if (row === candidate) return i;
      const rowId = messageIdOf(row);
      const rowClaim = claimKeyOf(row);
      if (candId && rowId && candId === rowId) return i;
      if (candClaim && rowClaim && candClaim === rowClaim) return i;
      if (candClaim && rowId && candClaim === rowId) return i;
      if (rowClaim && candId && rowClaim === candId) return i;
      if (candSend && sendKey(row) === candSend) return i;
      if (typeof isSame === 'function' && isSame(row, candidate)) return i;
    }
    return -1;
  }

  function mergeHeldMessage(nextMessages, heldMessage, prevMessages, { isSameMessage = defaultIsSameMessage } = {}) {
    const next = Array.isArray(nextMessages) ? nextMessages.slice() : [];
    if (!heldMessage || typeof heldMessage !== 'object') return next;
    if (matchesRowInList(next, heldMessage, isSameMessage) >= 0) return next;

    const prev = Array.isArray(prevMessages) ? prevMessages : [];
    let prevIdx = prev.indexOf(heldMessage);
    if (prevIdx < 0) prevIdx = matchesRowInList(prev, heldMessage, isSameMessage);

    if (prevIdx >= 0) {
      for (let j = prevIdx + 1; j < prev.length; j += 1) {
        const afterIdx = matchesRowInList(next, prev[j], isSameMessage);
        if (afterIdx >= 0) {
          next.splice(afterIdx, 0, heldMessage);
          return next;
        }
      }
      for (let j = prevIdx - 1; j >= 0; j -= 1) {
        const beforeIdx = matchesRowInList(next, prev[j], isSameMessage);
        if (beforeIdx >= 0) {
          next.splice(beforeIdx + 1, 0, heldMessage);
          return next;
        }
      }
    }

    next.push(heldMessage);
    return next;
  }

  function createThreadLedger({ maxEntries = MAX_LEDGER_ENTRIES } = {}) {
    const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_LEDGER_ENTRIES;
    const liveWrites = new Map();
    const tombstones = new Map();
    const pathDropped = new Map();
    const pendingReplacement = new Map();

    function markLiveWrite(messageId, nowMs = Date.now()) {
      const id = String(messageId || '');
      if (!id) return;
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      const prev = liveWrites.get(id) || 0;
      setBounded(liveWrites, id, Math.max(prev, ts), limit);
    }

    function getLiveWriteTime(messageId) {
      const id = String(messageId || '');
      if (!id) return 0;
      return liveWrites.get(id) || 0;
    }

    function addTombstone(messageId, nowMs = Date.now()) {
      const id = String(messageId || '');
      if (!id) return;
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      setBounded(tombstones, id, ts, limit);
    }

    function isTombstoned(messageId) {
      const id = String(messageId || '');
      return Boolean(id && tombstones.has(id));
    }

    function markPathDropped(messageId, nowMs = Date.now()) {
      const id = String(messageId || '');
      if (!id) return;
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      setBounded(pathDropped, id, ts, limit);
    }

    function isPathDropped(messageId) {
      const id = String(messageId || '');
      return Boolean(id && pathDropped.has(id));
    }

    function markPendingReplacement(messageId, nowMs = Date.now()) {
      const id = String(messageId || '');
      if (!id) return;
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      setBounded(pendingReplacement, id, ts, limit);
    }

    function clearPendingReplacement(messageId) {
      const id = String(messageId || '');
      if (!id) return;
      pendingReplacement.delete(id);
    }

    function isPendingReplacement(messageId) {
      const id = String(messageId || '');
      return Boolean(id && pendingReplacement.has(id));
    }

    function resetLedgerForTests() {
      liveWrites.clear();
      tombstones.clear();
      pathDropped.clear();
      pendingReplacement.clear();
    }

    function liveWriteTimeForMessage(message) {
      if (!message || typeof message !== 'object') return 0;
      const id = messageIdOf(message);
      const claim = claimKeyOf(message);
      const key = sendKey(message);
      return Math.max(
        getLiveWriteTime(id),
        getLiveWriteTime(claim),
        getLiveWriteTime(key),
      );
    }

    function isMessageTombstoned(message) {
      if (!message || typeof message !== 'object') return false;
      const id = messageIdOf(message);
      const claim = claimKeyOf(message);
      return isTombstoned(id) || isTombstoned(claim);
    }

    function reconcileSnapshot(prevMessages, snapshotMessages, requestedAt, {
      isSameMessage = defaultIsSameMessage,
      mergeFields = null,
      nowMs = Date.now(),
    } = {}) {
      const prev = Array.isArray(prevMessages) ? prevMessages : [];
      const snap = Array.isArray(snapshotMessages) ? snapshotMessages : [];
      const reqAt = Number.isFinite(Number(requestedAt)) ? Number(requestedAt) : 0;
      const same = typeof isSameMessage === 'function' ? isSameMessage : defaultIsSameMessage;
      const merge = typeof mergeFields === 'function'
        ? mergeFields
        : ((target, source) => ({ ...source, ...target }));

      const matchedPrevIndices = new Set();
      let next = [];

      function findMatchingPrevIndex(snapRow) {
        const sId = messageIdOf(snapRow);
        const sClaim = claimKeyOf(snapRow);
        // Priority 1: exact messageId match
        if (sId) {
          for (let i = 0; i < prev.length; i += 1) {
            if (matchedPrevIndices.has(i)) continue;
            if (messageIdOf(prev[i]) === sId) return i;
          }
        }
        // Priority 2: optimisticId / clientMessageId claim match
        if (sClaim) {
          for (let i = 0; i < prev.length; i += 1) {
            if (matchedPrevIndices.has(i)) continue;
            const p = prev[i];
            if (claimKeyOf(p) === sClaim || messageIdOf(p) === sClaim) return i;
          }
        }
        // Priority 3: caller-supplied equivalence
        for (let i = 0; i < prev.length; i += 1) {
          if (matchedPrevIndices.has(i)) continue;
          if (same(prev[i], snapRow)) return i;
        }
        return -1;
      }

      for (const s of snap) {
        if (!s || typeof s !== 'object') continue;
        if (isMessageTombstoned(s)) continue;
        const prevIdx = findMatchingPrevIndex(s);
        if (prevIdx >= 0) {
          matchedPrevIndices.add(prevIdx);
          const p = prev[prevIdx];
          if (isMessageTombstoned(p)) continue;
          const liveAt = Math.max(liveWriteTimeForMessage(p), liveWriteTimeForMessage(s));
          if (!p._optimistic && liveAt > reqAt) {
            next.push(merge(p, s));
          } else {
            let adopted = merge(s, p);
            if (p._optimistic && !s._optimistic) {
              const pOpt = claimKeyOf(p) || messageIdOf(p);
              if (adopted._optimistic || (pOpt && !claimKeyOf(adopted))) {
                adopted = { ...adopted, ...(pOpt && !claimKeyOf(adopted) ? { optimisticId: pOpt } : {}) };
                delete adopted._optimistic;
              }
            }
            const pId = messageIdOf(p);
            const adoptedId = messageIdOf(adopted);
            if (pId && adoptedId && pId !== adoptedId) {
              markPathDropped(pId, nowMs);
            }
            next.push(adopted);
          }
        } else {
          next.push(s);
        }
      }

      const dropped = [];
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        if (matchedPrevIndices.has(i)) continue;
        const p = prev[i];
        if (!p || typeof p !== 'object') continue;
        if (isMessageTombstoned(p)) continue;

        if (p._optimistic) {
          const claimed = matchesRowInList(next, p, same) >= 0;
          if (!claimed) {
            next = mergeHeldMessage(next, p, prev, { isSameMessage: same });
          }
          continue;
        }

        const liveAt = liveWriteTimeForMessage(p);
        if (liveAt > reqAt) {
          next = mergeHeldMessage(next, p, prev, { isSameMessage: same });
        } else {
          const pId = messageIdOf(p);
          if (pId) markPathDropped(pId, nowMs);
          dropped.push(p);
        }
      }

      dropped.reverse();
      return { messages: next, dropped };
    }

    function findIllegitimatelyLostMessages(prevMessages, nextMessages, {
      nowMs = Date.now(),
      windowMs = DEFAULT_VANISH_WINDOW_MS,
      isSameMessage = defaultIsSameMessage,
    } = {}) {
      const prev = Array.isArray(prevMessages) ? prevMessages : [];
      const next = Array.isArray(nextMessages) ? nextMessages : [];
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      const win = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
        ? Number(windowMs)
        : DEFAULT_VANISH_WINDOW_MS;

      const lost = [];
      for (const p of prev) {
        if (!p || typeof p !== 'object') continue;
        if (p._optimistic || p._provisionalFinal) continue;
        const id = messageIdOf(p);
        if (!id) continue;
        if (matchesRowInList(next, p, isSameMessage) >= 0) continue;
        if (isMessageTombstoned(p)) continue;
        if (isPathDropped(id) || isPendingReplacement(id)) continue;
        const liveAt = liveWriteTimeForMessage(p);
        if (liveAt <= 0) continue;
        if ((t - liveAt) > win) continue;
        lost.push(p);
      }
      return lost;
    }

    function restoreLostMessages(nextMessages, lost, prevMessages, { isSameMessage = defaultIsSameMessage } = {}) {
      let restored = Array.isArray(nextMessages) ? nextMessages.slice() : [];
      if (!Array.isArray(lost) || lost.length === 0) return restored;
      const prev = Array.isArray(prevMessages) ? prevMessages : [];
      const ordered = lost.slice().sort((a, b) => {
        const idxA = prev.indexOf(a);
        const idxB = prev.indexOf(b);
        return idxB - idxA;
      });
      for (const msg of ordered) {
        restored = mergeHeldMessage(restored, msg, prev, { isSameMessage });
      }
      return restored;
    }

    function markMessageLiveWrite(message, nowMs = Date.now()) {
      if (!message || typeof message !== 'object') return;
      const id = messageIdOf(message);
      if (id) markLiveWrite(id, nowMs);
      const key = sendKey(message);
      if (key && key !== id) markLiveWrite(key, nowMs);
    }

    function chooseRecencyMerged(previous, message, requestedAt, mergeFields) {
      const merge = typeof mergeFields === 'function' ? mergeFields : ((target, source) => ({ ...source, ...target }));
      const reqAt = Number.isFinite(Number(requestedAt)) ? Number(requestedAt) : 0;
      if (reqAt > 0 && previous && !previous._optimistic && liveWriteTimeForMessage(previous) > reqAt) {
        return merge(previous, message);
      }
      return merge(message, previous);
    }

    function guardSameSessionTransition(prevMessages, nextMessages, sessionId, options = {}) {
      const lost = findIllegitimatelyLostMessages(prevMessages, nextMessages, options);
      if (lost.length > 0) {
        if (typeof console !== 'undefined' && typeof console.error === 'function') {
          console.error('[ThreadLedger:VanishGuard]', { sessionId, count: lost.length, ids: lost.map((m) => messageIdOf(m)) });
        }
        return restoreLostMessages(nextMessages, lost, prevMessages, options);
      }
      return nextMessages;
    }

    function mergeMessages(existing, incoming, {
      preferExistingWhenShorter = false,
      requestedAt = 0,
      sessionId = '',
      isSameMessage = defaultIsSameMessage,
      mergeFields = null,
      getTimestampMs = null,
      findTailOverlap = null,
    } = {}) {
      const prev = Array.isArray(existing) ? existing : [];
      const next = Array.isArray(incoming) ? incoming : [];
      const merge = typeof mergeFields === 'function' ? mergeFields : ((target, source) => ({ ...source, ...target }));
      if (preferExistingWhenShorter && prev.length > next.length) {
        const merged = prev.slice();
        const tsOf = typeof getTimestampMs === 'function' ? getTimestampMs : (() => 0);
        const latestPrevTs = merged.reduce((max, item) => Math.max(max, tsOf(item)), 0);
        for (const m of next) {
          const idx = merged.findIndex((p) => isSameMessage(p, m));
          if (idx >= 0) {
            merged[idx] = merged[idx]._optimistic ? m : merge(merged[idx], m);
          } else {
            const msgTs = tsOf(m);
            if (!latestPrevTs || !msgTs || msgTs >= latestPrevTs - 5000) {
              const overlap = typeof findTailOverlap === 'function' ? findTailOverlap(merged, m) : { covered: false, replaceIndex: -1 };
              if (overlap.covered) {
                if (overlap.replaceIndex >= 0) merged[overlap.replaceIndex] = merge(m, merged[overlap.replaceIndex]);
              } else {
                merged.push(m);
              }
            }
          }
        }
        return merged;
      }
      return reconcileSnapshot(prev, next, requestedAt, { sessionId, isSameMessage, mergeFields: merge }).messages;
    }

    return {
      MAX_LEDGER_ENTRIES: limit,
      markLiveWrite,
      markMessageLiveWrite,
      getLiveWriteTime,
      addTombstone,
      isTombstoned,
      markPathDropped,
      isPathDropped,
      markPendingReplacement,
      clearPendingReplacement,
      isPendingReplacement,
      resetLedgerForTests,
      sendKey,
      isTurnTransition,
      mergeHeldMessage,
      reconcileSnapshot,
      mergeMessages,
      chooseRecencyMerged,
      guardSameSessionTransition,
      decideSnapshotApplication,
      findIllegitimatelyLostMessages,
      restoreLostMessages,
    };
  }

  const defaultLedger = createThreadLedger();
  const api = {
    ...defaultLedger,
    createThreadLedger,
  };

  if (root && typeof root === 'object') {
    root.HubThreadLedger = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
