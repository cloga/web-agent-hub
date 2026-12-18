(() => {
  'use strict';

  const strip = document.getElementById('sm-pr-metrics-strip');
  const modal = document.getElementById('sm-ledger-modal');
  const app = document.getElementById('app-view');
  if (!strip || !modal || !app) return;

  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const phases = [
    ['codingMs', '开发至 PR 就绪'], ['waitVerifyMs', '等待验收（含 CI）'],
    ['reviewReworkMs', '审校与返工'], ['releaseMs', '发布确认'],
  ];
  const missing = '—';
  const percentage = (value) => `${Number(value.toFixed(1))}%`;
  const duration = (ms) => {
    if (!Number.isFinite(ms)) return missing;
    if (ms === 0) return '0秒';
    if (ms < 1000) return '<1秒';
    if (ms < 60000) return `${Math.round(ms / 1000)}秒`;
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes}分`;
    const hours = Math.floor(minutes / 60);
    return `${hours}时${minutes % 60 ? `${minutes % 60}分` : ''}`;
  };

  const toolbar = make('div', '', 'pr-metrics-toolbar');
  toolbar.append(make('strong', 'PR 交付'));
  const windows = make('div', '', 'pr-metrics-windows');
  windows.setAttribute('role', 'group');
  windows.setAttribute('aria-label', '统计窗口');
  const buttons = new Map();
  for (const [hours, label] of [[24, '24h'], [168, '7d']]) {
    const button = make('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(hours === 24));
    button.addEventListener('click', () => {
      if (hours === windowHours) return;
      windowHours = hours;
      for (const [size, item] of buttons) item.setAttribute('aria-pressed', String(size === hours));
      void load();
    });
    buttons.set(hours, button);
    windows.append(button);
  }
  toolbar.append(windows);
  const status = make('p', '', 'pr-metrics-status');
  status.setAttribute('role', 'status');
  const summary = make('div', '', 'pr-metrics-summary');
  const breakdown = make('div', '', 'pr-metrics-breakdown');
  breakdown.id = 'sm-pr-metrics-breakdown';
  const details = make('button', '阶段明细', 'pr-metrics-details');
  details.type = 'button';
  details.setAttribute('aria-controls', breakdown.id);
  let expanded = false;
  const toggleDetails = (next) => {
    expanded = next;
    details.setAttribute('aria-expanded', String(expanded));
    breakdown.hidden = !expanded || details.hidden;
  };
  details.addEventListener('click', () => toggleDetails(!expanded));
  const header = make('div', '', 'pr-metrics-header');
  header.append(toolbar, summary, details);
  strip.append(header, status, breakdown);

  let windowHours = 24;
  let active;
  const visible = () => modal.dataset.inboxScope !== 'project' && !modal.classList.contains('hidden') && !app.classList.contains('hidden');

  function badge(comparison) {
    const labels = { improved: '改善', regressed: '回退', flat: '持平', insufficient_data: '不可比' };
    const trend = comparison?.trend;
    const pct = comparison?.deltaPct;
    const delta = Number.isFinite(pct) ? ` ${pct > 0 ? '+' : ''}${percentage(pct)}` : '';
    const node = make('small', `${labels[trend] || '不可比'}${delta}`, 'pr-metrics-badge');
    if (Object.hasOwn(labels, trend)) node.dataset.trend = trend;
    node.title = '与上一等长窗口相比';
    return node;
  }

  function metric(label, value, comparison) {
    const item = make('span', '', 'pr-metrics-metric');
    item.append(make('span', label), make('strong', value));
    if (comparison) item.append(badge(comparison));
    return item;
  }

  function clear(message = '', error = false) {
    summary.replaceChildren();
    summary.removeAttribute('title');
    breakdown.replaceChildren();
    details.hidden = true;
    breakdown.hidden = true;
    status.textContent = message;
    status.classList.toggle('pr-metrics-error', error);
    status.hidden = !message;
  }

  function render(data) {
    const { current, comparison } = data;
    status.textContent = current.mergedCount ? '' : '该窗口暂无已合入 PR 样本';
    status.hidden = Boolean(current.mergedCount);
    summary.title = `${current.mergedCount} 个已合入 PR`;
    const stalled = metric('滞留 >2h', Number.isInteger(data.stalledOpenPrCount) ? String(data.stalledOpenPrCount) : missing);
    stalled.title = data.stalledOpenPrAsOf
      ? `数据来自巡检缓存（${new Date(data.stalledOpenPrAsOf).toLocaleString()}）`
      : '暂无完整巡检数据';
    summary.replaceChildren(
      metric('端到端 P50', duration(current.totalMs.p50Ms), comparison.totalP50),
      metric('P90', duration(current.totalMs.p90Ms), comparison.totalP90),
      metric('一轮过审', Number.isFinite(current.firstPassRate) ? percentage(current.firstPassRate * 100) : missing),
      stalled,
    );
    details.hidden = current.mergedCount === 0;
    toggleDetails(expanded);
    if (details.hidden) return;
    const maximum = Math.max(1, ...phases.map(([key]) => current[key].p50Ms ?? 0));
    for (const [key, name] of phases) {
      const { p50Ms, p90Ms } = current[key];
      const row = make('div', '', 'pr-metrics-phase');
      row.append(make('strong', name), make('span', `P50 ${duration(p50Ms)} · P90 ${duration(p90Ms)}`));
      if (Number.isFinite(p50Ms)) {
        const bar = make('meter');
        bar.max = maximum;
        bar.value = p50Ms;
        bar.setAttribute('aria-hidden', 'true');
        row.append(bar);
      }
      breakdown.append(row);
    }
  }

  async function load() {
    if (!visible()) return;
    active?.abort();
    const request = new AbortController();
    active = request;
    clear('正在读取 PR 交付数据…');
    try {
      const response = await fetch(`/api/super-master/pr-metrics?windowHours=${windowHours}`, {
        credentials: 'same-origin', cache: 'no-store', signal: request.signal,
      });
      if (request.signal.aborted || !visible()) return;
      if (response.status === 401 || response.status === 403) {
        clear(response.status === 401 ? '登录已失效，请重新登录后刷新。' : '当前身份无权查看 PR 交付数据。', true);
        return;
      }
      if (!response.ok) throw new Error(`PR metrics HTTP ${response.status}`);
      const data = await response.json();
      if (request.signal.aborted || !visible()) return;
      if (data.ok !== true) throw new Error('Invalid PR metrics response');
      render(data);
    } catch (error) {
      if (request.signal.aborted || !visible()) return;
      console.warn('[pr-metrics]', error.name);
      clear('暂时无法读取 PR 交付数据，请刷新重试。', true);
    } finally {
      if (active === request) active = undefined;
    }
  }

  function reset() {
    active?.abort();
    clear();
    toggleDetails(false);
  }

  let open = false;
  const observeVisibility = () => {
    const next = visible();
    if (open === next) return;
    open = next;
    if (open) void load();
    else reset();
  };
  const observer = new MutationObserver(observeVisibility);
  observer.observe(modal, { attributes: true, attributeFilter: ['class', 'data-inbox-scope'] });
  observer.observe(app, { attributes: true, attributeFilter: ['class'] });
  document.getElementById('sm-ledger-refresh-btn')?.addEventListener('click', load);
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && visible()) void load();
  });
  clear();
  observeVisibility();
})();
