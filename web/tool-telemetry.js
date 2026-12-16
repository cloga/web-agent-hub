(() => {
  'use strict';

  const kinds = Object.freeze({
    not_found: '未找到（404 类）',
    auth_or_permission: '认证或权限',
    timeout: '超时',
    rate_limit: '限流',
    schema_or_validation: '参数或校验',
    network_or_upstream: '网络或上游',
    tool_error: '工具错误',
  });
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const safeKind = (value) => typeof value === 'string' && Object.hasOwn(kinds, value) ? value : '';
  const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
  const percent = (value) => `${Number.isFinite(value) ? (value * 100).toFixed(1) : '0.0'}%`;
  const duration = (value) => !Number.isFinite(value) ? '—' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`;

  function badge(text, benign) {
    return make('span', text, `tool-telemetry-badge ${benign ? 'is-benign' : 'is-actionable'}`);
  }

  function decorateStep(node, step) {
    const kind = step?.status === 'failed' && safeKind(step.errorKind);
    if (kind) node.appendChild(badge(kinds[kind], kind === 'not_found'));
  }

  function decorateMessage(node, meta) {
    const notFound = count(meta?.failureKinds?.not_found);
    const actionable = count(meta?.actionableToolFailures);
    if (notFound) node.appendChild(badge(`${notFound} 次未找到`, true));
    if (actionable) {
      const chip = badge(`${actionable} 次需处理`, false);
      chip.title = Object.keys(kinds).filter((kind) => kind !== 'not_found' && count(meta.failureKinds?.[kind]))
        .map((kind) => `${kinds[kind]} ${meta.failureKinds[kind]}`).join(' · ');
      node.appendChild(chip);
    }
  }

  const opener = document.getElementById('tool-telemetry-open');
  let reset = () => {};
  window.HubToolTelemetry = { safeKind, decorateStep, decorateMessage, reset: () => reset() };
  if (!opener) return;

  const panel = make('dialog', '', 'tool-telemetry-panel');
  panel.lang = 'zh-CN';
  const title = make('h2', '工具遥测');
  title.id = 'tool-telemetry-title';
  panel.setAttribute('aria-labelledby', title.id);
  const close = make('button', '关闭', 'btn-ghost-sm');
  close.type = 'button';
  close.addEventListener('click', () => panel.close());
  const heading = make('div', '', 'tool-telemetry-heading');
  heading.append(title, close);
  const controls = make('div', '', 'tool-telemetry-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', '统计时间范围');
  const status = make('p', '', 'tool-telemetry-status');
  status.setAttribute('role', 'status');
  const results = make('div', '', 'tool-telemetry-results');
  panel.append(heading, controls, status, results);
  document.body.appendChild(panel);

  let active;
  const buttons = new Map([[24, make('button', '24h', 'btn-ghost-sm')], [168, make('button', '7d', 'btn-ghost-sm')]]);
  for (const [hours, button] of buttons) {
    button.type = 'button';
    button.addEventListener('click', () => { void load(hours); });
    controls.appendChild(button);
  }
  function clear() {
    active?.abort();
    active = null;
    results.replaceChildren();
    status.textContent = '';
  }
  panel.addEventListener('close', () => { if (!panel.open) clear(); });
  reset = () => {
    clear();
    if (panel.open) panel.close();
  };
  opener.addEventListener('click', () => {
    if (panel.open) return;
    title.textContent = opener.title;
    title.lang = document.documentElement.lang;
    panel.showModal();
    void load(24);
  });

  function leaderboard(titleText, rows, format) {
    const section = make('section');
    section.appendChild(make('h3', titleText));
    if (!Array.isArray(rows) || !rows.length) {
      section.appendChild(make('p', '暂无样本'));
      return section;
    }
    const list = make('ol', '', 'tool-telemetry-leaders');
    for (const row of rows.slice(0, 8)) {
      const item = make('li');
      item.append(make('strong', row.tool), make('span', format(row)));
      list.appendChild(item);
    }
    section.appendChild(list);
    return section;
  }

  async function load(hours) {
    clear();
    const controller = new AbortController();
    active = controller;
    for (const [value, button] of buttons) button.setAttribute('aria-pressed', String(hours === value));
    status.textContent = '正在读取工具遥测…';
    try {
      const res = await fetch(`/api/tool-telemetry?windowHours=${hours}`, {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      });
      if (active !== controller || !panel.open) return;
      if (!res.ok) {
        status.textContent = res.status === 401 ? '登录已失效，请重新登录。'
          : res.status === 403 ? '当前身份无权查看工具遥测。' : '暂时无法读取工具遥测。';
        return;
      }
      const data = await res.json();
      if (active !== controller || !panel.open) return;
      if (!count(data.totals.calls)) {
        status.textContent = data.truncated ? '扫描范围内暂无样本（已达到扫描上限）。' : '该时间范围内暂无工具样本。';
        return;
      }
      const totals = data.totals;
      status.textContent = `${count(data.sampledTurns)} 轮 · ${count(totals.calls)} 次调用 · 失败率 ${percent(totals.failureRate)}`;
      const overview = make('div', '', 'tool-telemetry-controls');
      overview.append(badge(`未找到 ${count(totals.notFoundFailures)}`, true),
        badge(`需处理 ${count(totals.actionableFailures)}`, false));
      results.append(overview,
        leaderboard('需处理失败', data.topFailing, (row) =>
          `${count(row.actionableFailures)} / ${count(row.calls)} · ${percent(row.actionableFailureRate)} · 未找到 ${count(row.notFoundFailures)}`),
        leaderboard('工具延迟（P95 估算）', data.topSlow, (row) =>
          `P95 ${duration(row.p95Ms)} · 平均 ${duration(row.avgMs)} · 最长 ${duration(row.maxMs)}`));
      if (data.truncated || data.partialTurns) results.appendChild(make('p', '统计为有界样本；部分调用未纳入。'));
    } catch (error) {
      if (active !== controller || controller.signal.aborted) return;
      console.warn('Tool telemetry request failed.', error.name);
      status.textContent = '暂时无法读取工具遥测。';
    }
  }
})();
