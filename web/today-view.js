(function (root) {
  'use strict';

  const FAILURE_LABELS = Object.freeze({
    quota: '配额不足',
    rateLimit: '触发限流',
    auth: '认证异常',
    network: '网络超时',
    overloaded: '服务过载',
  });

  function formatFailureLabel(failure) {
    if (!failure || typeof failure !== 'object') return '';
    const base = FAILURE_LABELS[failure.kind] || '';
    const retries = Number(failure.retries) > 0 ? ` · 重试 ${failure.retries} 次` : '';
    return base ? `${base}${retries}` : (retries ? `重试 ${failure.retries} 次` : '');
  }

  function formatShortTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function makeEl(doc, tag, text, className) {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function initTodayView({
    doc = typeof document !== 'undefined' ? document : null,
    opener = null,
    onNavigate = null,
    selectSession = null,
    toggleSidebar = null,
    openWorkOrderDetail = null,
    fetchFn = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  } = {}) {
    const navigate = typeof onNavigate === 'function'
      ? onNavigate
      : (async ({ sessionId, roomId, workOrderId } = {}) => {
        const targetSid = sessionId || roomId;
        if (!targetSid || typeof selectSession !== 'function') return;
        await selectSession(targetSid);
        if (typeof toggleSidebar === 'function') toggleSidebar(false);
        if (workOrderId && typeof openWorkOrderDetail === 'function') openWorkOrderDetail(workOrderId);
      });
    const trigger = opener || (doc && doc.getElementById('today-digest-open'));
    if (!doc || !trigger) {
      return { open: () => {}, close: () => {}, reset: () => {} };
    }

    const panel = makeEl(doc, 'dialog', '', 'today-digest-panel');
    panel.lang = 'zh-CN';
    const heading = makeEl(doc, 'div', '', 'today-digest-heading');
    const title = makeEl(doc, 'h2', '今日摘要');
    title.id = 'today-digest-title';
    panel.setAttribute('aria-labelledby', title.id);
    const closeBtn = makeEl(doc, 'button', '关闭', 'btn-ghost-sm');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => panel.close());
    heading.append(title, closeBtn);

    const controls = makeEl(doc, 'div', '', 'today-digest-controls');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '摘要时间范围');

    let currentDays = 1;
    let activeController = null;
    const rangeButtons = new Map([
      [1, makeEl(doc, 'button', '今天', 'btn-ghost-sm')],
      [3, makeEl(doc, 'button', '近 3 天', 'btn-ghost-sm')],
      [7, makeEl(doc, 'button', '近 7 天', 'btn-ghost-sm')],
    ]);
    for (const [days, btn] of rangeButtons) {
      btn.type = 'button';
      btn.addEventListener('click', () => { void load(days); });
      controls.appendChild(btn);
    }
    const refreshBtn = makeEl(doc, 'button', '刷新', 'btn-ghost-sm');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { void load(currentDays); });
    controls.appendChild(refreshBtn);

    const status = makeEl(doc, 'p', '', 'today-digest-status');
    status.setAttribute('role', 'status');
    const body = makeEl(doc, 'div', '', 'today-digest-body');

    panel.append(heading, controls, status, body);
    doc.body.appendChild(panel);

    function clear() {
      activeController?.abort();
      activeController = null;
      status.textContent = '';
      body.replaceChildren();
    }

    function renderItemButton(item, variant) {
      const btn = makeEl(doc, 'button', '', `today-item-btn${variant ? ` is-${variant}` : ''}`);
      btn.type = 'button';
      const head = makeEl(doc, 'div', '', 'today-item-head');
      head.append(
        makeEl(doc, 'span', item.title || '未命名', 'today-item-title'),
        makeEl(doc, 'span', formatShortTime(item.updatedAt), 'today-item-time'),
      );
      btn.appendChild(head);
      if (item.summary) {
        btn.appendChild(makeEl(doc, 'p', item.summary, 'today-item-summary'));
      }
      const chips = [];
      if (item.status === 'pending_approval') {
        chips.push({ text: '待审批', cls: 'is-attention' });
      } else if (item.status === 'pending_question') {
        chips.push({ text: '待回答', cls: 'is-attention' });
      }
      const failureLabel = formatFailureLabel(item.failure);
      if (failureLabel) {
        chips.push({ text: failureLabel, cls: 'is-danger' });
      }
      if (item.hostId) {
        chips.push({ text: item.hostId, cls: '' });
      }
      if (chips.length > 0) {
        const chipRow = makeEl(doc, 'div', '', 'today-chip-row');
        for (const c of chips) {
          chipRow.appendChild(makeEl(doc, 'span', c.text, `today-chip${c.cls ? ` ${c.cls}` : ''}`));
        }
        btn.appendChild(chipRow);
      }
      btn.addEventListener('click', () => {
        if (panel.open) panel.close();
        void navigate({
          sessionId: item.sessionId || item.roomId || '',
          roomId: item.roomId || '',
          workOrderId: item.workOrderId || '',
          kind: item.kind || '',
        });
      });
      return btn;
    }

    function renderBucket(titleText, entries, variant, emptyHint) {
      const section = makeEl(doc, 'section', '', 'today-bucket');
      const headingEl = makeEl(doc, 'h3', '', 'today-bucket-title');
      headingEl.append(
        makeEl(doc, 'span', titleText),
        makeEl(doc, 'span', String(entries.length), 'today-bucket-count'),
      );
      section.appendChild(headingEl);
      if (!entries.length) {
        section.appendChild(makeEl(doc, 'p', emptyHint, 'today-empty-hint'));
        return section;
      }
      const list = makeEl(doc, 'div', '', 'today-item-list');
      for (const entry of entries) {
        list.appendChild(renderItemButton(entry, variant));
      }
      section.appendChild(list);
      return section;
    }

    function renderDigest(data) {
      body.replaceChildren();
      const running = Array.isArray(data.running) ? data.running : [];
      const attention = Array.isArray(data.attention) ? data.attention : [];
      const items = Array.isArray(data.items) ? data.items : [];
      const quiet = Array.isArray(data.quiet) ? data.quiet : [];

      if (running.length > 0) {
        const bar = makeEl(doc, 'div', '', 'today-running-bar');
        const pill = makeEl(doc, 'span', '', 'today-running-pill');
        pill.append(makeEl(doc, 'span', '', 'today-running-dot'), makeEl(doc, 'span', `正在运行 ${running.length} 项`));
        bar.appendChild(pill);
        body.appendChild(bar);
        const runningList = makeEl(doc, 'div', '', 'today-item-list');
        for (const entry of running) {
          runningList.appendChild(renderItemButton(entry, 'running'));
        }
        body.appendChild(runningList);
      }

      body.appendChild(renderBucket('需要你关注', attention, 'attention', '暂无阻塞、失败或待审批项'));
      body.appendChild(renderBucket('今日动态', items, '', '该时间范围内暂无新增动态'));

      if (quiet.length > 0) {
        const details = makeEl(doc, 'details', '', 'today-quiet-details');
        const summary = makeEl(doc, 'summary');
        summary.append(
          makeEl(doc, 'span', `已折叠静默运行（${quiet.length}）`),
          makeEl(doc, 'span', '展开', 'today-bucket-count'),
        );
        details.appendChild(summary);
        const list = makeEl(doc, 'div', '', 'today-item-list');
        for (const entry of quiet) {
          list.appendChild(renderItemButton(entry, ''));
        }
        details.appendChild(list);
        body.appendChild(details);
      }
    }

    async function load(days = 1) {
      clear();
      currentDays = days;
      for (const [val, btn] of rangeButtons) {
        btn.setAttribute('aria-pressed', String(val === days));
      }
      if (!fetchFn) {
        status.textContent = '当前环境无法请求摘要接口。';
        return;
      }
      const controller = new AbortController();
      activeController = controller;
      status.textContent = '正在生成今日摘要…';
      try {
        const tzOffsetMin = -new Date().getTimezoneOffset();
        const url = `/api/today?days=${encodeURIComponent(String(days))}&tz=${encodeURIComponent(String(tzOffsetMin))}`;
        const res = await fetchFn(url, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (activeController !== controller) return;
        status.textContent = data.date ? `${data.date} · 近 ${data.days || days} 天` : '';
        renderDigest(data);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (activeController !== controller) return;
        status.textContent = '今日摘要暂时不可用，请稍后重试。';
      }
    }

    panel.addEventListener('close', () => {
      if (!panel.open) clear();
    });

    function open() {
      if (panel.open) return;
      if (typeof panel.showModal === 'function') panel.showModal();
      void load(currentDays);
    }

    function close() {
      if (panel.open) panel.close();
    }

    function reset() {
      clear();
      close();
    }

    trigger.addEventListener('click', open);
    return { open, close, reset, load };
  }

  let activeController = null;
  function init(options = {}) {
    if (activeController) return activeController;
    activeController = initTodayView(options);
    return activeController;
  }

  const api = {
    FAILURE_LABELS,
    formatFailureLabel,
    init,
    initTodayView,
    open: () => activeController?.open(),
    close: () => activeController?.close(),
    reset: () => activeController?.reset(),
  };

  if (root && typeof root === 'object') {
    root.HubTodayView = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
