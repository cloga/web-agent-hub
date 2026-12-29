(function (root) {
  'use strict';

  const POLL_INTERVAL_MS = 30_000;
  const FEEDBACK_TIMEOUT_MS = 3_500;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const state = {
    decisions: [],
    pendingCount: 0,
    open: false,
    activeTab: 'pending',
    loading: false,
    submittingIds: new Set(),
    feedback: null,
  };

  let drawerRefs = null;
  let pollTimer = null;
  let feedbackTimer = null;
  let initialized = false;
  let refreshSeq = 0;

  function isAppVisible() {
    if (document.body && document.body.classList && document.body.classList.contains('embed-mode')) {
      return false;
    }
    const appView = document.getElementById('app-view');
    return Boolean(appView && !appView.classList.contains('hidden'));
  }

  function isDocumentVisible() {
    return typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden';
  }

  function isSafeHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\/[^\s]+$/i.test(url.trim());
  }

  function countPending(decisions) {
    let count = 0;
    for (const item of decisions) {
      if (item && item.status === 'pending') count += 1;
    }
    return count;
  }

  function formatBadgeCount(count) {
    const n = Number(count) || 0;
    return n > 99 ? '99+' : String(Math.max(0, n));
  }

  function createSvgIcon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const el = document.createElementNS(SVG_NS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function setFeedback(type, text) {
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    state.feedback = text ? { type, text } : null;
    renderFeedback();
    if (text && type !== 'error') {
      feedbackTimer = setTimeout(() => {
        feedbackTimer = null;
        state.feedback = null;
        renderFeedback();
      }, FEEDBACK_TIMEOUT_MS);
    }
  }

  function renderFeedback() {
    if (!drawerRefs || !drawerRefs.feedback) return;
    const el = drawerRefs.feedback;
    el.className = 'hd-feedback';
    if (!state.feedback || !state.feedback.text) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = state.feedback.text;
    if (state.feedback.type === 'success') el.classList.add('is-success');
    else if (state.feedback.type === 'error') el.classList.add('is-error');
  }

  function updateBadge() {
    const btn = document.getElementById('human-decisions-btn');
    const badge = document.getElementById('human-decisions-badge');
    const pending = Math.max(0, Number(state.pendingCount) || 0);

    if (btn) {
      if (isAppVisible()) btn.classList.remove('hidden');
      btn.classList.toggle('has-pending', pending > 0);
      const label = pending > 0 ? `待你拍板（${pending} 条待处理）` : '待你拍板';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    }

    if (badge) {
      if (pending > 0) {
        badge.textContent = formatBadgeCount(pending);
        badge.classList.remove('hidden');
      } else {
        badge.textContent = '0';
        badge.classList.add('hidden');
      }
    }

    if (drawerRefs && drawerRefs.count) {
      drawerRefs.count.textContent = formatBadgeCount(pending);
      drawerRefs.count.classList.toggle('has-pending', pending > 0);
    }
  }

  function ensureDrawer() {
    if (drawerRefs) return drawerRefs;

    const backdrop = document.createElement('div');
    backdrop.id = 'human-decisions-drawer-backdrop';
    backdrop.className = 'hd-drawer-backdrop hidden';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', '待你拍板');

    const drawer = document.createElement('div');
    drawer.className = 'hd-drawer';

    const head = document.createElement('div');
    head.className = 'hd-drawer-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'hd-drawer-title-wrap';

    const title = document.createElement('h2');
    title.className = 'hd-drawer-title';
    title.textContent = '待你拍板';

    const count = document.createElement('span');
    count.className = 'hd-drawer-count';
    count.textContent = '0';

    titleWrap.appendChild(title);
    titleWrap.appendChild(count);

    const headActions = document.createElement('div');
    headActions.className = 'hd-drawer-head-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'hd-icon-btn';
    refreshBtn.setAttribute('aria-label', '刷新待拍板列表');
    refreshBtn.setAttribute('title', '刷新');
    refreshBtn.appendChild(createSvgIcon([
      { tag: 'polyline', attrs: { points: '23 4 23 10 17 10' } },
      { tag: 'polyline', attrs: { points: '1 20 1 14 7 14' } },
      { tag: 'path', attrs: { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' } },
    ]));
    refreshBtn.addEventListener('click', () => {
      refresh();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'hd-icon-btn';
    closeBtn.setAttribute('aria-label', '关闭待拍板抽屉');
    closeBtn.setAttribute('title', '关闭');
    closeBtn.appendChild(createSvgIcon([
      { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
      { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
    ]));
    closeBtn.addEventListener('click', () => {
      close();
    });

    headActions.appendChild(refreshBtn);
    headActions.appendChild(closeBtn);
    head.appendChild(titleWrap);
    head.appendChild(headActions);

    const tabs = document.createElement('div');
    tabs.className = 'hd-tabs';
    tabs.setAttribute('role', 'tablist');

    const pendingTab = document.createElement('button');
    pendingTab.type = 'button';
    pendingTab.className = 'hd-tab is-active';
    pendingTab.setAttribute('role', 'tab');
    pendingTab.setAttribute('aria-selected', 'true');
    pendingTab.textContent = '待处理 (0)';
    pendingTab.addEventListener('click', () => {
      state.activeTab = 'pending';
      renderDrawer();
    });

    const resolvedTab = document.createElement('button');
    resolvedTab.type = 'button';
    resolvedTab.className = 'hd-tab';
    resolvedTab.setAttribute('role', 'tab');
    resolvedTab.setAttribute('aria-selected', 'false');
    resolvedTab.textContent = '已处理';
    resolvedTab.addEventListener('click', () => {
      state.activeTab = 'resolved';
      renderDrawer();
    });

    tabs.appendChild(pendingTab);
    tabs.appendChild(resolvedTab);

    const feedback = document.createElement('div');
    feedback.className = 'hd-feedback hidden';
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');

    const list = document.createElement('div');
    list.className = 'hd-list';

    drawer.appendChild(head);
    drawer.appendChild(tabs);
    drawer.appendChild(feedback);
    drawer.appendChild(list);
    backdrop.appendChild(drawer);

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        close();
      }
    });

    if (document.body) {
      document.body.appendChild(backdrop);
    }

    drawerRefs = {
      backdrop,
      drawer,
      count,
      pendingTab,
      resolvedTab,
      feedback,
      list,
    };
    return drawerRefs;
  }

  function findPendingQuestionForSession(sessionId) {
    if (!sessionId) return null;
    const d = state.decisions.find((item) => item && item.status === 'pending' && item.questionId && !item.questionTimedOut
      && item.sourceSessionId === sessionId && Array.isArray(item.questionPayload?.questions) && item.questionPayload.questions.length > 0);
    return d ? { questionId: d.questionId, turnId: d.sourceTurnId || '', hostId: d.hostId || '', questions: d.questionPayload.questions } : null;
  }

  const syncListeners = new Set();
  const emitPendingQuestionSync = () => { for (const fn of syncListeners) { try { fn(); } catch {} } };
  const onSync = (fn) => (typeof fn === 'function' ? (syncListeners.add(fn), () => syncListeners.delete(fn)) : () => {});

  function jumpToSourceSession(sessionId) {
    if (!sessionId) return;
    if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
      root.dispatchEvent(new root.CustomEvent('wah:select-session', { detail: { sessionId } }));
    }
    if (typeof document.querySelector === 'function') {
      const escaped = String(sessionId).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const target = document.querySelector(`[data-session-id="${escaped}"]`);
      if (target && typeof target.click === 'function') {
        target.click();
      }
    }
    close();
  }

  function getDecisionId(decision) {
    return String(decision?.decisionId || decision?.id || '').trim();
  }

  function renderCard(decision) {
    const decisionId = getDecisionId(decision);
    const card = document.createElement('article');
    const status = decision.status || 'pending';
    card.className = `hd-card is-${status}`;
    card.setAttribute('data-decision-id', decisionId);

    const title = document.createElement('h3');
    title.className = 'hd-card-title';
    title.textContent = decision.title || '待确认事项';
    card.appendChild(title);

    if (decision.summary) {
      const summary = document.createElement('p');
      summary.className = 'hd-card-summary';
      summary.textContent = String(decision.summary);
      card.appendChild(summary);
    }

    const meta = document.createElement('div');
    meta.className = 'hd-card-meta';

    if (decision.category) {
      const catChip = document.createElement('span');
      catChip.className = 'hd-chip';
      catChip.textContent = String(decision.category);
      meta.appendChild(catChip);
    }

    if (isSafeHttpsUrl(decision.prUrl)) {
      const prLink = document.createElement('a');
      prLink.className = 'hd-chip hd-chip-link';
      prLink.setAttribute('href', decision.prUrl.trim());
      prLink.setAttribute('target', '_blank');
      prLink.setAttribute('rel', 'noopener noreferrer');
      prLink.textContent = decision.prNumber ? `PR #${decision.prNumber}` : '查看 PR';
      meta.appendChild(prLink);
    }

    if (decision.headSha && typeof decision.headSha === 'string' && decision.headSha.trim()) {
      const shaChip = document.createElement('span');
      shaChip.className = 'hd-chip hd-chip-sha';
      shaChip.textContent = decision.headSha.trim().slice(0, 8);
      meta.appendChild(shaChip);
    }

    if (decision.sourceSessionId) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'hd-chip hd-chip-btn';
      jumpBtn.textContent = '跳回原会话';
      if (decision.sourceSessionTitle) {
        jumpBtn.setAttribute('title', String(decision.sourceSessionTitle));
      }
      jumpBtn.addEventListener('click', () => {
        jumpToSourceSession(decision.sourceSessionId);
      });
      meta.appendChild(jumpBtn);
    }

    if (status !== 'pending') {
      const statusChip = document.createElement('span');
      statusChip.className = status === 'dismissed'
        ? 'hd-chip hd-chip-status is-dismissed'
        : 'hd-chip hd-chip-status';
      if (status === 'dismissed') {
        statusChip.textContent = '已忽略';
      } else {
        let chosenLabel = '';
        if (decision.chosenOption && typeof decision.chosenOption === 'object') {
          chosenLabel = String(decision.chosenOption.label || decision.chosenOption.id || '');
        } else if (typeof decision.chosenOption === 'string' && decision.chosenOption) {
          const chosenOpt = Array.isArray(decision.options)
            ? decision.options.find((opt) => opt && opt.id === decision.chosenOption)
            : null;
          chosenLabel = (chosenOpt && chosenOpt.label) || decision.chosenOption;
        }
        statusChip.textContent = chosenLabel ? `已拍板：${chosenLabel}` : '已处理';
      }
      meta.appendChild(statusChip);
    }

    if (meta.childNodes.length > 0) {
      card.appendChild(meta);
    }

    if (status === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'hd-actions';

      if (decision.readOnlyActions === true) {
        if (decision.sourceSessionId) {
          const goBtn = document.createElement('button');
          goBtn.type = 'button';
          goBtn.className = 'hd-btn hd-btn-primary';
          goBtn.textContent = '前往会话处理';
          goBtn.setAttribute('data-action', 'jump-session');
          goBtn.addEventListener('click', () => {
            jumpToSourceSession(decision.sourceSessionId);
          });
          actions.appendChild(goBtn);
        }
        if (actions.childNodes.length > 0) card.appendChild(actions);
      } else if (decision.actionTarget && decision.actionTarget.kind === 'work_order_l3') {
        const isSubmitting = state.submittingIds.has(decisionId);
        const options = Array.isArray(decision.options) ? decision.options.slice(0, 3) : [];

        for (const opt of options) {
          if (!opt || !opt.id) continue;
          const optBtn = document.createElement('button');
          optBtn.type = 'button';
          let btnClass = 'hd-btn';
          if (opt.style === 'primary') btnClass += ' hd-btn-primary';
          else if (opt.style === 'danger') btnClass += ' hd-btn-danger';
          optBtn.className = btnClass;
          optBtn.textContent = opt.label || String(opt.id);
          optBtn.disabled = isSubmitting;
          optBtn.setAttribute('data-option-id', String(opt.id));
          optBtn.addEventListener('click', () => {
            resolveWorkOrderL3Decision(decision, opt);
          });
          actions.appendChild(optBtn);
        }

        if (decision.sourceSessionId) {
          const goBtn = document.createElement('button');
          goBtn.type = 'button';
          goBtn.className = 'hd-btn';
          goBtn.textContent = '前往会话';
          goBtn.disabled = isSubmitting;
          goBtn.setAttribute('data-action', 'jump-session');
          goBtn.addEventListener('click', () => {
            jumpToSourceSession(decision.sourceSessionId);
          });
          actions.appendChild(goBtn);
        }

        if (actions.childNodes.length > 0) card.appendChild(actions);
      } else {
        const isSubmitting = state.submittingIds.has(decisionId);
        const options = Array.isArray(decision.options) ? decision.options.slice(0, 3) : [];

        for (const opt of options) {
          if (!opt || !opt.id) continue;
          const optBtn = document.createElement('button');
          optBtn.type = 'button';
          let btnClass = 'hd-btn';
          if (opt.style === 'primary') btnClass += ' hd-btn-primary';
          else if (opt.style === 'danger') btnClass += ' hd-btn-danger';
          optBtn.className = btnClass;
          optBtn.textContent = opt.label || String(opt.id);
          optBtn.disabled = isSubmitting;
          optBtn.setAttribute('data-option-id', String(opt.id));
          optBtn.addEventListener('click', () => {
            resolveDecision(decisionId, {
              optionId: opt.id,
              note: '',
              action: 'resolve',
              label: opt.label || String(opt.id),
            });
          });
          actions.appendChild(optBtn);
        }

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'hd-btn hd-btn-ghost';
        dismissBtn.textContent = '忽略';
        dismissBtn.disabled = isSubmitting;
        dismissBtn.setAttribute('data-action', 'dismiss');
        dismissBtn.addEventListener('click', () => {
          resolveDecision(decisionId, {
            optionId: null,
            note: '',
            action: 'dismiss',
            label: '忽略',
          });
        });
        actions.appendChild(dismissBtn);
        card.appendChild(actions);
      }
    }

    return card;
  }

  function renderDrawer() {
    if (!drawerRefs) return;

    const pendingItems = state.decisions.filter((d) => d && d.status === 'pending');
    const resolvedItems = state.decisions.filter((d) => d && d.status !== 'pending');

    drawerRefs.pendingTab.textContent = `待处理 (${pendingItems.length})`;
    drawerRefs.resolvedTab.textContent = resolvedItems.length > 0
      ? `已处理 (${resolvedItems.length})`
      : '已处理';

    const pendingActive = state.activeTab !== 'resolved';
    drawerRefs.pendingTab.classList.toggle('is-active', pendingActive);
    drawerRefs.pendingTab.setAttribute('aria-selected', pendingActive ? 'true' : 'false');
    drawerRefs.resolvedTab.classList.toggle('is-active', !pendingActive);
    drawerRefs.resolvedTab.setAttribute('aria-selected', !pendingActive ? 'true' : 'false');

    updateBadge();
    renderFeedback();

    clearNode(drawerRefs.list);
    const items = pendingActive ? pendingItems : resolvedItems;
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'hd-empty';
      empty.textContent = state.loading
        ? '正在加载…'
        : (pendingActive ? '当前没有待你拍板的事项' : '暂无已处理记录');
      drawerRefs.list.appendChild(empty);
      return;
    }

    for (const item of items) {
      drawerRefs.list.appendChild(renderCard(item));
    }
  }

  async function refresh({ silent = false } = {}) {
    if (typeof root.fetch !== 'function' || !isAppVisible()) return null;
    const seq = ++refreshSeq;
    if (!silent) {
      state.loading = true;
      if (state.open) renderDrawer();
    }
    try {
      const res = await root.fetch('/api/decisions?status=all', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      if (!res || !res.ok) {
        return null;
      }
      const data = await res.json();
      if (seq !== refreshSeq || !isAppVisible()) {
        return null;
      }
      if (!data || data.ok === false) {
        return null;
      }
      const list = Array.isArray(data.decisions) ? data.decisions : [];
      state.decisions = list;
      state.pendingCount = typeof data.pendingCount === 'number'
        ? data.pendingCount
        : countPending(list);
      updateBadge();
      if (state.open) renderDrawer();
      emitPendingQuestionSync();
      return data;
    } catch {
      return null;
    } finally {
      if (seq === refreshSeq) {
        state.loading = false;
        if (state.open) renderDrawer();
      }
    }
  }

  async function resolveWorkOrderL3Decision(decision, opt) {
    const decisionId = getDecisionId(decision);
    const target = decision && decision.actionTarget;
    if (
      !decisionId
      || !target
      || !target.workOrderId
      || state.submittingIds.has(decisionId)
      || typeof root.fetch !== 'function'
    ) {
      return null;
    }

    state.submittingIds.add(decisionId);
    if (state.open) renderDrawer();

    const optId = opt && opt.id ? String(opt.id) : 'rework';
    const action = optId === 'approve' ? 'approve' : 'reject_rework';
    const safeWorkOrderId = String(target.workOrderId).replace(/[^\w-]/g, '_').slice(0, 40);
    const idempotencyKey = `hd_${safeWorkOrderId}_${action === 'approve' ? 'app' : 'rwk'}_${Date.now()}`.slice(0, 80);
    const payload = {
      roomId: target.roomId,
      action,
      approvedHeadSha: action === 'approve' ? (target.headSha || decision.headSha) : undefined,
      expectedUpdatedAt: target.expectedUpdatedAt,
      expectedDecisionVersion: target.expectedDecisionVersion,
      idempotencyKey,
      note: action === 'reject_rework' ? '在待你拍板中退回修改' : '',
    };

    try {
      const res = await root.fetch(`/api/super-master/work-orders/${encodeURIComponent(target.workOrderId)}/decision`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = res ? await res.json().catch(() => null) : null;
      if (!res || !res.ok || !data || data.ok === false) {
        setFeedback('error', (data && data.error) || '提交 L3 工单决策失败，请稍后重试');
        await refresh({ silent: true });
        return null;
      }

      setFeedback(
        'success',
        action === 'approve' ? '已批准 L3 合并（SHA 校验通过）' : '已退回工单修改'
      );
      await refresh({ silent: true });
      return data;
    } catch {
      setFeedback('error', '网络异常，提交 L3 工单决策失败');
      return null;
    } finally {
      state.submittingIds.delete(decisionId);
      if (state.open) renderDrawer();
    }
  }

  async function resolveDecision(id, { optionId = null, note = '', action = 'resolve', label = '' } = {}) {
    if (!id || state.submittingIds.has(id) || typeof root.fetch !== 'function') return null;
    state.submittingIds.add(id);
    if (state.open) renderDrawer();

    try {
      const res = await root.fetch(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ optionId, note, action }),
      });
      const data = res ? await res.json().catch(() => null) : null;
      if (!res || !res.ok || !data || data.ok === false) {
        setFeedback('error', (data && data.error) || '提交决策失败，请稍后重试');
        return null;
      }

      const updated = data.decision && typeof data.decision === 'object' ? data.decision : null;
      state.decisions = state.decisions.map((item) => {
        if (!item || getDecisionId(item) !== id) return item;
        if (updated) return { ...item, ...updated };
        return {
          ...item,
          status: action === 'dismiss' ? 'dismissed' : 'resolved',
          chosenOption: optionId ? { id: optionId, label: label || optionId } : null,
          note,
          resolvedAt: new Date().toISOString(),
        };
      });
      state.pendingCount = countPending(state.decisions);
      updateBadge();
      const decisionLabel = label || optionId || '已确认';
      let feedbackMsg = action === 'dismiss' ? '已忽略该事项' : `已提交决策：${decisionLabel}`;
      if (action !== 'dismiss') {
        if (data.sessionWakeStatus === 'dispatched' || data.turnDispatched) {
          feedbackMsg = `已提交决策：${decisionLabel}，已自动唤醒原会话 Agent`;
        } else if (data.sessionWakeStatus === 'queued' || data.turnQueued) {
          feedbackMsg = `已提交决策：${decisionLabel}，已排入原会话队列等待 Agent 处理`;
        } else if (data.sessionWakeStatus === 'question_dispatched' || data.questionDispatched) {
          feedbackMsg = `已将回答发送给助手：${decisionLabel}`;
        } else if (data.sessionWakeStatus === 'approval_dispatched' || data.approvalDispatched) {
          feedbackMsg = `已提交决策：${decisionLabel}，已通知 Agent 继续执行`;
        } else if (data.sessionWakeStatus === 'write_back_only') {
          feedbackMsg = `已提交决策：${decisionLabel}（已写入原会话，未自动唤醒）`;
        }
      }
      setFeedback('success', feedbackMsg);
      if (state.open) renderDrawer();
      emitPendingQuestionSync();
      return data;
    } catch {
      setFeedback('error', '网络异常，提交决策失败');
      return null;
    } finally {
      state.submittingIds.delete(id);
      if (state.open) renderDrawer();
    }
  }

  function open() {
    const refs = ensureDrawer();
    state.open = true;
    refs.backdrop.classList.remove('hidden');
    renderDrawer();
    refresh();
  }

  function close() {
    state.open = false;
    if (drawerRefs && drawerRefs.backdrop) {
      drawerRefs.backdrop.classList.add('hidden');
    }
  }

  function reset() {
    refreshSeq += 1;
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    state.decisions = [];
    state.pendingCount = 0;
    state.loading = false;
    state.feedback = null;
    state.submittingIds.clear();
    close();
    updateBadge();
  }

  function getState() {
    return {
      open: state.open,
      activeTab: state.activeTab,
      loading: state.loading,
      pendingCount: state.pendingCount,
      decisions: state.decisions.slice(),
      submittingIds: Array.from(state.submittingIds),
      feedback: state.feedback ? { ...state.feedback } : null,
    };
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (isAppVisible() && isDocumentVisible()) {
        refresh();
      }
    }, POLL_INTERVAL_MS);
  }

  function init() {
    if (initialized) return;
    initialized = true;

    const btn = document.getElementById('human-decisions-btn');
    if (btn) {
      btn.addEventListener('click', () => {
        if (state.open) close();
        else open();
      });
    }

    document.addEventListener('keydown', (event) => {
      if (state.open && event && event.key === 'Escape') {
        close();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (isDocumentVisible() && isAppVisible()) {
        refresh();
      }
    });

    startPolling();
    updateBadge();
    if (isAppVisible()) {
      refresh();
    }
  }

  root.HumanDecisionsUi = {
    refresh,
    open,
    close,
    reset,
    getState,
    findPendingQuestionForSession,
    onSync,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
