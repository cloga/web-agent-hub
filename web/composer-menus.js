(() => {
  'use strict';

  const globalScope = typeof window !== 'undefined' ? window : globalThis;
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

  function hasValidCopilotQuota(quota) {
    const ok = (q) => Boolean(q && typeof q === 'object' && Number.isFinite(Date.parse(q.fetchedAt))
      && q.quotaSnapshots && typeof q.quotaSnapshots === 'object'
      && Object.values(q.quotaSnapshots).some((e) => e && typeof e === 'object'
        && (e.isUnlimitedEntitlement || Number.isFinite(e.remainingPercentage))));
    return ok(quota) || Boolean(quota?.byAccount && typeof quota.byAccount === 'object'
      && Object.values(quota.byAccount).some(ok));
  }

  function isDshUsingCopilotModel(host, session, selectedModel = '') {
    const pref = session?.chatPreferences?.model?.value;
    const raw = pref?.mode === 'pinned' ? pref.id : pref?.mode === 'automatic' ? '' : (session?.preferredModel || selectedModel || '');
    const model = String(raw || '').trim().toLowerCase();
    if (model && model !== 'auto') return model.startsWith('github-copilot/');
    const ids = (Array.isArray(host?.models) ? host.models : [])
      .map((m) => (typeof m === 'string' ? m : String(m?.id || m?.name || '')).trim().toLowerCase())
      .filter((id) => id && id !== 'auto');
    if (!ids.some((id) => id.startsWith('github-copilot/'))) return false;
    const defProvider = String(host?.defaultProvider || '').trim().toLowerCase();
    return defProvider ? defProvider === 'github-copilot' : String(host?.defaultModel || ids[0] || '').trim().toLowerCase().startsWith('github-copilot/');
  }

  function findSameMachineCopilotQuotaPeer(host, hosts) {
    const groupId = String(host?.machineGroupId || '').trim();
    if (!groupId || !Array.isArray(hosts)) return null;
    const peers = hosts.filter((p) => p && p.hostId !== host.hostId
      && String(p.adapterType || '').toLowerCase() === 'copilot-cli'
      && String(p.machineGroupId || '').trim() === groupId
      && hasValidCopilotQuota(p.copilotQuota));
    if (!peers.length) return null;
    peers.sort((a, b) => (Number(Boolean(b.online)) - Number(Boolean(a.online)))
      || ((Date.parse(b.copilotQuota?.fetchedAt) || 0) - (Date.parse(a.copilotQuota?.fetchedAt) || 0)));
    return peers[0];
  }

  function resolveCopilotQuotaContext({ session, host, hosts, memberId, pendingModel, selectedModel }) {
    const adapterType = String(host?.adapterType || session?.agentType || '').toLowerCase();
    const key = JSON.stringify([memberId, session.sessionId, session.hostId, session.runnerEpoch || 1]);
    if (adapterType === 'copilot-cli') return { key, host, session, adapterType };
    if (adapterType !== 'dsh') return null;
    const effSession = pendingModel ? { ...session, chatPreferences: { ...session.chatPreferences, model: { value: pendingModel } } } : session;
    const activeModel = pendingModel?.mode === 'pinned' ? pendingModel.id : pendingModel?.mode === 'automatic' ? '' : selectedModel;
    if (!isDshUsingCopilotModel(host, effSession, activeModel)) return null;
    const sharedQuotaPeer = findSameMachineCopilotQuotaPeer(host, hosts);
    return sharedQuotaPeer ? { key, host, session, adapterType, sharedQuotaPeer } : null;
  }

  function createCopilotQuotaSection({ group, menu, button, isOwner, onSelectAccount, onManageAccounts, closeMenus }) {
    const arc = group.querySelector('.copilot-quota-arc');
    const heading = group.querySelector('#copilot-quota-heading');
    const details = group.querySelector('.copilot-quota-details');
    const usageBySession = new Map();

    function renderGroup(context, menuOpen) {
      details.replaceChildren();
      const adapterType = String(context?.adapterType || context?.host?.adapterType || context?.session?.agentType || 'copilot-cli').toLowerCase();
      const isSharedDsh = adapterType === 'dsh' && Boolean(context?.sharedQuotaPeer && hasValidCopilotQuota(context.sharedQuotaPeer.copilotQuota));
      if (!context || (adapterType === 'dsh' && !isSharedDsh)) {
        group.classList.add('hidden');
        delete group.dataset.quotaState;
        arc.setAttribute('stroke-dasharray', '0 100');
        if (heading) heading.textContent = 'Copilot 配额 · 宿主默认账号';
        return null;
      }
      const { host, session, key, sharedQuotaPeer } = context;
      const quotaHost = isSharedDsh ? sharedQuotaPeer : host;
      const usage = usageBySession.get(key)?.usage;
      const addLine = (text, className = '') => {
        const line = document.createElement('div');
        if (className) line.className = className;
        line.textContent = text;
        details.appendChild(line);
      };
      const pair = (first, second) => [first, second].map((n) => n === undefined ? '—' : number.format(n)).join(' / ');
      const appendUsageLines = () => {
        if (usage?.currentTokens !== undefined || usage?.tokenLimit !== undefined) addLine(`当前会话上下文 · ${pair(usage.currentTokens, usage.tokenLimit)} tokens`);
        if (usage?.inputTokens !== undefined || usage?.outputTokens !== undefined) addLine(`最近一次模型调用 · 输入 / 输出 ${pair(usage.inputTokens, usage.outputTokens)} tokens`);
      };

      group.classList.remove('hidden');
      const quota = quotaHost?.copilotQuota;
      const accountsSnap = quotaHost?.copilotAccounts;
      const knownAccounts = !isSharedDsh && Array.isArray(accountsSnap?.accounts) ? accountsSnap.accounts : [];
      const hostCliActive = accountsSnap?.activeAccount || quota?.account || '';
      const quotaOwnerAccount = quota?.account || hostCliActive || '';
      const hostDefaultAccount = quotaHost?.defaultCopilotAccount || hostCliActive || '';
      const sessionAccount = isSharedDsh ? '' : (session?.copilotAccount || '');
      const effectiveAccount = sessionAccount || hostDefaultAccount;
      const byAccount = quota?.byAccount && typeof quota.byAccount === 'object' ? quota.byAccount : null;
      const matchedAccountKey = effectiveAccount && byAccount
        ? Object.keys(byAccount).find((k) => k.toLowerCase() === effectiveAccount.toLowerCase()) || ''
        : '';
      const quotaMatchesEffective = isSharedDsh || !effectiveAccount || Boolean(matchedAccountKey)
        || (quotaOwnerAccount && effectiveAccount.toLowerCase() === quotaOwnerAccount.toLowerCase());
      const activeQuota = matchedAccountKey ? byAccount[matchedAccountKey] : (quotaMatchesEffective ? quota : null);
      if (heading) {
        heading.textContent = isSharedDsh
          ? `Copilot 配额 · 同机共享（${quotaHost.displayName || quotaHost.hostId || '同机节点'}）`
          : effectiveAccount ? `Copilot 配额 · @${effectiveAccount}` : 'Copilot 配额 · 宿主默认账号';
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
      const status = !quotaHost?.online ? 'offline' : !Number.isFinite(updatedAt) ? 'unknown'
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

      if (!isSharedDsh && session && knownAccounts.length > 0 && typeof onSelectAccount === 'function') {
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
      }
      if (!quotaMatchesEffective && quota && status === 'unknown') {
        addLine(`暂未拉取到 @${effectiveAccount} 配额（等待宿主机刷新或升级至最新版本）`, 'copilot-quota-note');
      } else if (notices[status]) {
        addLine(notices[status], 'copilot-quota-note');
      }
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
      if (!isSharedDsh) appendUsageLines();
      if (Number.isFinite(updatedAt)) addLine(`更新于 ${new Date(updatedAt).toLocaleString()}`, 'copilot-quota-note');
      const canManage = !isSharedDsh
        && (typeof isOwner === 'function' ? Boolean(isOwner()) : true)
        && String(host?.adapterType || '').toLowerCase() === 'copilot-cli'
        && typeof onManageAccounts === 'function';
      if (canManage) {
        const manageBtn = document.createElement('button');
        manageBtn.id = 'composer-copilot-manage-accounts-btn';
        manageBtn.type = 'button';
        manageBtn.className = 'composer-copilot-manage-btn';
        manageBtn.textContent = '添加 / 管理 Copilot 账号 →';
        manageBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (typeof closeMenus === 'function') closeMenus();
          else if (button && menu) closeComposerMenu(button, menu);
          onManageAccounts(host);
        });
        details.appendChild(manageBtn);
      }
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
      const normalized = raw.tokenLimit === undefined && raw.contextLimit !== undefined
        ? { ...raw, tokenLimit: raw.contextLimit } : raw;
      const usage = {};
      for (const field of ['currentTokens', 'tokenLimit', 'inputTokens', 'outputTokens']) {
        const count = normalized[field];
        if (Number.isSafeInteger(count) && count >= 0 && count <= 1e9) usage[field] = count;
      }
      if (!Object.keys(usage).length) return;
      usageBySession.delete(key);
      usageBySession.set(key, { at, usage });
      if (usageBySession.size > 100) usageBySession.delete(usageBySession.keys().next().value);
    }

    return { render, remember };
  }

  const FLEET_SLASH_RE = /^\/(?:fleet|team)(?:\s+[\s\S]*)?$/i;

  function isFleetSlashPrompt(text) {
    return FLEET_SLASH_RE.test(String(text || '').trim());
  }

  const FLEET_COPY = Object.freeze({
    dsh: {
      heading: '并行编排（DSH）',
      optionTitle: 'Agent Team 模式',
      optionDesc: '多队友并行协作（也可用 /team 触发）',
      chipLabel: 'Agent Team',
      chipAria: '关闭 Agent Team 模式',
      chipTitle: 'Agent Team 模式已开启，点击关闭',
    },
    'copilot-cli': {
      heading: '并行编排（Copilot）',
      optionTitle: 'Fleet 并行模式',
      optionDesc: '拆分子任务并行执行（也可输入 /fleet 单轮触发）',
      chipLabel: 'Fleet 并行',
      chipAria: '关闭 Fleet 并行模式',
      chipTitle: 'Fleet 并行模式已开启，点击关闭',
    },
  });

  function createCopilotFleetSection({ group, toggle, menu, button, chip, getActiveSession, getAdapterType, isAvailable, onChange } = {}) {
    const groupEl = group || menu?.querySelector?.('#composer-fleet-group') || null;
    const toggleEl = toggle || menu?.querySelector?.('#composer-fleet-toggle') || null;
    const headingEl = groupEl?.querySelector?.('#composer-fleet-heading') || null;
    const titleEl = toggleEl?.querySelector?.('strong') || null;
    const descEl = toggleEl?.querySelector?.('small') || null;
    const chipEl = chip || null;
    const chipLabelEl = chipEl?.querySelector?.('span') || null;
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

    if (chipEl?.addEventListener && typeof getActiveSession === 'function') {
      chipEl.addEventListener('click', (e) => {
        e.stopPropagation();
        setEnabled(getActiveSession(), false);
        onChange?.();
      });
    }

    function checkAvailable(session, explicit) {
      if (typeof explicit === 'boolean') return explicit;
      return typeof isAvailable === 'function' ? Boolean(isAvailable(session)) : false;
    }

    function render(session, { available, executionMode = 'autopilot', adapterType } = {}) {
      if (!groupEl || !toggleEl) return false;
      const show = checkAvailable(session, available);
      groupEl.classList.toggle('hidden', !show);
      const adapter = adapterType || (typeof getAdapterType === 'function' ? getAdapterType(session) : '') || 'copilot-cli';
      const copy = FLEET_COPY[adapter === 'dsh' ? 'dsh' : 'copilot-cli'];
      if (headingEl) headingEl.textContent = copy.heading;
      if (titleEl) titleEl.textContent = copy.optionTitle;
      if (descEl) descEl.textContent = copy.optionDesc;
      if (chipLabelEl) chipLabelEl.textContent = copy.chipLabel;
      if (chipEl?.setAttribute) {
        chipEl.setAttribute('aria-label', copy.chipAria);
        chipEl.setAttribute('title', copy.chipTitle);
      }
      const on = show && isEnabled(session);
      const readonly = executionMode === 'readonly';
      const active = on && !readonly;
      toggleEl.setAttribute('aria-checked', String(on));
      toggleEl.setAttribute('aria-disabled', String(readonly));
      if (button) {
        if (active) button.dataset.fleet = 'on';
        else delete button.dataset.fleet;
      }
      chipEl?.classList?.toggle?.('hidden', !active);
      return active;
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

  function createRelayModeSection({ group, toggle, desc, menu, button, getContext, onToggle } = {}) {
    const groupEl = group || menu?.querySelector?.('#composer-relay-group') || null;
    const toggleEl = toggle || menu?.querySelector?.('#composer-relay-toggle') || null;
    const descEl = desc || menu?.querySelector?.('#composer-relay-desc') || null;
    let draftRelayOnly = false;
    let busy = false;

    function resolveState(explicitCtx) {
      const ctx = explicitCtx || (typeof getContext === 'function' ? getContext() : null);
      if (!ctx || !ctx.available) {
        return { visible: false, checked: false, disabled: true, reason: 'hidden', desc: '' };
      }
      if (ctx.hostRelayOnly) {
        return {
          visible: false,
          checked: true,
          disabled: true,
          reason: 'host',
          desc: '宿主机强制开启，云端零落盘',
        };
      }
      if (!ctx.session) {
        return {
          visible: true,
          checked: draftRelayOnly,
          disabled: busy,
          reason: 'draft',
          desc: draftRelayOnly
            ? '下条新会话启用，云端零落盘'
            : '仅中继消息，云端零落盘',
        };
      }
      const isRelay = Boolean(ctx.session.relayOnly);
      const canToggleEmpty = !ctx.hasMessages && !ctx.session.dshSessionId && !ctx.sessionBusy && !ctx.session.busy;
      if (canToggleEmpty) {
        return {
          visible: true,
          checked: isRelay,
          disabled: busy,
          reason: 'empty-session',
          desc: isRelay
            ? '已开启，首条消息前可关闭'
            : '仅中继消息，云端零落盘',
        };
      }
      return {
        visible: false,
        checked: isRelay,
        disabled: true,
        reason: 'locked',
        desc: isRelay
          ? '已锁定，首条消息后不可关闭'
          : '仅可在首条消息发送前开启',
      };
    }

    function render(explicitCtx) {
      const st = resolveState(explicitCtx);
      if (groupEl) groupEl.classList.toggle('hidden', !st.visible);
      if (toggleEl) {
        toggleEl.setAttribute('aria-checked', String(st.checked));
        toggleEl.setAttribute('aria-disabled', String(st.disabled));
      }
      if (descEl && st.desc) descEl.textContent = st.desc;
      if (button) {
        if (st.visible && st.checked) button.dataset.relay = 'on';
        else delete button.dataset.relay;
      }
      return st;
    }

    async function handleClick(event) {
      event?.stopPropagation?.();
      if (busy) return;
      const ctx = typeof getContext === 'function' ? getContext() : null;
      const st = resolveState(ctx);
      if (!st.visible || st.disabled) return;
      if (st.reason === 'draft') {
        draftRelayOnly = !draftRelayOnly;
        render(ctx);
        if (typeof onToggle === 'function') {
          await Promise.resolve(onToggle({ mode: 'draft', nextEnabled: draftRelayOnly, session: null }));
        }
        return;
      }
      if (st.reason === 'empty-session' && ctx?.session) {
        busy = true;
        render(ctx);
        try {
          if (typeof onToggle === 'function') {
            await Promise.resolve(onToggle({
              mode: 'session',
              nextEnabled: !st.checked,
              session: ctx.session,
            }));
          }
        } finally {
          busy = false;
          render();
        }
      }
    }

    if (toggleEl?.addEventListener) {
      toggleEl.addEventListener('click', (e) => { void handleClick(e); });
    }

    function isDraftEnabled() {
      return draftRelayOnly;
    }

    function setDraftEnabled(enabled) {
      draftRelayOnly = Boolean(enabled);
      return draftRelayOnly;
    }

    function consumeDraftForNewSession(explicitRelayOnly) {
      if (typeof explicitRelayOnly === 'boolean') return explicitRelayOnly;
      const next = draftRelayOnly;
      draftRelayOnly = false;
      return next;
    }

    return {
      isDraftEnabled,
      setDraftEnabled,
      consumeDraftForNewSession,
      resolveState,
      render,
      handleClick,
    };
  }

  function createRelaySessionController({
    menu, button, state, els, relayStore, embedMode,
    getActiveSession, getHostInfo, isRoomSession, isReadonlyWatchSession,
    api, saveDraft, createNewSession, autoResizePrompt, renderHosts,
    renderPendingAttachments, syncComposerActionButtons, showToast,
  } = {}) {
    const clearStagedAttachments = () => {
      if (!Array.isArray(state?.pendingAttachments) || state.pendingAttachments.length === 0) return false;
      state.pendingAttachments = [];
      renderPendingAttachments?.();
      return true;
    };
    return createRelayModeSection({
      menu,
      button,
      getContext: () => {
        if (embedMode || state.gameRoom?.active) return { available: false };
        const s = getActiveSession();
        if (s && (isRoomSession(s) || s.archivedAt || s.isSuperMaster || isReadonlyWatchSession(s))) {
          return { available: false };
        }
        const targetHost = getHostInfo(s?.hostId || state.selectedHostId);
        if (!s && !targetHost) return { available: false };
        const hostRelayOnly = Boolean(targetHost?.relayOnly || targetHost?.capabilities?.relayOnly);
        const hasMessages = Boolean(s && (
          (state.activeSessionId === s.sessionId && state.messages.length > 0)
          || relayStore.hasMessages(s.sessionId)
          || state.queuedTurns.some((q) => q.sessionId === s.sessionId)
        ));
        const sessionBusy = Boolean(s && (s.busy || (state.activeSessionId === s.sessionId && (state.streamingTurnId || state.sendingTurn))));
        return { available: true, hostRelayOnly, session: s || null, hasMessages, sessionBusy };
      },
      onToggle: async ({ mode, nextEnabled, session }) => {
        if (mode === 'draft') {
          if (nextEnabled) saveDraft('', '');
          const cleared = clearStagedAttachments();
          renderHosts();
          syncComposerActionButtons();
          showToast(nextEnabled
            ? (cleared ? '已开启新会话 Pure Relay 模式并清空待上传附件' : '已为下一条新会话开启 Pure Relay 模式')
            : (cleared ? '已取消新会话 Pure Relay 模式并清空暂存附件' : '已取消新会话 Pure Relay 模式'));
          return;
        }
        if (!session?.sessionId) return;
        try {
          if (nextEnabled) {
            const res = await api(`/api/sessions/${encodeURIComponent(session.sessionId)}`, {
              method: 'PATCH',
              body: JSON.stringify({ relayOnly: true }),
            });
            if (res?.session) {
              const idx = state.sessions.findIndex((item) => item.sessionId === session.sessionId);
              if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...res.session };
            }
            saveDraft(session.sessionId, '');
            const cleared = clearStagedAttachments();
            renderHosts();
            syncComposerActionButtons();
            showToast(cleared
              ? '当前会话已开启 Pure Relay 模式并清空待上传附件'
              : '当前会话已开启 Pure Relay 模式（云端零落盘）');
          } else {
            const oldId = session.sessionId;
            const unsentText = els.promptInput?.value || '';
            clearStagedAttachments();
            await createNewSession({
              hostId: session.hostId,
              workspaceId: session.workspaceId || '',
              workspaceTitle: session.workspaceTitle || '',
              title: session.title || '新对话',
              relayOnly: false,
            });
            if (unsentText && els.promptInput) {
              els.promptInput.value = unsentText;
              autoResizePrompt();
              syncComposerActionButtons();
            }
            api(`/api/sessions/${encodeURIComponent(oldId)}`, { method: 'DELETE' }).catch(() => {});
            state.sessions = state.sessions.filter((item) => item.sessionId !== oldId);
            renderHosts();
            showToast('已关闭 Pure Relay 模式');
          }
        } catch (err) {
          showToast(err?.message || '切换 Pure Relay 模式失败');
        }
      },
    });
  }

  function appendRelaySessionBadge(row, session, doc = globalScope.document) {
    if (!row || !session?.relayOnly || !doc) return;
    const pill = Object.assign(doc.createElement('span'), { className: 'tree-session-relay-badge', textContent: 'Relay' });
    row.appendChild(pill);
  }

  function mergeRelayVisibleMessages(relayStore, sessionId, active, incoming, currentMessages, isSameMessage) {
    if (active?.dshSessionId) relayStore.setExternalSessionId(sessionId, active.dshSessionId);
    const relayMerged = relayStore.mergeCloudMessages(sessionId, incoming);
    const inflightOpt = (currentMessages || []).filter((m) => m._optimistic && !relayMerged.some((r) => isSameMessage(r, m)));
    return inflightOpt.length ? [...relayMerged, ...inflightOpt] : relayMerged;
  }

  function createWorkspaceIconSvg({ isOpen = false, isUngrouped = false } = {}, doc = globalScope.document) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('workspace-icon');
    if (isOpen) svg.classList.add('open');
    if (isUngrouped) svg.classList.add('ungrouped');

    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.35');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', isUngrouped
      ? 'M2.25 9.25V4.5A1.5 1.5 0 0 1 3.75 3h8.5a1.5 1.5 0 0 1 1.5 1.5v4.75M2.25 9.25h3.1l1.15 1.5h3l1.15-1.5h3.1M2.25 9.25v2.25A1.5 1.5 0 0 0 3.75 13h8.5a1.5 1.5 0 0 0 1.5-1.5V9.25'
      : isOpen
        ? 'M2 12.25V4.25A1.25 1.25 0 0 1 3.25 3h2.9c.38 0 .74.18.97.48l.63.84c.23.3.59.48.97.48h3.78A1.25 1.25 0 0 1 13.75 6v1M2.15 12.5h9.95a1.1 1.1 0 0 0 1.06-.8l1.05-3.6A.9.9 0 0 0 13.35 7H4.3a1.1 1.1 0 0 0-1.06.8l-1.09 4.7Z'
        : 'M2 4.25A1.25 1.25 0 0 1 3.25 3h2.9c.38 0 .74.18.97.48l.63.84c.23.3.59.48.97.48h4.03A1.25 1.25 0 0 1 14 5.8v5.95A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z');
    svg.appendChild(path);
    return svg;
  }

  function canEditComposerContextTier(session, hostInfo, canEditPreferences) {
    if (!canEditPreferences) return false;
    const adapter = String(hostInfo?.adapterType || session?.agentType || '').trim().toLowerCase();
    return adapter === 'copilot-cli'
      && (session.isSuperMaster || !session.sessionRole || session.sessionRole === 'direct' || session.sessionRole === 'project_coordinator');
  }

  function syncComposerContextTierUi({
    groupEl,
    session,
    inChat,
    editable,
    savingMap,
  }) {
    const pending = editable && inChat && savingMap?.has(`${session.sessionId}:contextTier`)
      ? savingMap.get(`${session.sessionId}:contextTier`)
      : undefined;
    const pref = editable && inChat
      ? (pending !== undefined ? pending : session?.chatPreferences?.contextTier?.value)
      : null;
    const mode = pref?.mode === 'long_context' ? 'long_context' : 'default';
    if (groupEl) {
      groupEl.classList.toggle('hidden', !(inChat && editable));
      for (const opt of groupEl.querySelectorAll('[data-context-tier]')) {
        opt.setAttribute('aria-checked', String(Boolean(inChat && editable && opt.dataset.contextTier === mode)));
      }
    }
    return {
      mode,
      isLongContext: mode === 'long_context',
      isSaving: Boolean(inChat && editable && savingMap?.has(`${session.sessionId}:contextTier`)),
    };
  }

  function renderReasoningAndContextPicker({
    els,
    active,
    inChat,
    editable,
    contextEditable,
    isProjectLead,
    once,
    policyEffort,
    labels,
    savingMap,
    closeMenu,
  }) {
    els.smReasoningPicker.classList.toggle('hidden', !inChat);
    if (!inChat) closeMenu(els.smReasoningBtn, els.smReasoningMenu);
    const isSm = editable && active.isSuperMaster;
    const pref = editable ? active.chatPreferences?.reasoning?.value : null;
    const allowsAdaptive = editable && (isSm || isProjectLead);
    const current = pref?.mode === 'model-default' ? 'auto' : pref?.mode === 'adaptive' && allowsAdaptive ? 'adaptive' : pref?.effort;
    let label = '推理深度：当前会话不可调整';
    if (once?.effort) {
      label = `推理深度：${labels[once.effort]} · 仅本轮${isSm ? '（旧版；故障切换时不复验档位）' : ''}`;
    } else if (isSm) {
      const inherited = `Super Master 策略：${labels[policyEffort] || '未读取'}`;
      label = `推理深度：${current ? `${labels[current]} · 已保存，执行仍用` : ''}${inherited}`;
    } else if (editable) {
      label = `推理深度：${labels[current] || labels.auto} · 当前会话`;
    }
    const ctxUi = syncComposerContextTierUi({
      groupEl: els.composerContextTierGroup,
      session: active,
      inChat,
      editable: contextEditable,
      savingMap,
    });
    if (ctxUi.isLongContext) label = `${label} · 1M 上下文`;
    els.smReasoningOptions.classList.toggle('hidden', !editable);
    els.smReasoningUnavailable.classList.toggle('hidden', editable);
    els.smReasoningScopeNote.classList.toggle('hidden', !isSm);
    els.smReasoningOnceToggle.querySelector('strong').textContent = isSm ? '仅本轮覆写（旧版即时发送）' : '仅本轮覆写';
    els.smReasoningOnceToggle.querySelector('small').classList.toggle('hidden', !isSm);
    els.smReasoningOnceToggle.setAttribute('aria-checked', String(Boolean(once)));
    els.smReasoningStatus.textContent = label;
    els.smReasoningBtn.setAttribute('aria-label', label);
    els.smReasoningBtn.classList.toggle('is-override', Boolean(once?.effort || ctxUi.isLongContext));
    els.smReasoningBtn.setAttribute('aria-disabled', String((editable && savingMap.has(`${active.sessionId}:reasoning`)) || ctxUi.isSaving));
    for (const opt of els.smReasoningOptions.querySelectorAll('[data-effort]')) {
      const effort = opt.dataset.effort;
      opt.classList.toggle('hidden', (!allowsAdaptive && effort === 'adaptive')
        || Boolean(once && (effort === 'inherit' || (isSm && effort === 'auto'))));
      opt.setAttribute('aria-checked', String(editable && effort === (once ? once.effort : current || 'inherit')));
    }
  }

  const api = {
    bindComposerMenu,
    closeComposerMenu,
    createCopilotQuotaSection,
    isDshUsingCopilotModel,
    findSameMachineCopilotQuotaPeer,
    resolveCopilotQuotaContext,
    createCopilotFleetSection,
    createRelayModeSection,
    createRelaySessionController,
    appendRelaySessionBadge,
    mergeRelayVisibleMessages,
    createWorkspaceIconSvg,
    isFleetSlashPrompt,
    canEditComposerContextTier,
    syncComposerContextTierUi,
    renderReasoningAndContextPicker,
  };
  globalScope.HubComposerMenus = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
