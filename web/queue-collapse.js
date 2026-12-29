(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HubQueueCollapse = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  function buildItemSignature(turns) {
    return (Array.isArray(turns) ? turns : []).map((item) => String(item?.id || '')).join(',');
  }

  function resolveSnapshotCollapsed(state, sessionId, snapshot, { nextPaused = null, mergedTurns = [] } = {}) {
    const pending = state?.pendingQueueCollapse?.get(sessionId);
    if (!pending) return { collapsed: Boolean(snapshot?.queueCollapsed), superseded: false };
    const incomingSig = buildItemSignature(mergedTurns);
    const superseded = Boolean(nextPaused) || incomingSig !== pending.baseItemSig;
    if (superseded) {
      state.pendingQueueCollapse.delete(sessionId);
      return { collapsed: Boolean(snapshot?.queueCollapsed), superseded: true };
    }
    return { collapsed: pending.desired, superseded: false };
  }

  function toggle({
    state,
    sessionId,
    queueRequest,
    renderQueueBanner,
    isTransientNetworkError,
    showMsgActionToast,
    retryDelayMs = 400,
    setTimeoutImpl = setTimeout,
  }) {
    if (!state || !sessionId) return Promise.resolve();
    const prevCollapsed = Boolean(state.queueCollapsed);
    const nextCollapsed = !prevCollapsed;
    state.pendingQueueCollapse ||= new Map();
    state.queueCollapseInFlight ||= new Map();
    const prevPending = state.pendingQueueCollapse.get(sessionId);
    const seq = (state.queueCollapseSeq || 0) + 1;
    state.queueCollapseSeq = seq;
    const baseItemSig = buildItemSignature(
      (state.queuedTurns || []).filter((item) => item.sessionId === sessionId),
    );
    const originCollapsed = prevPending ? prevPending.originCollapsed : prevCollapsed;
    const chainId = prevPending ? prevPending.chainId : seq;
    state.pendingQueueCollapse.set(sessionId, {
      seq,
      chainId,
      desired: nextCollapsed,
      originCollapsed,
      baseItemSig,
    });
    if (state.activeSessionId === sessionId) {
      state.queueCollapsed = nextCollapsed;
      renderQueueBanner();
    }
    const existing = state.queueCollapseInFlight.get(sessionId);
    if (existing) return existing;

    const isRetryable = (err) => (typeof isTransientNetworkError === 'function' && isTransientNetworkError(err))
      || Number(err?.status || err?.statusCode || 0) >= 500;

    const syncPromise = (async () => {
      while (true) {
        const current = state.pendingQueueCollapse.get(sessionId);
        if (!current) return;
        const { seq: sentSeq, chainId: sentChainId, desired: sentDesired } = current;
        let synced = false;
        let lastRes = null;
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            lastRes = await queueRequest(sessionId, 'PATCH', '', { queueCollapsed: sentDesired });
            synced = true;
            break;
          } catch (err) {
            lastError = err;
            const latest = state.pendingQueueCollapse.get(sessionId);
            if (!latest) return;
            if (latest.seq !== sentSeq) break;
            if (attempt === 0 && isRetryable(err)) {
              await new Promise((resolve) => setTimeoutImpl(resolve, retryDelayMs));
              const afterWait = state.pendingQueueCollapse.get(sessionId);
              if (!afterWait) return;
              if (afterWait.seq !== sentSeq) break;
              continue;
            }
            break;
          }
        }

        const latest = state.pendingQueueCollapse.get(sessionId);
        if (!latest) return;
        if (latest.seq !== sentSeq) {
          const sameChain = latest.chainId === sentChainId;
          if (synced && sameChain && latest.desired === sentDesired) {
            state.pendingQueueCollapse.delete(sessionId);
            if (state.activeSessionId === sessionId) {
              if (lastRes?.relayOnly && lastRes?.accepted) {
                state.queueCollapsed = sentDesired;
                renderQueueBanner();
              } else if (lastRes && typeof lastRes.queueCollapsed === 'boolean' && state.queueCollapsed !== Boolean(lastRes.queueCollapsed)) {
                state.queueCollapsed = Boolean(lastRes.queueCollapsed);
                renderQueueBanner();
              }
            }
            return;
          }
          if (synced && sameChain) latest.originCollapsed = sentDesired;
          continue;
        }

        state.pendingQueueCollapse.delete(sessionId);
        if (synced) {
          if (state.activeSessionId === sessionId) {
            if (lastRes?.relayOnly && lastRes?.accepted) {
              state.queueCollapsed = sentDesired;
              renderQueueBanner();
            } else if (lastRes && typeof lastRes.queueCollapsed === 'boolean' && state.queueCollapsed !== Boolean(lastRes.queueCollapsed)) {
              state.queueCollapsed = Boolean(lastRes.queueCollapsed);
              renderQueueBanner();
            }
          }
          return;
        }
        if (isRetryable(lastError)) {
          if (state.activeSessionId === sessionId && typeof showMsgActionToast === 'function') {
            showMsgActionToast(sentDesired
              ? '已本地收起队列，暂未同步到云端'
              : '已本地展开队列，暂未同步到云端', 2600);
          }
          return;
        }
        if (state.activeSessionId === sessionId) {
          state.queueCollapsed = latest.originCollapsed;
          renderQueueBanner();
          if (typeof showMsgActionToast === 'function') {
            showMsgActionToast(`无法更新队列折叠状态：${lastError?.message || '请稍后重试'}`, 2600);
          }
        }
        return;
      }
    })();

    const tracked = syncPromise.finally(() => {
      if (state.queueCollapseInFlight.get(sessionId) === tracked) {
        state.queueCollapseInFlight.delete(sessionId);
      }
    });
    state.queueCollapseInFlight.set(sessionId, tracked);
    return tracked;
  }

  return {
    resolveSnapshotCollapsed,
    toggle,
  };
});
