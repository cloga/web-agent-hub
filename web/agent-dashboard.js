(() => {
  'use strict';

  const REFRESH_MS = 15_000;
  const STATUS = { working: '忙碌中', idle: '空闲', offline: '离线' };
  const ADAPTER = { 'copilot-cli': 'Copilot', dsh: 'DSH' };
  const PUSH = { ok: '推送正常', warning: '推送告警', blocked: '推送受阻', unknown: '推送状态未知' };
  const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

  function element(tag, text = '', className = '') {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : '—';
  }

  function clock(value) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? clockFormat.format(time) : '—';
  }

  function elapsed(value) {
    const start = Date.parse(value);
    if (!Number.isFinite(start) || start > Date.now()) return '—';
    const seconds = Math.floor((Date.now() - start) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `${hours ? `${hours}时 ` : ''}${minutes}分 ${seconds % 60}秒`;
  }

  function init({ api, closeLedger, openLedger, openSession }) {
    const byId = (id) => document.getElementById(id);
    const modal = byId('agent-dashboard-modal');
    const entry = byId('agent-dashboard-btn');
    const ledgerEntry = byId('sm-ledger-agent-dashboard-btn');
    const closeButton = byId('agent-dashboard-close');
    const auto = byId('agent-dashboard-auto');
    const refreshButton = byId('agent-dashboard-refresh');
    const ledger = byId('agent-dashboard-ledger');
    const panel = byId('agent-dashboard-panel');
    const fleet = byId('agent-dashboard-fleet');
    const status = byId('agent-dashboard-status');
    const retry = byId('agent-dashboard-retry');
    const grid = panel.querySelector('.agent-dashboard-grid');
    const tabs = Array.from(modal.querySelectorAll('[role="tab"]'));
    let activeTab = tabs[0];
    let opener;
    let snapshot = null;
    let request = null;
    let tick;
    let poll;
    let accessLost = false;
    let lastAttempt = 0;
    const isOpen = () => !modal.classList.contains('hidden');

    function notice(message = '', retryable = false) {
      status.textContent = message;
      status.parentElement.classList.toggle('hidden', !message);
      retry.classList.toggle('hidden', !retryable);
    }

    function clearData() {
      snapshot = null;
      grid.replaceChildren();
      fleet.replaceChildren();
    }

    async function refresh() {
      if (!isOpen() || document.hidden || request) return;
      const current = new AbortController();
      request = current;
      lastAttempt = Date.now();
      refreshButton.disabled = true;
      const timeout = setTimeout(() => current.abort(), 12_000);
      if (!snapshot && !accessLost) notice('正在加载 Agent 状态…');
      try {
        const data = await api('/api/agent-dashboard', { cache: 'no-store', signal: current.signal });
        if (request !== current) return;
        if (!data?.ok || !Array.isArray(data.agents) || !data.summary) throw new Error('Invalid dashboard response');
        snapshot = data;
        accessLost = false;
        notice(data.agentsOverflowCount ? `摘要上限：另有 ${data.agentsOverflowCount} 个节点未显示` : '');
        render();
      } catch (error) {
        if (request !== current) return;
        if (error.status === 401 || error.status === 403) {
          clearData();
          accessLost = true;
          notice(error.status === 401 ? '登录已失效，请重新登录后刷新。' : '无权查看 Agent 看板。');
        } else {
          notice(snapshot ? `截至 ${clock(snapshot.generatedAt)} · 刷新失败` : '加载失败，暂时无法获取 Agent 状态。', true);
        }
      } finally {
        clearTimeout(timeout);
        if (request === current) {
          request = null;
          refreshButton.disabled = false;
          syncTimers();
        }
      }
    }

    function updateClocks() {
      grid.querySelectorAll('time[data-run-start]').forEach((time) => { time.textContent = `本轮耗时 ${elapsed(time.dateTime)}`; });
    }

    function syncTimers() {
      clearInterval(tick);
      clearTimeout(poll);
      if (!isOpen() || document.hidden) return;
      updateClocks();
      if (grid.querySelector('time[data-run-start]')) tick = setInterval(updateClocks, 1000);
      if (auto.checked && !accessLost && !request) {
        poll = setTimeout(refresh, Math.max(0, lastAttempt + REFRESH_MS - Date.now()));
      }
    }

    function loadBar(name, value) {
      if (typeof value !== 'number' || value < 0 || value > 100) return element('span', `${name} —`);
      const label = element('label', `${name} ${value}%`, 'agent-dashboard-meter');
      const progress = element('progress');
      progress.max = 10;
      progress.value = Math.round(value / 10);
      label.append(progress);
      return label;
    }

    function action(text, activate) {
      const button = element('button', text, 'btn-ghost-sm');
      button.type = 'button';
      button.addEventListener('click', activate);
      return button;
    }

    function jump(callback, value) {
      close(false);
      Promise.resolve(callback(value)).catch(() => alert('无法打开目标，请重试。'));
    }

    function workItem(item, kind, key) {
      const li = element('li', '', 'agent-dashboard-work');
      li.append(element('strong', item.title || '未命名工单'));
      const meta = element('div', '', 'agent-dashboard-meta');
      for (const text of [item.stageLabel, item.repo]) {
        if (text) meta.append(element('span', text, 'agent-dashboard-pill'));
      }
      if (kind === 'active') {
        const time = element('time');
        if (item.currentRunStartedAt) {
          time.dateTime = item.currentRunStartedAt;
          time.dataset.runStart = '';
        }
        time.textContent = `本轮耗时 ${elapsed(item.currentRunStartedAt)}`;
        meta.append(time);
      }
      if (item.waitReason) meta.append(element('span', item.waitReason));
      if (item.completedAt) meta.append(element('span', `${item.outcome === 'verified' ? '已审校' : '已完成'} · ${clock(item.completedAt)}`));
      li.append(meta);
      const actions = element('div', '', 'agent-dashboard-links');
      if (Number.isSafeInteger(item.prNumber) && item.prNumber > 0
        && /^https:\/\/github\.com\/[a-z\d-]+\/[\w.-]+\/pull\/[1-9]\d*$/i.test(item.prUrl)) {
        const link = element('a', `PR #${item.prNumber} ↗`);
        link.href = item.prUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.dataset.dashboardFocus = `${key}:pr`;
        actions.append(link);
      }
      if (kind === 'active' && item.execSessionId) {
        const button = action('打开会话', () => jump(openSession, item.execSessionId));
        button.dataset.dashboardFocus = `${key}:session`;
        actions.append(button);
      }
      if (kind === 'active' && item.workOrderId) {
        const button = action('查看台账', () => jump(openLedger, item.workOrderId));
        button.dataset.dashboardFocus = `${key}:ledger`;
        actions.append(button);
      }
      if (actions.childElementCount) li.append(actions);
      return li;
    }

    function workList(items, kind, hostId, overflow) {
      const list = element('ul', '', 'agent-dashboard-work-list');
      for (const item of items) {
        list.append(workItem(item, kind, `${hostId}:${kind}:${item.roomId}:${item.workOrderId}:${item.role}`));
      }
      if (overflow) list.append(element('li', `另有 ${overflow} 项未显示`, 'agent-dashboard-muted'));
      return list;
    }

    function card(agent, expanded) {
      const el = element('article', '', 'agent-dashboard-card');
      const state = !agent.online ? 'offline' : agent.busy ? 'working' : 'idle';
      const meta = element('div', '', 'agent-dashboard-meta');
      const health = agent.health === 'degraded' ? '状态异常' : STATUS[state];
      meta.append(element('span', health, `agent-dashboard-state is-${state}`),
        element('span', ADAPTER[agent.adapterType] || '未知适配器', 'agent-dashboard-pill'));
      for (const text of [agent.version, agent.updateAvailable && '可更新', PUSH[agent.pushHealthSummary],
        agent.load?.machineGroupId && `组 ${agent.load.machineGroupId}`,
        !agent.online && agent.lastSeenAt && `最后在线 ${clock(agent.lastSeenAt)}`]) {
        if (text) meta.append(element('span', text, 'agent-dashboard-pill'));
      }
      const load = element('div', '', 'agent-dashboard-capacity');
      load.append(element('span', `活跃回合 ${count(agent.activeTurnsCount)}`), element('span', `队列 ${count(agent.queuedTurnsCount)}`));
      if (agent.load?.fresh) load.append(loadBar('CPU', agent.load.cpuPct), loadBar('内存', agent.load.memPct));
      else load.append(element('span', '负载未上报', 'agent-dashboard-muted'));
      el.append(element('h4', agent.displayName), meta, load, element('h5', '当前工作'));
      const active = agent.activeWork || [];
      if (active.length || agent.activeOverflowCount) el.append(workList(active, 'active', agent.hostId, agent.activeOverflowCount));
      if (agent.otherActiveTurnsCount > 0) el.append(element('p', `另有 ${agent.otherActiveTurnsCount} 个对话/核查回合进行中`, 'agent-dashboard-muted'));
      else if (!active.length && !agent.activeOverflowCount) {
        el.append(element('p', state === 'idle' ? '当前空闲，可接单' : '暂无可见的执行工单', 'agent-dashboard-muted'));
      }
      for (const [title, key, kind, overflow] of [
        ['排队中', 'queuedWork', 'queued', agent.queuedOverflowCount], ['近 24h 已完成', 'recentCompleted', 'recent', agent.recentOverflowCount],
      ]) {
        const items = agent[key] || [];
        const details = element('details');
        details.dataset.dashboardSection = `${agent.hostId}:${kind}`;
        details.open = expanded.has(details.dataset.dashboardSection);
        const summary = element('summary', `${title} (${items.length + (overflow || 0)})`);
        summary.dataset.dashboardFocus = details.dataset.dashboardSection;
        details.append(summary, items.length || overflow ? workList(items, kind, agent.hostId, overflow) : element('p', '暂无记录'));
        el.append(details);
      }
      return el;
    }

    function render() {
      if (!snapshot) return;
      const focus = grid.contains(document.activeElement) && document.activeElement.dataset.dashboardFocus;
      const expanded = new Set(Array.from(grid.querySelectorAll('details[open]'), (details) => details.dataset.dashboardSection));
      fleet.replaceChildren(...[
        ['节点', 'totalAgents'], ['在线', 'onlineCount'], ['忙碌', 'workingCount'], ['空闲', 'idleCount'], ['离线', 'offlineCount'],
        ['执行', 'runningWorkOrdersCount'], ['审校', 'verifyingCount'], ['排队', 'queuedWorkOrdersCount'], ['待决策', 'needsDecisionCount'],
      ].map(([label, key]) => element('span', `${label} ${count(snapshot.summary[key])}`)));
      const filter = activeTab.dataset.filter;
      const agents = snapshot.agents.filter((agent) => filter === 'all' || filter === (!agent.online ? 'offline' : agent.busy ? 'working' : 'idle'));
      grid.replaceChildren(...(agents.length ? agents.map((agent) => card(agent, expanded))
        : [element('p', snapshot.agentsOverflowCount ? '当前摘要中没有符合条件的节点' : '没有符合条件的节点', 'agent-dashboard-muted')]));
      if (focus) {
        const target = Array.from(grid.querySelectorAll('[data-dashboard-focus]')).find((node) => node.dataset.dashboardFocus === focus);
        (target || panel).focus({ preventScroll: true });
      }
      syncTimers();
    }

    function select(tab) {
      for (const item of tabs) {
        item.tabIndex = item === tab ? 0 : -1;
        item.setAttribute('aria-selected', String(item === tab));
      }
      panel.setAttribute('aria-labelledby', tab.id);
      activeTab = tab;
      panel.scrollTop = 0;
      render();
    }

    function open(trigger) {
      opener = trigger;
      accessLost = false;
      modal.classList.remove('hidden');
      select(tabs[0]);
      closeButton.focus();
      void refresh();
    }

    function close(restoreFocus = true) {
      if (!isOpen()) return;
      modal.classList.add('hidden');
      const pending = request;
      request = null;
      pending?.abort();
      refreshButton.disabled = false;
      syncTimers();
      clearData();
      notice();
      if (restoreFocus) (opener?.getClientRects().length ? opener : entry).focus();
    }

    entry.addEventListener('click', () => open(entry));
    ledgerEntry.addEventListener('click', () => { closeLedger(); open(entry); });
    closeButton.addEventListener('click', () => close());
    ledger.addEventListener('click', () => { jump(openLedger, ''); byId('sm-ledger-close')?.focus(); });
    modal.addEventListener('click', (event) => { if (event.target === modal) close(); });
    refreshButton.addEventListener('click', refresh);
    retry.addEventListener('click', refresh);
    auto.addEventListener('change', syncTimers);
    document.addEventListener('visibilitychange', syncTimers);
    for (const tab of tabs) tab.addEventListener('click', () => select(tab));
    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key === 'Tab') {
        const focusable = Array.from(modal.querySelectorAll('button:not(:disabled), input, a[href], summary, [tabindex="0"]'))
          .filter((node) => node.tabIndex >= 0 && node.getClientRects().length);
        const index = focusable.indexOf(document.activeElement);
        if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === focusable.length - 1)) {
          event.preventDefault();
          focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
        }
      }
      const tab = tabs.indexOf(event.target);
      const next = { ArrowLeft: (tab - 1 + tabs.length) % tabs.length, ArrowRight: (tab + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (tab >= 0 && Object.hasOwn(next, event.key)) {
        event.preventDefault();
        select(tabs[next[event.key]]);
        activeTab.focus();
      }
    });
    return { close };
  }

  window.AgentDashboard = { init };
})();
