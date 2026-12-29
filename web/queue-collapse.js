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

  async function toggle({
    state,
    sessionId,
    queueRequest,
    renderQueueBanner,
    isTransientNetworkError,
    showMsgActionToast,
    retryDelayMs = 400,
    setTimeoutImpl = setTimeout,
  }) {
    if (!state || !sessionId) return;
    const prevCollapsed = Boolean(state.queueCollapsed);
    const nextCollapsed = !prevCollapsed;
    state.pendingQueueCollapse ||= new Map();
    const prevPending = state.pendingQueueCollapse.get(sessionId);
    const seq = (state.queueCollapseSeq || 0) + 1;
    state.queueCollapseSeq = seq;
    const baseItemSig = buildItemSignature(
      (state.queuedTurns || []).filter((item) => item.sessionId === sessionId),
    );
    const originCollapsed = prevPending ? prevPending.originCollapsed : prevCollapsed;
    state.pendingQueueCollapse.set(sessionId, {
      seq,
      desired: nextCollapsed,
      originCollapsed,
      baseItemSig,
    });
    if (state.activeSessionId === sessionId) {
      state.queueCollapsed = nextCollapsed;
      renderQueueBanner();
    }
    const isCurrent = () => state.pendingQueueCollapse?.get(sessionId)?.seq === seq;
    const isRetryable = (err) => (typeof isTransientNetworkError === 'function' && isTransientNetworkError(err))
      || Number(err?.status || err?.statusCode || 0) >= 500;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await queueRequest(sessionId, 'PATCH', '', { queueCollapsed: nextCollapsed });
        if (!isCurrent()) return;
        state.pendingQueueCollapse.delete(sessionId);
        if (state.activeSessionId === sessionId) {
          if (res?.relayOnly && res?.accepted) {
            state.queueCollapsed = nextCollapsed;
            renderQueueBanner();
          } else if (res && typeof res.queueCollapsed === 'boolean' && state.queueCollapsed !== Boolean(res.queueCollapsed)) {
            state.queueCollapsed = Boolean(res.queueCollapsed);
            renderQueueBanner();
          }
        }
        return;
      } catch (err) {
        if (!isCurrent()) return;
        if (attempt === 0 && isRetryable(err)) {
          await new Promise((resolve) => setTimeoutImpl(resolve, retryDelayMs));
          if (!isCurrent()) return;
          continue;
        }
        state.pendingQueueCollapse.delete(sessionId);
        if (isRetryable(err)) {
          if (state.activeSessionId === sessionId && typeof showMsgActionToast === 'function') {
            showMsgActionToast(nextCollapsed
              ? '已本地收起队列，暂未同步到云端'
              : '已本地展开队列，暂未同步到云端', 2600);
          }
          return;
        }
        if (state.activeSessionId === sessionId) {
          state.queueCollapsed = originCollapsed;
          renderQueueBanner();
          if (typeof showMsgActionToast === 'function') {
            showMsgActionToast(`无法更新队列折叠状态：${err?.message || '请稍后重试'}`, 2600);
          }
        }
        return;
      }
    }
  }

  return {
    resolveSnapshotCollapsed,
    toggle,
  };
});
