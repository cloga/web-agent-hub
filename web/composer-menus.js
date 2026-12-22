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

  function bindComposerMenu(button, menu, onOpen) {
    const items = () => [...menu.querySelectorAll('[role^="menuitem"]')].filter((item) => item.getClientRects().length);
    const open = (last = false) => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      menu.classList.remove('hidden');
      button.setAttribute('aria-expanded', 'true');
      onOpen?.();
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
      if (event.target && event.target.tagName === 'SELECT') return;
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

  function createCopilotQuotaSection({ group, menu, button, onSelectAccount }) {
    const arc = group.querySelector('.copilot-quota-arc');
    const heading = group.querySelector('#copilot-quota-heading');
    const details = group.querySelector('.copilot-quota-details');
    const usageBySession = new Map();

    function renderGroup(context, menuOpen) {
      group.classList.toggle('hidden', !context);
      details.replaceChildren();
      if (!context) {
        delete group.dataset.quotaState;
        arc.setAttribute('stroke-dasharray', '0 100');
        if (heading) heading.textContent = 'Copilot 配额 · 宿主默认账号';
        return null;
      }
      const { host, session, key } = context;
      const quota = host?.copilotQuota;
      const accountsSnap = host?.copilotAccounts;
      const knownAccounts = Array.isArray(accountsSnap?.accounts) ? accountsSnap.accounts : [];
      const hostCliActive = accountsSnap?.activeAccount || quota?.account || '';
      const hostDefaultAccount = host?.defaultCopilotAccount || hostCliActive || '';
      const sessionAccount = session?.copilotAccount || '';
      const effectiveAccount = sessionAccount || hostDefaultAccount;
      const byAccount = quota?.byAccount && typeof quota.byAccount === 'object' ? quota.byAccount : null;
      const matchedAccountKey = effectiveAccount && byAccount
        ? Object.keys(byAccount).find((k) => k.toLowerCase() === effectiveAccount.toLowerCase()) || ''
        : '';
      const activeQuota = matchedAccountKey ? byAccount[matchedAccountKey] : quota;
      const quotaMatchesEffective = !effectiveAccount
        || Boolean(matchedAccountKey)
        || (hostCliActive && effectiveAccount.toLowerCase() === hostCliActive.toLowerCase());
      if (heading) {
        heading.textContent = effectiveAccount
          ? `Copilot 配额 · @${effectiveAccount}`
          : 'Copilot 配额 · 宿主默认账号';
      }
      const snapshots = activeQuota?.quotaSnapshots || {};
      const buckets = Object.keys(labels);
      const primaryKey = buckets.find((bucket) => !snapshots[bucket]?.isUnlimitedEntitlement
        && Number.isFinite(snapshots[bucket]?.remainingPercentage))
        ?? buckets.find((bucket) => snapshots[bucket]?.isUnlimitedEntitlement);
      const primary = snapshots[primaryKey];
      const updatedAt = Date.parse(activeQuota?.fetchedAt);
      const remaining = primary?.remainingPercentage;
      const used = Number.isFinite(remaining) ? 100 - remaining : null;
      const status = !host?.online ? 'offline' : !Number.isFinite(updatedAt) ? 'unknown'
        : Date.now() - updatedAt > 10 * 60_000 ? 'stale' : primary?.isUnlimitedEntitlement ? 'unlimited'
          : used === null ? 'unknown' : used >= 95 ? 'critical' : used >= 80 ? 'warning' : 'normal';
      const alert = status === 'warning' || status === 'critical' ? {
        status,
        label: `Copilot 配额：${status === 'critical' ? '即将用尽' : '接近限额'} · 已用 ${number.format(used)}%`,
      } : null;
      group.dataset.quotaState = status;
      const progress = notices[status] ? 0 : status === 'unlimited' ? 100 : used;
      arc.setAttribute('stroke-dasharray', `${progress} 100`);
      if (!menuOpen) return alert;

      const addLine = (text, className = '') => {
        const line = document.createElement('div');
        if (className) line.className = className;
        line.textContent = text;
        details.appendChild(line);
      };
      if (session && knownAccounts.length > 0 && typeof onSelectAccount === 'function') {
        const row = document.createElement('div');
        row.className = 'copilot-account-row';
        const lbl = document.createElement('label');
        lbl.className = 'copilot-account-label';
        lbl.setAttribute('for', 'composer-copilot-account-select');
        lbl.textContent = '本会话账号';
        const sel = document.createElement('select');
        sel.id = 'composer-copilot-account-select';
        sel.className = 'copilot-account-select';
        sel.setAttribute('aria-label', '本会话 Copilot 账号');
        const defOpt = document.createElement('option');
        defOpt.value = '';
        defOpt.textContent = hostDefaultAccount ? `跟随宿主默认 (@${hostDefaultAccount})` : '跟随宿主默认';
        sel.appendChild(defOpt);
        const listed = new Set();
        for (const item of knownAccounts) {
          if (!item?.login || listed.has(item.login.toLowerCase())) continue;
          listed.add(item.login.toLowerCase());
          const opt = document.createElement('option');
          opt.value = item.login;
          opt.textContent = `@${item.login}`;
          sel.appendChild(opt);
        }
        if (sessionAccount && !listed.has(sessionAccount.toLowerCase())) {
          const curOpt = document.createElement('option');
          curOpt.value = sessionAccount;
          curOpt.textContent = `@${sessionAccount} (已指定)`;
          sel.appendChild(curOpt);
        }
        sel.value = sessionAccount;
        sel.addEventListener('click', (ev) => ev.stopPropagation());
        sel.addEventListener('change', async () => {
          const prevVal = sessionAccount;
          const nextVal = sel.value;
          sel.disabled = true;
          try {
            await onSelectAccount(session.sessionId, nextVal);
          } catch {
            sel.value = prevVal;
          } finally {
            sel.disabled = false;
          }
        });
        row.append(lbl, sel);
        details.appendChild(row);
        if (!quotaMatchesEffective && hostCliActive) {
          addLine(`暂未拉取到 @${effectiveAccount} 配额，当前显示 @${hostCliActive} 配额（请升级宿主机至最新版本或等待刷新）`, 'copilot-quota-note');
        }
      }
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
      return alert;
    }

    function render(context, modeLabel) {
      const alert = renderGroup(context, !menu.classList.contains('hidden'));
      if (alert) button.dataset.quotaState = alert.status;
      else delete button.dataset.quotaState;
      const label = `更多 · ${modeLabel}${alert ? ` · ${alert.label}` : ''}`;
      button.title = label;
      button.setAttribute('aria-label', label);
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

  const FLEET_SLASH_RE = /^\/fleet(?:\s+[\s\S]*)?$/i;

  function isFleetSlashPrompt(text) {
    return FLEET_SLASH_RE.test(String(text || '').trim());
  }

  function createCopilotFleetSection({ group, toggle, menu, button, getActiveSession, isAvailable, onChange } = {}) {
    const groupEl = group || menu?.querySelector?.('#composer-fleet-group') || null;
    const toggleEl = toggle || menu?.querySelector?.('#composer-fleet-toggle') || null;
    const enabledBySession = new Map();

    function keyFor(session) {
      return session?.sessionId ? String(session.sessionId) : '__draft__';
    }

    function isEnabled(session) {
      return Boolean(enabledBySession.get(keyFor(session)));
    }

    function setEnabled(session, enabled) {
      const key = keyFor(session);
      if (enabled) enabledBySession.set(key, true);
      else enabledBySession.delete(key);
    }

    if (toggleEl?.addEventListener && typeof getActiveSession === 'function') {
      toggleEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (toggleEl.getAttribute('aria-disabled') === 'true') return;
        const active = getActiveSession();
        setEnabled(active, !isEnabled(active));
        onChange?.();
      });
    }

    function checkAvailable(session, explicit) {
      if (typeof explicit === 'boolean') return explicit;
      return typeof isAvailable === 'function' ? Boolean(isAvailable(session)) : false;
    }

    function render(session, { available, executionMode = 'autopilot' } = {}) {
      if (!groupEl || !toggleEl) return false;
      const show = checkAvailable(session, available);
      groupEl.classList.toggle('hidden', !show);
      const on = show && isEnabled(session);
      const readonly = executionMode === 'readonly';
      toggleEl.setAttribute('aria-checked', String(on));
      toggleEl.setAttribute('aria-disabled', String(readonly));
      if (button) {
        if (on && !readonly) button.dataset.fleet = 'on';
        else delete button.dataset.fleet;
      }
      return on && !readonly;
    }

    function shouldUseFleet(session, { available, executionMode = 'autopilot', prompt = '' } = {}) {
      if (!checkAvailable(session, available) || executionMode === 'readonly') return false;
      return isEnabled(session) || isFleetSlashPrompt(prompt);
    }

    function adoptDraft(session) {
      if (!session?.sessionId || !enabledBySession.has('__draft__')) return false;
      enabledBySession.delete('__draft__');
      enabledBySession.set(keyFor(session), true);
      onChange?.();
      return true;
    }

    function payloadFor(session, executionMode, prompt) {
      return shouldUseFleet(session, { executionMode, prompt }) ? { fleetMode: true } : {};
    }

    return { isEnabled, setEnabled, adoptDraft, render, shouldUseFleet, payloadFor };
  }

  window.HubComposerMenus = {
    bindComposerMenu,
    closeComposerMenu,
    createCopilotQuotaSection,
    createCopilotFleetSection,
    isFleetSlashPrompt,
  };
})();
