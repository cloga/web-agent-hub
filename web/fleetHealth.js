(function () {
  'use strict';

  const root = document.getElementById('fleet-health-panel');
  const modal = document.getElementById('admin-modal');
  const panel = document.getElementById('tab-panel-agents');
  const ownerTab = document.getElementById('tab-btn-agents');
  if (!root || !modal || !panel || !ownerTab) return;

  const summary = root.querySelector('[data-fleet-summary]');
  const status = root.querySelector('[data-fleet-status]');
  const list = root.querySelector('[data-fleet-hosts]');
  const details = root.querySelector('details');
  const refresh = root.querySelector('[data-fleet-refresh]');
  const classes = {
    l1_l2_deterministic: '自动自愈 L1/L2',
    l2_cho_diagnose: '需 CHO 排查 L2',
    l3_human_required: '需人工处理 L3',
  };
  const errors = {
    cooldown_active: '该节点仍在 24 小时冷却期内。',
    unsafe_or_no_update: '节点目前不满足安全更新条件，或已是最新版本。',
    update_in_flight: '该节点已有更新请求，请稍后刷新。',
    transport_unavailable: '未能确认更新指令已送达，请稍后检查节点状态。',
  };
  let visible = false;
  let pending = null;
  let mutating = false;

  function node(tag, text = '', className = '') {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function button(label, handler) {
    const el = node('button', label, 'auth-button');
    el.type = 'button';
    el.addEventListener('click', handler);
    return el;
  }

  async function request(path, { method = 'GET', body, signal } = {}) {
    const response = await fetch(`/api/fleet/${path}`, {
      method, signal, credentials: 'same-origin',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(errors[data.error] || data.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function mutate(host, path, method, body, success) {
    if (mutating || !visible) return;
    mutating = true;
    const buttons = [...root.querySelectorAll('button:not(:disabled)')];
    for (const el of buttons) el.disabled = true;
    try {
      await request(`hosts/${encodeURIComponent(host.hostId)}/${path}`, { method, body });
      if (visible) await load(success);
    } catch (error) {
      if (visible) status.textContent = error.message;
    } finally {
      for (const el of buttons) el.disabled = false;
      mutating = false;
    }
  }

  function defectRow(host, defect) {
    const row = node('div', '', 'azure-profile');
    const info = node('div', '', 'auth-profile-info');
    const title = node('div', '', 'auth-item-title');
    if (defect.remediationClass) title.append(node('span', classes[defect.remediationClass], 'auth-status'));
    if (defect.muted) title.append(node('span', '已静默', 'auth-status'));
    else if (defect.status === 'pending') title.append(node('span', '观察中', 'auth-status'));
    else if (defect.severity === 'info') title.append(node('span', '提示', 'auth-status'));
    info.append(title, node('p', defect.key, 'settings-hint'));
    row.append(info);
    if (host.registered) {
      row.append(button(defect.muted ? '取消静默' : '静默', () => mutate(
        host, 'muted-defects', 'PATCH', { key: defect.key, muted: !defect.muted }, defect.muted ? '已取消静默。' : '已静默。',
      )));
    }
    return row;
  }

  function renderHost(host) {
    const card = node('section', '', 'azure-host');
    const title = node('div', '', 'auth-host-head');
    const health = node('span', !host.registered ? '未注册' : !host.enabled ? '已停用'
      : host.online ? '在线' : '离线', 'auth-status');
    if (host.online && host.enabled) health.dataset.state = 'positive';
    title.append(node('h5', host.displayName || host.hostId), health);
    card.append(title);
    const cooldown = host.cooldowns.find((item) => item.key === 'version:update_available');
    if (host.updateAvailable || cooldown) {
      const controls = node('div', '', 'azure-actions');
      if (host.safeUpdateEligible) {
        const update = button('立即安全更新', () => mutate(
          host, 'remediate', 'POST', { action: 'update' }, '已发送安全更新指令；请等待节点回报版本。',
        ));
        update.disabled = Boolean(cooldown);
        controls.append(update);
      }
      if (cooldown) {
        controls.append(node('span', `冷却至 ${new Date(cooldown.expiresAt).toLocaleString()}`, 'settings-hint'));
      }
      card.append(controls);
    }
    for (const defect of host.defects) card.append(defectRow(host, defect));
    for (const key of host.inactiveMutedDefects) card.append(defectRow(host, { key, muted: true }));
    return card;
  }

  async function load(announcement = '') {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    refresh.disabled = true;
    status.textContent = announcement || '正在读取节点健康状况…';
    try {
      const report = await request('health', { signal: controller.signal });
      if (controller.signal.aborted) return;
      const counts = report.metrics;
      const state = report.state === 'failed' ? '无健康执行容量 · ' : '';
      summary.textContent = `${state}${counts.healthyOnlineHosts}/${counts.enabledHosts} 个健康在线 · ${counts.activeDefects} 项待处理 · ${counts.mutedDefects} 项已静默`;
      list.replaceChildren(...report.hosts.map(renderHost));
      status.textContent = announcement;
    } catch (error) {
      if (controller.signal.aborted) return;
      list.replaceChildren();
      summary.textContent = '节点健康状况不可读';
      status.textContent = announcement ? `${announcement} 刷新失败：${error.message}` : error.message;
      if (error.status === 401 || error.status === 403) root.classList.add('hidden');
    } finally {
      if (pending === controller) {
        pending = null;
        refresh.disabled = false;
      }
    }
  }

  refresh.addEventListener('click', () => load());
  const observer = new MutationObserver(() => {
    const next = [modal, panel, ownerTab].every((el) => !el.classList.contains('hidden'));
    if (next === visible) return;
    visible = next;
    root.classList.toggle('hidden', !visible);
    if (visible) load();
    else {
      pending?.abort();
      details.open = false;
      list.replaceChildren();
      summary.textContent = '正在读取节点健康状况…';
      status.textContent = '';
    }
  });
  for (const el of [modal, panel, ownerTab]) observer.observe(el, { attributes: true, attributeFilter: ['class'] });
}());
