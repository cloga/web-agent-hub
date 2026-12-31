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
    activeFilter: 'all',
    bulkConfirmOpen: false,
    bulkRunning: false,
    loading: false,
    submittingIds: new Set(),
    feedback: null,
  };

  let drawerRefs = null;
  let pollTimer = null;
  let feedbackTimer = null;
  let initialized = false;
  let refreshSeq = 0;
  let sessionHandler = null;
  let workOrderActions = null;
  let selectEventListener = null;

  function isAppVisible() {
    if (document.body?.classList?.contains('embed-mode')) return false;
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
    return decisions.reduce((acc, item) => acc + (item && item.status === 'pending' ? 1 : 0), 0);
  }

  function formatBadgeCount(count) {
    const n = Number(count) || 0;
    return n > 99 ? '99+' : String(Math.max(0, n));
  }

  function createSvgIcon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of [['width', '15'], ['height', '15'], ['viewBox', '0 0 24 24'], ['fill', 'none'],
      ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) {
      svg.setAttribute(k, v);
    }
    for (const def of paths) {
      const el = document.createElementNS(SVG_NS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) el.setAttribute(k, v);
      svg.appendChild(el);
    }
    return svg;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function setFeedback(type, text, dispatchedSessions) {
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    state.feedback = text ? { type, text, dispatchedSessions } : null;
    renderFeedback();
    if (text && type === 'success' && !dispatchedSessions?.length) {
      feedbackTimer = setTimeout(() => { feedbackTimer = null; state.feedback = null; renderFeedback(); }, FEEDBACK_TIMEOUT_MS);
    }
  }

  function renderFeedback() {
    if (!drawerRefs?.feedback) return;
    const el = drawerRefs.feedback;
    el.className = 'hd-feedback';
    if (!state.feedback?.text) { el.textContent = ''; el.classList.add('hidden'); return; }
    el.textContent = state.feedback.text;
    root.HubDispatchSessionLinks?.append(el, state.feedback.dispatchedSessions);
    if (state.feedback.type === 'success') el.classList.add('is-success');
    else if (state.feedback.type === 'warning') el.classList.add('is-warning');
    else if (state.feedback.type === 'error') el.classList.add('is-error');
  }

  const categoryLabel = (key) => root.HumanDecisionsFilters?.CATEGORY_LABELS?.[key] || key;
  const describeWakeChip = (decision) => root.HumanDecisionsFilters?.describeWakeChip?.(decision) || null;
  const canRetryDecisionWake = (decision) => Boolean(root.HumanDecisionsFilters?.canRetryDecisionWake?.(decision));
  const cardHasActionRowJump = (decision) => Boolean(root.HumanDecisionsFilters?.hasActionRowJump?.(decision));

  function createBtn({ text = '', className = 'hd-btn', disabled = false, attrs = null, onClick = null } = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    if (text) btn.textContent = text;
    if (disabled) btn.disabled = true;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) btn.setAttribute(k, String(v));
      }
    }
    if (typeof onClick === 'function') btn.addEventListener('click', onClick);
    return btn;
  }

  async function postJson(url, payload) {
    const res = await root.fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = res ? await res.json().catch(() => null) : null;
    return { res, data };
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
      badge.textContent = pending > 0 ? formatBadgeCount(pending) : '0';
      badge.classList.toggle('hidden', pending <= 0);
    }

    if (drawerRefs?.count) {
      drawerRefs.count.textContent = formatBadgeCount(pending);
      drawerRefs.count.classList.toggle('has-pending', pending > 0);
    }
  }

  function makeNode(tag, className = '', text = '') {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function ensureDrawer() {
    if (drawerRefs) return drawerRefs;
    const backdrop = makeNode('div', 'hd-drawer-backdrop hidden');
    backdrop.id = 'human-decisions-drawer-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', '待你拍板');
    const drawer = makeNode('div', 'hd-drawer');
    const head = makeNode('div', 'hd-drawer-head');
    const titleWrap = makeNode('div', 'hd-drawer-title-wrap');
    const count = makeNode('span', 'hd-drawer-count', '0');
    titleWrap.appendChild(makeNode('h2', 'hd-drawer-title', '待你拍板'));
    titleWrap.appendChild(count);
    const headActions = makeNode('div', 'hd-drawer-head-actions');
    const refreshBtn = createBtn({ className: 'hd-icon-btn', attrs: { 'aria-label': '刷新待拍板列表', title: '刷新' }, onClick: () => { refresh(); } });
    refreshBtn.appendChild(createSvgIcon([
      { tag: 'polyline', attrs: { points: '23 4 23 10 17 10' } },
      { tag: 'polyline', attrs: { points: '1 20 1 14 7 14' } },
      { tag: 'path', attrs: { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' } },
    ]));
    const closeBtn = createBtn({ className: 'hd-icon-btn', attrs: { 'aria-label': '关闭待拍板抽屉', title: '关闭' }, onClick: () => { close(); } });
    closeBtn.appendChild(createSvgIcon([
      { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
      { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
    ]));
    headActions.appendChild(refreshBtn);
    headActions.appendChild(closeBtn);
    head.appendChild(titleWrap);
    head.appendChild(headActions);
    const tabs = makeNode('div', 'hd-tabs');
    tabs.setAttribute('role', 'tablist');
    const pendingTab = createBtn({ text: '待处理 (0)', className: 'hd-tab is-active', attrs: { role: 'tab', 'aria-selected': 'true' }, onClick: () => { state.activeTab = 'pending'; state.bulkConfirmOpen = false; renderDrawer(); } });
    const resolvedTab = createBtn({ text: '已处理', className: 'hd-tab', attrs: { role: 'tab', 'aria-selected': 'false' }, onClick: () => { state.activeTab = 'resolved'; state.bulkConfirmOpen = false; renderDrawer(); } });
    tabs.appendChild(pendingTab);
    tabs.appendChild(resolvedTab);
    const filterBar = makeNode('div', 'hd-filter-bar hidden');
    const feedback = makeNode('div', 'hd-feedback hidden');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    const list = makeNode('div', 'hd-list');
    drawer.appendChild(head);
    drawer.appendChild(tabs);
    drawer.appendChild(filterBar);
    drawer.appendChild(feedback);
    drawer.appendChild(list);
    backdrop.appendChild(drawer);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) close(); });
    if (document.body) document.body.appendChild(backdrop);
    drawerRefs = { backdrop, drawer, count, pendingTab, resolvedTab, filterBar, feedback, list };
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

  function setSessionHandler(fn) {
    sessionHandler = typeof fn === 'function' ? fn : null;
  }

  function bindAppNavigation(deps = {}) {
    const { recheckWorkOrder, continueWorkOrder, chatRetryWorkOrder, onWorkOrderUpdated, openWorkOrderDetail } = deps;
    if (typeof recheckWorkOrder === 'function' || typeof continueWorkOrder === 'function'
      || typeof chatRetryWorkOrder === 'function'
      || typeof onWorkOrderUpdated === 'function' || typeof openWorkOrderDetail === 'function') {
      workOrderActions = { recheckWorkOrder, continueWorkOrder, chatRetryWorkOrder, onWorkOrderUpdated, openWorkOrderDetail };
    }
    if (!deps.state || typeof deps.selectSession !== 'function') return () => {};
    const navigate = root.HumanDecisionsWorkOrders?.createAppNavigator?.(deps) || (() => {});
    setSessionHandler(navigate);
    if (typeof root.addEventListener === 'function') {
      if (selectEventListener && typeof root.removeEventListener === 'function') {
        root.removeEventListener('wah:select-session', selectEventListener);
      }
      selectEventListener = (event) => {
        if (event?.detail?.handled) return;
        const sid = String(event?.detail?.sessionId || '').trim();
        if (!sid) return;
        event.preventDefault?.();
        void navigate(sid, {
          turnId: String(event?.detail?.turnId || '').trim(),
          messageId: String(event?.detail?.messageId || '').trim(),
          workOrderId: String(event?.detail?.workOrderId || '').trim(),
        });
      };
      root.addEventListener('wah:select-session', selectEventListener);
    }
    return navigate;
  }

  function jumpToSourceSession(sessionId, { turnId = '', messageId = '', workOrderId = '' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    const tid = String(turnId || '').trim();
    const mid = String(messageId || '').trim();
    const wid = String(workOrderId || '').trim();
    const navOpts = { ...(tid ? { turnId: tid } : {}), ...(mid ? { messageId: mid } : {}), ...(wid ? { workOrderId: wid } : {}) };
    let handled = false;
    if (typeof sessionHandler === 'function') {
      handled = true;
      try { Promise.resolve(sessionHandler(sid, { turnId: tid, messageId: mid, workOrderId: wid })).catch(() => {}); } catch {}
    }
    if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
      const detail = { sessionId: sid, ...navOpts, ...(handled ? { handled: true } : {}) };
      const event = new root.CustomEvent('wah:select-session', { detail, cancelable: true });
      root.dispatchEvent(event);
      if (event.defaultPrevented) handled = true;
    }
    if (!handled && typeof document.querySelector === 'function') {
      const escaped = sid.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const target = document.querySelector(`[data-session-id="${escaped}"]`);
      if (target && typeof target.click === 'function') target.click();
    }
    close();
  }

  function getDecisionId(decision) {
    return String(decision?.decisionId || decision?.id || '').trim();
  }

  function workOrderContext() {
    return {
      submittingIds: state.submittingIds,
      makeNode,
      createBtn,
      postJson,
      setFeedback,
      renderDrawer,
      refresh,
      close,
      jumpToSourceSession,
      workOrderActions,
      onWorkOrderUpdated: workOrderActions?.onWorkOrderUpdated,
      focusReworkInput: (decisionId) => {
        const list = drawerRefs?.list;
        if (!list || typeof list.querySelector !== 'function') return;
        const escaped = String(decisionId || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        list.querySelector(`[data-hd-rework-input="${escaped}"]`)?.focus?.();
      },
    };
  }

  function renderCard(decision) {
    const decisionId = getDecisionId(decision);
    const status = decision.status || 'pending';
    const isSubmitting = state.submittingIds.has(decisionId);
    const filterUi = root.HumanDecisionsFilters;
    const lowPriority = status === 'pending' && Boolean(filterUi?.isLowPriorityNoise?.(decision));
    const card = makeNode('article', `hd-card is-${status}${lowPriority ? ' is-low-priority' : ''}`);
    card.setAttribute('data-decision-id', decisionId);
    const woUi = root.HumanDecisionsWorkOrders;
    const cardHead = woUi?.renderCardHeader?.(decision, { makeNode });
    if (cardHead) card.appendChild(cardHead);
    if (status === 'pending' && filterUi?.classifyDecisionType) {
      const typeInfo = filterUi.classifyDecisionType(decision);
      const typePill = makeNode('span', `hd-type-pill is-${typeInfo.tone}`, typeInfo.label);
      typePill.setAttribute('data-hd-type-kind', typeInfo.key);
      card.appendChild(makeNode('div', 'hd-type-row', '')).appendChild(typePill);
    }
    card.appendChild(makeNode('h3', 'hd-card-title', decision.title || '待确认事项'));
    if (decision.summary) {
      const summaryText = String(decision.summary);
      const summaryEl = makeNode('p', 'hd-card-summary', summaryText);
      if (summaryText.length > 120) summaryEl.setAttribute('title', summaryText);
      card.appendChild(summaryEl);
    }
    if (woUi && typeof woUi.renderWorkOrderCardBody === 'function') {
      for (const extraNode of woUi.renderWorkOrderCardBody(decision, { makeNode, isSubmitting })) {
        card.appendChild(extraNode);
      }
    }
    const meta = makeNode('div', 'hd-card-meta');
    if (Array.isArray(decision.titleTags)) {
      for (const tag of decision.titleTags.slice(0, 2)) {
        if (tag) meta.appendChild(makeNode('span', 'hd-chip hd-chip-tag', String(tag)));
      }
    }
    if (decision.decisionBrief?.badgeLabel && status === 'pending') {
      meta.appendChild(makeNode('span', 'hd-chip hd-chip-kind', String(decision.decisionBrief.badgeLabel)));
    }
    if (decision.category && !(decision.decisionBrief?.badgeLabel && decision.category === 'other')) {
      const catKey = String(decision.category);
      meta.appendChild(makeNode('span', 'hd-chip', categoryLabel(catKey)));
    }
    const hasPrLink = isSafeHttpsUrl(decision.prUrl);
    if (hasPrLink) {
      const prLink = makeNode('a', 'hd-chip hd-chip-link', decision.prNumber ? `PR #${decision.prNumber}` : '查看 PR');
      prLink.setAttribute('href', decision.prUrl.trim());
      prLink.setAttribute('target', '_blank');
      prLink.setAttribute('rel', 'noopener noreferrer');
      meta.appendChild(prLink);
    }
    if ((decision.category === 'l3_merge' || hasPrLink) && decision.headSha && typeof decision.headSha === 'string' && decision.headSha.trim()) {
      meta.appendChild(makeNode('span', 'hd-chip hd-chip-sha', decision.headSha.trim().slice(0, 8)));
    }
    if (decision.workOrderId && typeof workOrderActions?.openWorkOrderDetail === 'function') {
      meta.appendChild(createBtn({
        text: '工单详情', className: 'hd-chip hd-chip-detail',
        attrs: { 'data-action': 'open-work-order-detail', title: '查看工单完整执行记录与验收详情' },
        onClick: () => {
          close();
          try { Promise.resolve(workOrderActions.openWorkOrderDetail(decision.workOrderId, decision)).catch(() => {}); } catch {}
        },
      }));
    }
    const jumpOpts = {
      turnId: decision.sourceTurnId,
      messageId: decision.sourceMessageId,
      workOrderId: decision.workOrderId,
    };
    const targetKind = decision.actionTarget?.kind || '';
    if (decision.sourceSessionId && !cardHasActionRowJump(decision)) {
      meta.appendChild(createBtn({
        text: '跳回原会话', className: 'hd-chip hd-chip-btn',
        attrs: decision.sourceSessionTitle ? { title: decision.sourceSessionTitle } : null,
        onClick: () => jumpToSourceSession(decision.sourceSessionId, jumpOpts),
      }));
    }

    const wakeChipInfo = describeWakeChip(decision);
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
      if (wakeChipInfo) {
        const execChip = document.createElement('span');
        execChip.className = `hd-chip hd-chip-exec is-${wakeChipInfo.tone}`;
        execChip.textContent = wakeChipInfo.text;
        meta.appendChild(execChip);
      }
    }

    if (meta.childNodes.length > 0) card.appendChild(meta);
    root.HubDispatchSessionLinks?.append(card, decision.dispatchedSessions);

    if (status === 'resolved') {
      if (decision.wakeError && wakeChipInfo && wakeChipInfo.tone !== 'ok') {
        const errNote = document.createElement('p');
        errNote.className = 'hd-card-wake-error';
        errNote.textContent = String(decision.wakeError);
        card.appendChild(errNote);
      }
      if (canRetryDecisionWake(decision)) {
        const retryActions = document.createElement('div');
        retryActions.className = 'hd-actions';
        retryActions.appendChild(createBtn({
          text: decision.category === 'chief_handoff' ? '重试派发 Chief' : (decision.approvalId ? '重新发送审批' : '重新唤醒 Agent'),
          className: 'hd-btn hd-btn-primary',
          disabled: isSubmitting,
          attrs: { 'data-action': 'retry-wake' },
          onClick: () => retryWakeDecision(decisionId, decision),
        }));
        card.appendChild(retryActions);
      }
    }

    if (status === 'pending') {
      if (decision.readOnlyActions === true) {
        const actions = document.createElement('div');
        actions.className = 'hd-actions';
        if (decision.sourceSessionId) {
          actions.appendChild(createBtn({
            text: '前往会话处理',
            className: 'hd-btn hd-btn-primary',
            attrs: { 'data-action': 'jump-session' },
            onClick: () => jumpToSourceSession(decision.sourceSessionId, jumpOpts),
          }));
        }
        if (actions.childNodes.length > 0) card.appendChild(actions);
      } else if (targetKind === 'session_attention') {
        const actions = document.createElement('div');
        actions.className = 'hd-actions';
        if (decision.sourceSessionId) {
          actions.appendChild(createBtn({
            text: '前往会话处理',
            className: 'hd-btn hd-btn-primary',
            disabled: isSubmitting,
            attrs: { 'data-action': 'jump-session' },
            onClick: () => jumpToSourceSession(decision.sourceSessionId, jumpOpts),
          }));
        }
        if (decision.actionTarget?.canDismiss) {
          actions.appendChild(createBtn({
            text: '忽略',
            className: 'hd-btn hd-btn-ghost',
            disabled: isSubmitting,
            attrs: { 'data-action': 'dismiss' },
            onClick: () => resolveDecision(decisionId, { optionId: null, note: '', action: 'dismiss', label: '忽略' }),
          }));
        }
        if (actions.childNodes.length > 0) card.appendChild(actions);
      } else if ((targetKind === 'work_order_l3' || targetKind === 'work_order_decision') && woUi?.renderWorkOrderActions) {
        const woActions = woUi.renderWorkOrderActions(decision, workOrderContext());
        if (woActions) card.appendChild(woActions);
      } else {
        const actions = document.createElement('div');
        actions.className = 'hd-actions';
        const options = Array.isArray(decision.options) ? decision.options.slice(0, 3) : [];
        const optClass = (opt) => (opt.style === 'primary' ? 'hd-btn hd-btn-primary' : (opt.style === 'danger' ? 'hd-btn hd-btn-danger' : 'hd-btn'));
        for (const opt of options) {
          if (!opt || !opt.id) continue;
          actions.appendChild(createBtn({
            text: opt.label || String(opt.id),
            className: optClass(opt),
            disabled: isSubmitting,
            attrs: { 'data-option-id': opt.id },
            onClick: () => resolveDecision(decisionId, { optionId: opt.id, note: '', action: 'resolve', label: opt.label || String(opt.id) }),
          }));
        }
        if (filterUi?.copyDecisionContent) {
          actions.appendChild(createBtn({
            text: '复制内容',
            className: 'hd-btn',
            disabled: isSubmitting,
            attrs: { 'data-action': 'copy-decision' },
            onClick: () => { void filterUi.copyDecisionContent(decision, { setFeedback: (t, m) => { setFeedback(t, m); renderDrawer(); } }); },
          }));
        }
        actions.appendChild(createBtn({
          text: '忽略',
          className: 'hd-btn hd-btn-ghost',
          disabled: isSubmitting,
          attrs: { 'data-action': 'dismiss' },
          onClick: () => resolveDecision(decisionId, { optionId: null, note: '', action: 'dismiss', label: '忽略' }),
        }));
        card.appendChild(actions);
      }
    }

    return card;
  }

  let lastRenderedTab = 'pending';

  function renderDrawer() {
    if (!drawerRefs) return;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusedReworkId = activeEl && typeof activeEl.getAttribute === 'function' ? activeEl.getAttribute('data-hd-rework-input') : '';
    const selStart = focusedReworkId && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
    const selEnd = focusedReworkId && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
    const pendingItems = state.decisions.filter((d) => d && d.status === 'pending');
    const resolvedItems = state.decisions.filter((d) => d && d.status !== 'pending');
    drawerRefs.pendingTab.textContent = `待处理 (${pendingItems.length})`;
    drawerRefs.resolvedTab.textContent = resolvedItems.length > 0 ? `已处理 (${resolvedItems.length})` : '已处理';
    const pendingActive = state.activeTab !== 'resolved';
    drawerRefs.pendingTab.classList.toggle('is-active', pendingActive);
    drawerRefs.pendingTab.setAttribute('aria-selected', pendingActive ? 'true' : 'false');
    drawerRefs.resolvedTab.classList.toggle('is-active', !pendingActive);
    drawerRefs.resolvedTab.setAttribute('aria-selected', !pendingActive ? 'true' : 'false');
    const tabChanged = state.activeTab !== lastRenderedTab;
    lastRenderedTab = state.activeTab;
    const prevScrollTop = tabChanged ? 0 : (Number(drawerRefs.list.scrollTop) || 0);
    updateBadge();
    renderFeedback();
    clearNode(drawerRefs.list);
    let items = pendingActive ? pendingItems : resolvedItems;
    const filterUi = root.HumanDecisionsFilters;
    const orderedPending = (pendingActive && filterUi?.sortPendingDecisions) ? filterUi.sortPendingDecisions(pendingItems) : pendingItems;
    if (pendingActive && filterUi?.renderFilterAndCleanupBar) {
      const res = filterUi.renderFilterAndCleanupBar({
        container: drawerRefs.filterBar, pendingItems: orderedPending, activeFilter: state.activeFilter,
        bulkConfirmOpen: state.bulkConfirmOpen, bulkRunning: state.bulkRunning, makeNode, createBtn,
        onSelectFilter: (key) => { if (state.bulkRunning) return; state.activeFilter = key; state.bulkConfirmOpen = false; renderDrawer(); },
        onToggleBulkConfirm: (openFlag) => { if (state.bulkRunning) return; state.bulkConfirmOpen = Boolean(openFlag); renderDrawer(); },
        onRunBulkCleanup: async (candidates) => {
          if (state.bulkRunning) return;
          state.bulkRunning = true; renderDrawer();
          try { await filterUi.executeBulkCleanup(candidates, workOrderContext()); }
          finally { state.bulkRunning = false; state.bulkConfirmOpen = false; renderDrawer(); }
        },
      });
      state.activeFilter = res.effectiveFilter;
      items = res.filteredItems;
    } else if (drawerRefs.filterBar) {
      clearNode(drawerRefs.filterBar);
      drawerRefs.filterBar.classList.add('hidden');
    }
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'hd-empty';
      empty.textContent = state.loading ? '正在加载…' : (pendingActive ? '当前没有待你拍板的事项' : '暂无已处理记录');
      drawerRefs.list.appendChild(empty);
      return;
    }
    for (const item of items) drawerRefs.list.appendChild(renderCard(item));
    if (prevScrollTop > 0) drawerRefs.list.scrollTop = prevScrollTop;
    if (focusedReworkId && typeof drawerRefs.list.querySelector === 'function') {
      const escaped = focusedReworkId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const nextInput = drawerRefs.list.querySelector(`[data-hd-rework-input="${escaped}"]`);
      if (nextInput && typeof nextInput.focus === 'function') {
        nextInput.focus({ preventScroll: true });
        if (selStart !== null && selEnd !== null && typeof nextInput.setSelectionRange === 'function') {
          try { nextInput.setSelectionRange(selStart, selEnd); } catch {}
        }
      }
    }
  }

  async function refresh({ silent = false } = {}) {
    if (typeof root.fetch !== 'function' || !isAppVisible()) return null;
    const seq = ++refreshSeq;
    if (!silent) { state.loading = true; if (state.open) renderDrawer(); }
    try {
      const res = await root.fetch('/api/decisions?status=all', {
        method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' },
      });
      if (!res || !res.ok) return null;
      const data = await res.json();
      if (seq !== refreshSeq || !isAppVisible() || !data || data.ok === false) return null;
      const list = Array.isArray(data.decisions) ? data.decisions : [];
      state.decisions = list;
      state.pendingCount = typeof data.pendingCount === 'number' ? data.pendingCount : countPending(list);
      updateBadge();
      if (state.open) renderDrawer();
      emitPendingQuestionSync();
      return data;
    } catch { return null; } finally {
      if (seq === refreshSeq) { state.loading = false; if (state.open) renderDrawer(); }
    }
  }

  async function resolveDecision(id, { optionId = null, note = '', action = 'resolve', label = '' } = {}) {
    if (!id || state.submittingIds.has(id) || typeof root.fetch !== 'function') return null;
    state.submittingIds.add(id);
    if (state.open) renderDrawer();

    try {
      const { res, data } = await postJson(`/api/decisions/${encodeURIComponent(id)}/resolve`, { optionId, note, action });
      if (!res || !res.ok || !data || data.ok === false) {
        setFeedback('error', (data && data.error) || '提交决策失败，请稍后重试');
        return null;
      }

      const updated = data.decision && typeof data.decision === 'object' ? data.decision : null;
      const existingBefore = state.decisions.find((item) => item && getDecisionId(item) === id) || null;
      const hasUpdatedWakeStatus = Boolean(updated && typeof updated.wakeStatus === 'string' && updated.wakeStatus);
      const hasUpdatedWakeError = Boolean(updated && Object.prototype.hasOwnProperty.call(updated, 'wakeError'));
      const effectiveWakeStatus = hasUpdatedWakeStatus
        ? updated.wakeStatus
        : (!data.alreadyResolved ? (data.sessionWakeStatus || '') : '');
      const effectiveWakeError = hasUpdatedWakeError
        ? String(updated.wakeError || '')
        : (!data.alreadyResolved ? String(data.wakeError || '') : '');
      state.decisions = state.decisions.map((item) => {
        if (!item || getDecisionId(item) !== id) return item;
        if (updated) {
          return {
            ...item,
            ...updated,
            ...(!hasUpdatedWakeStatus && effectiveWakeStatus ? { wakeStatus: effectiveWakeStatus } : {}),
            ...(!hasUpdatedWakeError && effectiveWakeError ? { wakeError: effectiveWakeError } : {}),
          };
        }
        return {
          ...item,
          status: action === 'dismiss' ? 'dismissed' : 'resolved',
          chosenOption: optionId ? { id: optionId, label: label || optionId } : null,
          note,
          ...(effectiveWakeStatus ? { wakeStatus: effectiveWakeStatus } : {}),
          ...(effectiveWakeError ? { wakeError: effectiveWakeError } : {}),
          resolvedAt: new Date().toISOString(),
        };
      });
      state.pendingCount = countPending(state.decisions);
      updateBadge();
      const decisionLabel = label || optionId || '已确认';
      const chiefHandoff = (updated || existingBefore)?.category === 'chief_handoff';
      const hasWakeTarget = Boolean(
        updated?.sourceSessionId || updated?.approvalId || existingBefore?.sourceSessionId || existingBefore?.approvalId,
      );
      let feedbackType = 'success';
      let feedbackMsg = action === 'dismiss' ? '已忽略该事项' : `已提交决策：${decisionLabel}`;
      if (action !== 'dismiss') {
        if (effectiveWakeStatus === 'host_synced') {
          if (!chiefHandoff) feedbackMsg = '该事项已在原会话处理';
        } else if (effectiveWakeStatus === 'dispatched' || data.turnDispatched) {
          feedbackMsg = `已提交决策：${decisionLabel}，已自动唤醒${chiefHandoff ? ' Chief' : '原会话 Agent'}`;
        } else if (effectiveWakeStatus === 'queued' || data.turnQueued) {
          feedbackMsg = `已提交决策：${decisionLabel}，已排入${chiefHandoff ? ' Chief 队列等待执行' : '原会话队列等待 Agent 处理'}`;
        } else if (effectiveWakeStatus === 'question_dispatched' || data.questionDispatched) {
          feedbackMsg = `已将回答发送给助手：${decisionLabel}`;
        } else if (effectiveWakeStatus === 'approval_dispatched' || data.approvalDispatched) {
          feedbackMsg = `已提交决策：${decisionLabel}，已通知 Agent 继续执行`;
        } else if (effectiveWakeStatus === 'dispatch_failed') {
          feedbackType = 'error';
          feedbackMsg = `已提交决策：${decisionLabel}，但未能送达${chiefHandoff ? ' Chief' : '宿主机'}${effectiveWakeError ? `：${effectiveWakeError}` : (chiefHandoff ? '，请点击重试' : '，请点击重试或前往原会话')}`;
        } else if (effectiveWakeStatus === 'forbidden') {
          feedbackType = 'error';
          feedbackMsg = `已提交决策：${decisionLabel}，但当前账号无权唤醒${chiefHandoff ? ' Chief' : '原会话'}${effectiveWakeError ? `：${effectiveWakeError}` : ''}`;
        } else if (effectiveWakeStatus === 'write_back_only') {
          feedbackType = 'warning';
          feedbackMsg = `已提交决策：${decisionLabel}（已写入原会话，未自动唤醒）`;
        } else if (data.alreadyResolved) {
          feedbackMsg = '该事项已处理';
        } else if (effectiveWakeStatus === 'skipped' && hasWakeTarget) {
          feedbackType = 'warning';
          feedbackMsg = `已提交决策：${decisionLabel}（未自动唤醒原会话${effectiveWakeError ? `：${effectiveWakeError}` : ''}）`;
        }
      }
      setFeedback(feedbackType, feedbackMsg, updated?.dispatchedSessions);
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

  async function retryWakeDecision(id, decision) {
    if (!id || state.submittingIds.has(id) || typeof root.fetch !== 'function') return null;
    state.submittingIds.add(id);
    if (state.open) renderDrawer();
    try {
      const { res, data } = await postJson(`/api/decisions/${encodeURIComponent(id)}/resolve`, { action: 'retry_wake' });
      if (!res || !res.ok || !data || data.ok === false) {
        setFeedback('error', (data && data.error) || '重新唤醒失败，请稍后重试');
        return null;
      }
      const updated = data.decision && typeof data.decision === 'object' ? data.decision : null;
      const effectiveWakeStatus = (updated && updated.wakeStatus) || data.sessionWakeStatus || '';
      const effectiveWakeError = (updated && updated.wakeError) || data.wakeError || '';
      state.decisions = state.decisions.map((item) => {
        if (!item || getDecisionId(item) !== id) return item;
        return updated ? { ...item, ...updated } : { ...item, ...(effectiveWakeStatus ? { wakeStatus: effectiveWakeStatus } : {}), wakeError: effectiveWakeError };
      });
      const chiefHandoff = decision.category === 'chief_handoff';
      if (effectiveWakeStatus === 'dispatched' || data.turnDispatched) setFeedback('success', chiefHandoff ? '已重新唤醒 Chief' : '已重新唤醒原会话 Agent');
      else if (effectiveWakeStatus === 'queued' || data.turnQueued) setFeedback('success', chiefHandoff ? '已排入 Chief 队列等待执行' : '已排入原会话队列等待 Agent 处理');
      else if (effectiveWakeStatus === 'approval_dispatched' || data.approvalDispatched) setFeedback('success', '已重新发送审批指令至宿主机');
      else if (effectiveWakeStatus === 'question_dispatched' || data.questionDispatched) setFeedback('success', '已回复助手继续执行');
      else if (chiefHandoff) setFeedback('error', `重试派发 Chief 失败${effectiveWakeError ? `：${effectiveWakeError}` : '，请稍后重试'}`);
      else setFeedback('error', `${decision.approvalId ? '重新发送审批失败' : '重新唤醒原会话失败'}${effectiveWakeError ? `：${effectiveWakeError}` : '，请前往原会话处理'}`);
      if (state.open) renderDrawer();
      return data;
    } catch {
      setFeedback('error', '网络异常，重新唤醒失败');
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
    if (drawerRefs?.backdrop) drawerRefs.backdrop.classList.add('hidden');
  }

  function reset() {
    refreshSeq += 1;
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    Object.assign(state, { decisions: [], pendingCount: 0, activeFilter: 'all', bulkConfirmOpen: false, bulkRunning: false, loading: false, feedback: null });
    state.submittingIds.clear();
    root.HumanDecisionsWorkOrders?.reset?.();
    close();
    updateBadge();
  }

  function getState() {
    return {
      open: state.open, activeTab: state.activeTab, loading: state.loading, pendingCount: state.pendingCount,
      decisions: state.decisions.slice(), submittingIds: Array.from(state.submittingIds),
      feedback: state.feedback ? { ...state.feedback } : null,
    };
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      const editing = typeof document !== 'undefined' && document.activeElement?.hasAttribute?.('data-hd-rework-input');
      if (isAppVisible() && isDocumentVisible() && !editing) refresh({ silent: true });
    }, POLL_INTERVAL_MS);
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const btn = document.getElementById('human-decisions-btn');
    if (btn) btn.addEventListener('click', () => { if (state.open) close(); else open(); });
    document.addEventListener('keydown', (event) => { if (state.open && event && event.key === 'Escape') close(); });
    document.addEventListener('visibilitychange', () => { if (isDocumentVisible() && isAppVisible()) refresh(); });
    startPolling();
    updateBadge();
    if (isAppVisible()) refresh();
  }

  function applyApprovalDecision(appState, env, targetSid, { active = false, onCleared } = {}) {
    refresh({ silent: true });
    if (!appState || !env) return false;
    if (!active) {
      if (targetSid && appState.sessionAttention?.get(targetSid)?.kind === 'approval') {
        appState.sessionAttention.delete(targetSid);
        return true;
      }
      return false;
    }
    const decidedId = env.payload && env.payload.approvalId;
    if (appState.pendingApproval && (!decidedId || appState.pendingApproval.approvalId === decidedId)) {
      appState.pendingApproval = null;
      if (targetSid && !appState.pendingQuestion) appState.sessionAttention?.delete(targetSid);
      if (typeof onCleared === 'function') onCleared();
      return true;
    }
    return false;
  }

  root.HumanDecisionsUi = { refresh, open, close, reset, getState, findPendingQuestionForSession, onSync, applyApprovalDecision, setSessionHandler, bindAppNavigation, jumpToSourceSession };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof window !== 'undefined' ? window : globalThis);
