(() => {
  'use strict';

  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const labels = { premium_interactions: 'Premium requests', chat: 'Chat', completions: 'Completions' };
  const notices = { offline: '宿主离线', stale: '配额数据已过期', unknown: '暂无配额数据' };

  function closeComposerMenu(button, menu, restoreFocus = false) {
    menu.classList.add('hidden');
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
  }

  function bindComposerMenu(button, menu) {
    const items = () => [...menu.querySelectorAll('[role^="menuitem"]')].filter((item) => item.getClientRects().length);
    const open = (last = false) => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      menu.classList.remove('hidden');
      button.setAttribute('aria-expanded', 'true');
      const visible = items();
      visible.at(last ? -1 : 0)?.focus();
    };
    button.addEventListener('click', () => {
      if (menu.classList.contains('hidden')) open();
      else closeComposerMenu(button, menu, true);
    });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      open(event.key === 'ArrowUp');
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Tab' && event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        closeComposerMenu(button, menu, true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const visible = items();
      const i = visible.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1
        : (i + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length;
      visible[next]?.focus();
    });
    menu.addEventListener('focusout', (event) => {
      if (event.relatedTarget && !menu.contains(event.relatedTarget) && event.relatedTarget !== button) {
        closeComposerMenu(button, menu);
      }
    });
    document.addEventListener('click', (event) => {
      if (!button.contains(event.target) && !menu.contains(event.target)) closeComposerMenu(button, menu);
    });
  }

  function createCopilotQuotaPicker({ picker, button, panel }) {
    const arc = button.querySelector('.copilot-quota-arc');
    const usageBySession = new Map();
    let active = null;
    button.addEventListener('click', () => {
      const open = !panel.classList.toggle('hidden');
      button.setAttribute('aria-expanded', String(open));
      if (open) render(active);
    });
    document.addEventListener('click', (event) => {
      if (!picker.contains(event.target)) closeComposerMenu(button, panel);
    });

    function render(context) {
      picker.classList.toggle('hidden', !context);
      if (active?.key !== context?.key) {
        closeComposerMenu(button, panel);
        panel.replaceChildren();
      }
      active = context;
      if (!active) return;
      const { host, key } = active;
      const quota = host?.copilotQuota;
      const snapshots = quota?.quotaSnapshots || {};
      const buckets = Object.keys(labels);
      const primaryKey = buckets.find((bucket) => !snapshots[bucket]?.isUnlimitedEntitlement
        && Number.isFinite(snapshots[bucket]?.remainingPercentage))
        ?? buckets.find((bucket) => snapshots[bucket]?.isUnlimitedEntitlement);
      const primary = snapshots[primaryKey];
      const updatedAt = Date.parse(quota?.fetchedAt);
      const remaining = primary?.remainingPercentage;
      const used = Number.isFinite(remaining) ? 100 - remaining : null;
      const status = !host?.online ? 'offline' : !Number.isFinite(updatedAt) ? 'unknown'
        : Date.now() - updatedAt > 10 * 60_000 ? 'stale' : primary?.isUnlimitedEntitlement ? 'unlimited'
          : used === null ? 'unknown' : used >= 95 ? 'critical' : used >= 80 ? 'warning' : 'normal';
      const usedLabel = used === null ? '' : `已用 ${number.format(used)}%`;
      const label = notices[status] || (status === 'unlimited' ? '不限量' : status === 'critical' ? `即将用尽 · ${usedLabel}`
        : status === 'warning' ? `接近限额 · ${usedLabel}` : usedLabel);
      button.dataset.quotaState = status;
      button.title = `Copilot 配额：${label}`;
      button.setAttribute('aria-label', button.title);
      const progress = notices[status] ? 0 : status === 'unlimited' ? 100 : used;
      arc.setAttribute('stroke-dasharray', `${progress} 100`);
      if (panel.classList.contains('hidden')) return;

      panel.replaceChildren();
      const addLine = (text, className = '') => {
        const line = document.createElement('div');
        if (className) line.className = className;
        line.textContent = text;
        panel.appendChild(line);
      };
      addLine('Copilot 配额 · 宿主默认账号', 'copilot-quota-heading');
      if (notices[status]) addLine(notices[status], 'copilot-quota-note');
      for (const [bucket, name] of Object.entries(labels)) {
        const entry = snapshots[bucket];
        if (!entry || (bucket !== primaryKey && entry.isUnlimitedEntitlement)) continue;
        const parts = [];
        if (entry.isUnlimitedEntitlement) parts.push('不限量');
        else if (Number.isFinite(entry.remainingPercentage)) parts.push(`剩余 ${number.format(entry.remainingPercentage)}%`);
        const total = entry.entitlementRequests;
        const spent = entry.usedRequests;
        if (!entry.isUnlimitedEntitlement && Number.isFinite(total) && total >= 0 && Number.isFinite(spent)) {
          parts.push(`${number.format(spent)} / ${number.format(total)} 次`, `剩余 ${number.format(Math.max(0, total - spent))} 次`);
        }
        if (Number.isFinite(Date.parse(entry.resetDate))) parts.push(`重置 ${new Date(entry.resetDate).toLocaleString()}`);
        if (parts.length) addLine(`${name} · ${parts.join(' · ')}`);
      }
      const usage = usageBySession.get(key)?.usage;
      const pair = (first, second) => [first, second].map((n) => n === undefined ? '—' : number.format(n)).join(' / ');
      if (usage?.currentTokens !== undefined || usage?.tokenLimit !== undefined) {
        addLine(`当前会话上下文 · ${pair(usage.currentTokens, usage.tokenLimit)} tokens`);
      }
      if (usage?.inputTokens !== undefined || usage?.outputTokens !== undefined) {
        addLine(`最近一次模型调用 · 输入 / 输出 ${pair(usage.inputTokens, usage.outputTokens)} tokens`);
      }
      if (Number.isFinite(updatedAt)) addLine(`更新于 ${new Date(updatedAt).toLocaleString()}`, 'copilot-quota-note');
    }

    function remember(key, raw, at) {
      if (!Number.isFinite(at) || at < (usageBySession.get(key)?.at ?? -Infinity)
          || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const usage = {};
      for (const field of ['currentTokens', 'tokenLimit', 'inputTokens', 'outputTokens']) {
        const count = raw[field];
        if (Number.isSafeInteger(count) && count >= 0 && count <= 1e9) usage[field] = count;
      }
      if (!Object.keys(usage).length) return;
      usageBySession.delete(key);
      usageBySession.set(key, { at, usage });
      if (usageBySession.size > 100) usageBySession.delete(usageBySession.keys().next().value);
    }

    return { render, remember };
  }

  window.HubComposerMenus = { bindComposerMenu, closeComposerMenu, createCopilotQuotaPicker };
})();
