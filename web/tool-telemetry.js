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
  const duration = (value) => !Number.isFinite(value) ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
  const compactNum = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(Math.round(n));
  };
  const compactBytes = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (n >= 1024 * 1024) {
      const mb = n / (1024 * 1024);
      return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, '')} MB`;
    }
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${Math.round(n)} B`;
  };
  const money = (value, currency = 'USD') => {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const prefix = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : currency === 'EUR' ? '€' : `${currency} `;
    return `${prefix}${n >= 100 ? n.toFixed(1) : n.toFixed(2)}`;
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const makeSvg = (tag, attrs = {}, text = '') => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text) node.textContent = text;
    return node;
  };
  const healthMeta = Object.freeze({
    normal: { label: '消费正常', cls: 'is-healthy' },
    elevated: { label: '消费偏高', cls: 'is-elevated' },
    spike: { label: '异常飙升', cls: 'is-actionable' },
    no_data: { label: '暂无费用', cls: 'is-benign' },
  });

  function badge(text, benign) {
    return make('span', text, `tool-telemetry-badge ${benign ? 'is-benign' : 'is-actionable'}`);
  }

  function decorateStep(node, step) {
    const kind = step?.status === 'failed' && safeKind(step.errorKind);
    if (kind) node.appendChild(badge(kinds[kind], kind === 'not_found'));
  }

  // Keep the existing caller compatible; message footers do not display tool failures.
  function decorateMessage() {}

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
  const tabs = make('div', '', 'tool-telemetry-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '遥测视图');
  const tabTools = make('button', '工具遥测', 'btn-ghost-sm');
  tabTools.type = 'button';
  tabTools.setAttribute('role', 'tab');
  const tabHealth = make('button', '轮次健康', 'btn-ghost-sm');
  tabHealth.type = 'button';
  tabHealth.setAttribute('role', 'tab');
  const tabCost = make('button', 'Azure 费用', 'btn-ghost-sm');
  tabCost.type = 'button';
  tabCost.setAttribute('role', 'tab');
  const tabVolcCost = make('button', '火山引擎费用', 'btn-ghost-sm');
  tabVolcCost.type = 'button';
  tabVolcCost.setAttribute('role', 'tab');
  tabs.append(tabTools, tabHealth, tabCost, tabVolcCost);

  const controls = make('div', '', 'tool-telemetry-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', '统计时间范围');
  const healthControls = make('div', '', 'tool-telemetry-controls');
  healthControls.setAttribute('role', 'group');
  healthControls.setAttribute('aria-label', '轮次健康时间范围');
  healthControls.hidden = true;
  const costControls = make('div', '', 'tool-telemetry-controls');
  costControls.setAttribute('role', 'group');
  costControls.setAttribute('aria-label', '费用时间范围');
  costControls.hidden = true;
  const status = make('p', '', 'tool-telemetry-status');
  status.setAttribute('role', 'status');
  const results = make('div', '', 'tool-telemetry-results');
  panel.append(heading, tabs, controls, healthControls, costControls, status, results);
  document.body.appendChild(panel);

  let active;
  let activeTab = 'tools';
  let currentHealthHours = 24;
  let currentCostDays = 14;
  let currentCostProvider = 'azure';
  const buttons = new Map([[24, make('button', '24h', 'btn-ghost-sm')], [168, make('button', '7d', 'btn-ghost-sm')]]);
  for (const [hours, button] of buttons) {
    button.type = 'button';
    button.addEventListener('click', () => { void load(hours); });
    controls.appendChild(button);
  }
  const healthButtons = new Map([
    [24, make('button', '24h', 'btn-ghost-sm')],
    [72, make('button', '72h', 'btn-ghost-sm')],
    [168, make('button', '7d', 'btn-ghost-sm')],
  ]);
  for (const [hours, button] of healthButtons) {
    button.type = 'button';
    button.addEventListener('click', () => { void loadTurnHealth(hours); });
    healthControls.appendChild(button);
  }
  const healthRefreshBtn = make('button', '刷新', 'btn-ghost-sm');
  healthRefreshBtn.type = 'button';
  healthRefreshBtn.addEventListener('click', () => { void loadTurnHealth(currentHealthHours); });
  healthControls.appendChild(healthRefreshBtn);

  const costDayButtons = new Map([[14, make('button', '14d', 'btn-ghost-sm')], [30, make('button', '30d', 'btn-ghost-sm')]]);
  for (const [days, button] of costDayButtons) {
    button.type = 'button';
    button.addEventListener('click', () => { void loadCost(days, false, currentCostProvider); });
    costControls.appendChild(button);
  }
  const costRefreshBtn = make('button', '刷新', 'btn-ghost-sm');
  costRefreshBtn.type = 'button';
  costRefreshBtn.addEventListener('click', () => { void loadCost(currentCostDays, true, currentCostProvider); });
  costControls.appendChild(costRefreshBtn);

  function setTab(nextTab) {
    activeTab = nextTab;
    const isTools = nextTab === 'tools';
    const isHealth = nextTab === 'turn-health';
    const isAzureCost = nextTab === 'cost';
    const isVolcCost = nextTab === 'volcengine-cost';
    const isAnyCost = isAzureCost || isVolcCost;
    if (isAzureCost) currentCostProvider = 'azure';
    if (isVolcCost) currentCostProvider = 'volcengine';
    tabTools.setAttribute('aria-selected', String(isTools));
    tabTools.setAttribute('aria-pressed', String(isTools));
    tabHealth.setAttribute('aria-selected', String(isHealth));
    tabHealth.setAttribute('aria-pressed', String(isHealth));
    tabCost.setAttribute('aria-selected', String(isAzureCost));
    tabCost.setAttribute('aria-pressed', String(isAzureCost));
    tabVolcCost.setAttribute('aria-selected', String(isVolcCost));
    tabVolcCost.setAttribute('aria-pressed', String(isVolcCost));
    controls.hidden = !isTools;
    healthControls.hidden = !isHealth;
    costControls.hidden = !isAnyCost;
  }
  tabTools.addEventListener('click', () => {
    if (activeTab === 'tools') return;
    setTab('tools');
    void load(24);
  });
  tabHealth.addEventListener('click', () => {
    if (activeTab === 'turn-health') return;
    setTab('turn-health');
    void loadTurnHealth(currentHealthHours);
  });
  tabCost.addEventListener('click', () => {
    if (activeTab === 'cost') return;
    setTab('cost');
    void loadCost(currentCostDays, false, 'azure');
  });
  tabVolcCost.addEventListener('click', () => {
    if (activeTab === 'volcengine-cost') return;
    setTab('volcengine-cost');
    void loadCost(currentCostDays, false, 'volcengine');
  });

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
    setTab('tools');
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
        badge(`非 404 失败 ${count(totals.actionableFailures)}`, false));
      results.append(overview,
        leaderboard('非 404 失败', data.topFailing, (row) =>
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

  function renderCostChart(daily, currency, baselineCost, dailyBudget, { providerLabel = 'Azure', timezone = 'UTC' } = {}) {
    const section = make('section', '', 'cost-trend-section');
    section.appendChild(make('h3', `每日消费趋势（${timezone}）`));
    if (!Array.isArray(daily) || !daily.length) {
      section.appendChild(make('p', '暂无每日消费数据'));
      return section;
    }
    const maxVal = Math.max(
      ...daily.map((d) => Number(d.cost) || 0),
      Number(baselineCost) || 0,
      Number(dailyBudget) || 0,
      0.01,
    );
    const viewW = 600;
    const viewH = 148;
    const padL = 4;
    const padR = 4;
    const padT = 14;
    const padB = 22;
    const plotW = viewW - padL - padR;
    const plotH = viewH - padT - padB;
    const step = plotW / daily.length;
    const barW = Math.max(4, Math.min(24, step * 0.68));
    const yOf = (val) => padT + plotH - Math.max(0, Math.min(1, val / maxVal)) * plotH;

    const svg = makeSvg('svg', {
      class: 'cost-trend-svg',
      viewBox: `0 0 ${viewW} ${viewH}`,
      role: 'img',
      'aria-label': `近 ${daily.length} 天每日 ${providerLabel} 消费趋势`,
    });
    svg.appendChild(makeSvg('line', {
      class: 'cost-axis-line', x1: padL, y1: padT + plotH, x2: viewW - padR, y2: padT + plotH,
    }));

    if (Number.isFinite(baselineCost) && baselineCost > 0) {
      const yBase = yOf(baselineCost);
      svg.appendChild(makeSvg('line', {
        class: 'cost-baseline-line', x1: padL, y1: yBase.toFixed(1), x2: viewW - padR, y2: yBase.toFixed(1),
      }));
    }
    if (Number.isFinite(dailyBudget) && dailyBudget > 0) {
      const yBudget = yOf(dailyBudget);
      svg.appendChild(makeSvg('line', {
        class: 'cost-budget-line', x1: padL, y1: yBudget.toFixed(1), x2: viewW - padR, y2: yBudget.toFixed(1),
      }));
    }

    daily.forEach((entry, idx) => {
      const cost = Number(entry.cost) || 0;
      const h = cost > 0 ? Math.max(2, (cost / maxVal) * plotH) : 1;
      const x = padL + idx * step + (step - barW) / 2;
      const y = padT + plotH - h;
      const isSpike = (Number.isFinite(dailyBudget) && dailyBudget > 0 && cost > dailyBudget)
        || (Number.isFinite(baselineCost) && baselineCost > 0 && cost >= baselineCost * 2.5 && cost - baselineCost >= 1);
      const cls = `cost-bar${entry.partial ? ' is-partial' : ''}${isSpike ? ' is-spike' : ''}`;
      const rect = makeSvg('rect', {
        class: cls,
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: h.toFixed(1),
        rx: 2,
      });
      rect.appendChild(makeSvg('title', {}, `${entry.date}${entry.partial ? '（今日未完结）' : ''}：${money(cost, currency)}`));
      svg.appendChild(rect);
    });

    const firstDate = String(daily[0]?.date || '').slice(5);
    const midDate = String(daily[Math.floor(daily.length / 2)]?.date || '').slice(5);
    const lastDate = String(daily[daily.length - 1]?.date || '').slice(5);
    svg.appendChild(makeSvg('text', { class: 'cost-axis-label', x: padL, y: viewH - 4 }, firstDate));
    svg.appendChild(makeSvg('text', { class: 'cost-axis-label', x: (viewW / 2).toFixed(1), y: viewH - 4, 'text-anchor': 'middle' }, midDate));
    svg.appendChild(makeSvg('text', { class: 'cost-axis-label', x: viewW - padR, y: viewH - 4, 'text-anchor': 'end' }, lastDate));
    svg.appendChild(makeSvg('text', { class: 'cost-axis-label', x: viewW - padR, y: 10, 'text-anchor': 'end' }, `峰值 ${money(maxVal, currency)}`));

    section.appendChild(svg);
    const legend = make('p', '虚线：历史中位基线 · 末日浅色柱为今日实时累计', 'cost-trend-legend');
    if (Number.isFinite(dailyBudget) && dailyBudget > 0) {
      legend.textContent = `虚线：基线 ${money(baselineCost, currency)} · 红线：日预算 ${money(dailyBudget, currency)} · 末日浅色柱为今日实时累计`;
    }
    section.appendChild(legend);
    return section;
  }

  function renderCostUnconfigured(data, provider = 'azure') {
    const isVolc = provider === 'volcengine';
    status.textContent = isVolc
      ? '尚未配置火山引擎费用中心只读凭据。'
      : '尚未配置 Azure Cost Management 只读凭据。';
    const box = make('section', '', 'cost-setup-box');
    if (isVolc) {
      box.appendChild(make('h3', '开启每日火山引擎费用监控'));
      box.appendChild(make('p', '推荐直接在「设置 → 账号与凭证 → 能力密钥库」中填写「火山引擎费用 (Billing OpenAPI)」的 AK/SK（建议授予 BillingCenterReadOnlyAccess 只读权限）：'));
      const openVaultBtn = make('button', '前往能力密钥库配置', 'btn-ghost-sm');
      openVaultBtn.type = 'button';
      openVaultBtn.addEventListener('click', () => {
        panel.close();
        document.getElementById('devices-btn')?.click();
        setTimeout(() => {
          document.getElementById('tab-btn-auth')?.click();
          document.getElementById('auth-subtab-vault')?.click();
        }, 60);
      });
      box.appendChild(openVaultBtn);
      box.appendChild(make('p', '也可在云端应用环境变量中配置：'));
      const list = make('ul', '', 'cost-setup-list');
      for (const key of data.setupGuide?.requiredEnvVars || []) list.appendChild(make('li', `${key}（必填）`));
      for (const key of data.setupGuide?.optionalEnvVars || []) list.appendChild(make('li', `${key}（可选）`));
      box.appendChild(list);
      results.appendChild(box);
      return;
    }
    box.appendChild(make('h3', '开启每日 Azure 费用监控'));
    box.appendChild(make('p', '在 SWA / Azure Functions 应用设置中配置以下环境变量，并授予目标资源组或订阅的 Cost Management Reader（只读）角色：'));
    const list = make('ul', '', 'cost-setup-list');
    for (const key of data.setupGuide?.requiredEnvVars || []) list.appendChild(make('li', `${key}（必填）`));
    for (const key of data.setupGuide?.optionalEnvVars || []) list.appendChild(make('li', `${key}（可选）`));
    box.appendChild(list);
    if (data.setupGuide?.managedIdentityNote) {
      box.appendChild(make('p', '若使用支持 Managed Identity 的独立 Functions，只需配置 AZURE_COST_SUBSCRIPTION_ID。'));
    }
    results.appendChild(box);
  }

  async function loadCost(days, forceRefresh, provider = currentCostProvider) {
    const isVolc = provider === 'volcengine';
    const providerLabel = isVolc ? '火山引擎' : 'Azure';
    currentCostDays = days;
    currentCostProvider = isVolc ? 'volcengine' : 'azure';
    clear();
    const controller = new AbortController();
    active = controller;
    for (const [value, button] of costDayButtons) button.setAttribute('aria-pressed', String(days === value));
    costRefreshBtn.disabled = true;
    status.textContent = forceRefresh ? `正在向${providerLabel}拉取最新费用趋势…` : `正在读取${providerLabel}费用遥测…`;
    try {
      const providerParam = isVolc ? '&provider=volcengine' : '';
      const url = forceRefresh
        ? `/api/cost-telemetry/refresh?days=${days}${providerParam}`
        : `/api/cost-telemetry?days=${days}${providerParam}`;
      const res = await fetch(url, {
        method: forceRefresh ? 'POST' : 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (active !== controller || !panel.open) return;
      if (!res.ok) {
        status.textContent = res.status === 401 ? '登录已失效，请重新登录。'
          : res.status === 403 ? `仅管理员（Owner）可查看${providerLabel}费用遥测。`
          : res.status === 429 ? `${providerLabel}费用接口限流，请稍后再试。`
          : res.status === 502 ? `${providerLabel}费用凭据鉴权或权限失败，请在能力密钥库重新验证。`
          : `暂时无法读取${providerLabel}费用遥测。`;
        return;
      }
      const data = await res.json();
      if (active !== controller || !panel.open) return;
      if (!data.configured) {
        renderCostUnconfigured(data, currentCostProvider);
        return;
      }
      const cur = data.currency || (isVolc ? 'CNY' : 'USD');
      const timezone = data.timezone || (isVolc ? 'UTC+8' : 'UTC');
      const totals = data.totals || {};
      const health = data.health || { status: 'no_data' };
      const meta = healthMeta[health.status] || healthMeta.no_data;
      const scopePart = data.scopeLabel ? ` · ${data.scopeLabel}` : '';
      const stalePart = data.stale ? ' · 显示缓存快照' : '';
      status.textContent = `近 ${data.days || days} 天合计 ${money(totals.totalCost, cur)} · 日均 ${money(totals.dailyAverage, cur)}${scopePart}${stalePart}`;

      const badgeRow = make('div', '', 'tool-telemetry-controls');
      badgeRow.appendChild(make('span', meta.label, `tool-telemetry-badge ${meta.cls}`));
      if (Number.isFinite(health.ratioToBaseline)) {
        badgeRow.appendChild(make('span', `相对基线 ${health.ratioToBaseline.toFixed(2)}×`, 'tool-telemetry-badge is-benign'));
      }
      if (data.cooldownActive) {
        badgeRow.appendChild(make('span', '刷新冷却中（60s）', 'tool-telemetry-badge is-benign'));
      }
      if (isVolc && data.amountBasis === 'discount') {
        badgeRow.appendChild(make('span', '口径：折后消费（含代金券抵扣）', 'tool-telemetry-badge is-benign'));
      } else if (isVolc && data.amountBasis === 'original') {
        badgeRow.appendChild(make('span', '口径：原价消费（含资源包/额度抵扣）', 'tool-telemetry-badge is-benign'));
      }

      const kpis = make('div', '', 'cost-kpi-grid');
      const addKpi = (label, value) => {
        const card = make('div', '', 'cost-kpi-card');
        card.append(make('span', label, 'cost-kpi-label'), make('strong', value, 'cost-kpi-value'));
        kpis.appendChild(card);
      };
      addKpi(`${data.days || days} 天总计`, money(totals.totalCost, cur));
      addKpi('完整日均', money(totals.dailyAverage, cur));
      addKpi(
        totals.latestCompleteDay ? `最新日 (${String(totals.latestCompleteDay.date).slice(5)})` : '最新完整日',
        totals.latestCompleteDay ? money(totals.latestCompleteDay.cost, cur) : '—',
      );
      addKpi('30 天预估', money(totals.projectedMonthlyCost, cur));

      const svcSection = make('section');
      svcSection.appendChild(make('h3', isVolc ? '按产品分布' : '按服务分布'));
      if (!Array.isArray(data.topServices) || !data.topServices.length) {
        svcSection.appendChild(make('p', isVolc ? '该周期内无非零产品费用' : '该周期内无非零服务费用'));
      } else {
        const list = make('ol', '', 'tool-telemetry-leaders');
        for (const row of data.topServices.slice(0, 8)) {
          const item = make('li');
          item.append(make('strong', row.service), make('span', `${money(row.cost, cur)} · ${percent(row.share)}`));
          list.appendChild(item);
        }
        svcSection.appendChild(list);
      }

      results.append(
        badgeRow,
        kpis,
        renderCostChart(data.daily, cur, health.baselineDailyCost, totals.dailyBudget, { providerLabel, timezone }),
        svcSection,
      );
    } catch (error) {
      if (active !== controller || controller.signal.aborted) return;
      console.warn(`${providerLabel} cost telemetry request failed.`, error.name);
      status.textContent = `暂时无法读取${providerLabel}费用遥测。`;
    } finally {
      if (active === controller) costRefreshBtn.disabled = false;
    }
  }

  function addMetricGrid(sectionTitle, items) {
    const section = make('section');
    section.appendChild(make('h3', sectionTitle));
    const grid = make('div', '', 'th-metric-grid');
    for (const [label, value] of items) {
      const row = make('div', '', 'th-metric-row');
      row.append(make('span', label, 'th-metric-label'), make('strong', value, 'th-metric-val'));
      grid.appendChild(row);
    }
    section.appendChild(grid);
    return section;
  }

  async function loadTurnHealth(hours) {
    currentHealthHours = hours;
    clear();
    const controller = new AbortController();
    active = controller;
    for (const [value, button] of healthButtons) button.setAttribute('aria-pressed', String(hours === value));
    healthRefreshBtn.disabled = true;
    status.textContent = '正在读取轮次健康遥测…';
    try {
      const res = await fetch(`/api/telemetry/summary?windowHours=${hours}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (active !== controller || !panel.open) return;
      if (!res.ok) {
        status.textContent = res.status === 401 ? '登录已失效，请重新登录。'
          : res.status === 403 ? '当前身份无权查看轮次健康遥测。'
          : res.status === 404 ? '轮次健康遥测接口尚未启用，暂无数据。'
          : '暂时无法读取轮次健康遥测。';
        return;
      }
      const data = await res.json();
      if (active !== controller || !panel.open) return;
      const totals = data.totals || data.turns || {};
      const totalTurns = count(totals.totalTurns ?? totals.turns ?? totals.total);
      if (!totalTurns) {
        status.textContent = '该时间范围内暂无轮次样本。';
        return;
      }
      const byStorageMode = totals.byStorageMode && typeof totals.byStorageMode === 'object' ? totals.byStorageMode : {};
      const byFinishReason = totals.byFinishReason && typeof totals.byFinishReason === 'object' ? totals.byFinishReason : {};
      const ux = data.friction || data.ux || data.clientEvents || {};
      const cloudTurns = count(byStorageMode.cloud ?? totals.cloudTurns ?? totals.cloud);
      const relayTurns = count(byStorageMode.relay ?? totals.relayTurns ?? totals.relay);
      const completionRate = Number.isFinite(totals.completionRate)
        ? totals.completionRate : count(byFinishReason.completed ?? totals.completedTurns ?? totals.completed) / totalTurns;
      const stopRate = Number.isFinite(ux.stopRate) ? ux.stopRate
        : (Number.isFinite(totals.stopRate)
          ? totals.stopRate : count(byFinishReason.stopped ?? totals.stoppedTurns ?? totals.stopped ?? totals.cancelledTurns) / totalTurns);
      const lat = totals.latency || data.latency || {};
      const tok = totals.tokens || data.tokens || {};
      const ctx = data.context || {};
      const windowLabel = hours === 168 ? '7d' : `${hours}h`;
      status.textContent = `近 ${windowLabel} · 共 ${totalTurns} 轮 · 完成率 ${percent(completionRate)} · 中途停止 ${percent(stopRate)}`;

      const kpis = make('div', '', 'cost-kpi-grid');
      const addKpi = (label, value, sub) => {
        const card = make('div', '', 'cost-kpi-card');
        card.append(make('span', label, 'cost-kpi-label'), make('strong', value, 'cost-kpi-value'));
        if (sub) card.appendChild(make('span', sub, 'th-kpi-sub'));
        kpis.appendChild(card);
      };
      addKpi('总轮次', String(totalTurns), `Cloud ${cloudTurns} · Relay ${relayTurns}`);
      addKpi('完成率', percent(completionRate));
      addKpi('中途停止率', percent(stopRate));
      addKpi('TTFT P95', duration(lat.ttftP95Ms ?? lat.p95TtftMs ?? totals.ttftP95Ms));

      const cacheRate = Number.isFinite(tok.cacheHitRate) ? percent(tok.cacheHitRate) : '—';
      const ctxUtil = Number.isFinite(tok.avgContextPct)
        ? `${tok.avgContextPct.toFixed(1)}%`
        : (Number.isFinite(ctx.avgUtilization ?? tok.avgContextUtilization)
          ? percent(ctx.avgUtilization ?? tok.avgContextUtilization) : '—');
      const compactions = count(tok.compactionCount ?? ctx.compactionCount ?? ctx.compactions);
      const journal = totals.journal || data.journal || {};
      const journalText = Number.isFinite(journal.p95Bytes) || Number.isFinite(journal.maxBytes)
        ? `${compactBytes(journal.p95Bytes)} / ${compactBytes(journal.maxBytes)}`
        : '—';

      const perfSection = addMetricGrid('耗时与 Token 概览', [
        ['平均 TTFT', duration(lat.avgTtftMs)],
        ['工具等待', duration(lat.avgToolWaitMs)],
        ['审批等待', duration(lat.avgApprovalWaitMs ?? ux.avgApprovalWaitMs)],
        ['生成耗时', duration(lat.avgGenerationMs ?? lat.avgDurationMs)],
        ['输入 / 输出 Token', `${compactNum(tok.inputTokens)} / ${compactNum(tok.outputTokens)}`],
        ['缓存命中率', cacheRate],
        ['平均上下文占用', ctxUtil],
        ['上下文压缩次数', String(compactions)],
        ['日志大小 (P95 / 最大)', journalText],
      ]);

      const frictionSection = make('section');
      frictionSection.appendChild(make('h3', '用户摩擦与前端健康'));
      const frictionList = make('div', '', 'th-friction-list');
      const frictionItems = [
        ['Stop', String(count(ux.stopClicked ?? ux.stopClicks ?? ux['turn.stop_clicked']))],
        ['Steer', String(count(ux.steered ?? ux.steers ?? ux['turn.steered']))],
        ['审批拒绝率', Number.isFinite(ux.approvalRejectRate) ? percent(ux.approvalRejectRate) : '—'],
        ['切模型', String(count(ux.modelSwitched ?? ux.modelSwitches ?? ux['model.switched']))],
        ['复制回复', String(count(ux.replyCopied ?? ux.replyCopies ?? ux['reply.copied']))],
        ['WS 重连', String(count(ux.wsReconnected ?? ux.wsReconnects ?? ux['ws.reconnected']))],
        ['前端报错', String(count(ux.clientErrors ?? ux['client.error']))],
      ];
      for (const [label, val] of frictionItems) {
        const pill = make('span', '', 'th-friction-pill');
        pill.append(make('span', label), make('strong', val));
        frictionList.appendChild(pill);
      }
      frictionSection.appendChild(frictionList);

      const failSection = make('section');
      failSection.appendChild(make('h3', 'Top 失败聚类'));
      const clusters = Array.isArray(data.topFailures) ? data.topFailures
        : (Array.isArray(data.failureClusters) ? data.failureClusters : []);
      if (!clusters.length) {
        failSection.appendChild(make('p', '该时间范围内暂无失败聚类'));
      } else {
        const list = make('ol', '', 'tool-telemetry-leaders');
        for (const row of clusters.slice(0, 8)) {
          const item = make('li');
          const sig = typeof row.signature === 'string' && row.signature ? row.signature : 'unknown';
          const adapter = row.adapterType || '—';
          const model = row.model || '—';
          item.append(make('strong', sig), make('span', `${adapter} · ${model} · ${count(row.count)} 次`));
          list.appendChild(item);
        }
        failSection.appendChild(list);
      }

      results.append(kpis, perfSection, frictionSection, failSection);
    } catch (error) {
      if (active !== controller || controller.signal.aborted) return;
      console.warn('Turn health telemetry request failed.', error.name);
      status.textContent = '暂时无法读取轮次健康遥测。';
    } finally {
      if (active === controller) healthRefreshBtn.disabled = false;
    }
  }
})();
