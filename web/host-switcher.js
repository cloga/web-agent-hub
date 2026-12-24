(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function isCompactComposerViewport() {
    if (typeof window === 'undefined') return false;
    const coarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const narrow = Boolean(window.matchMedia && window.matchMedia('(max-width: 768px)').matches)
      || (typeof window.innerWidth === 'number' && window.innerWidth <= 768);
    return coarse || narrow;
  }

  function resolvePromptPlaceholder({ compact = isCompactComposerViewport(), language = 'zh-CN' } = {}) {
    if (compact) {
      return language === 'en' ? 'Message…' : '输入消息…';
    }
    return language === 'en'
      ? 'Message, drag or Ctrl+V to attach… (Enter to send · Shift+Enter for new line)'
      : '输入消息，支持拖拽或 Ctrl+V 粘贴文件/截图…（Enter 发送 · Shift+Enter 换行）';
  }

  function bindResponsivePlaceholder(textarea, getLanguage) {
    if (!textarea) return () => {};
    const sync = () => {
      const language = typeof getLanguage === 'function' ? getLanguage() : 'zh-CN';
      textarea.placeholder = resolvePromptPlaceholder({
        compact: isCompactComposerViewport(),
        language,
      });
    };
    sync();
    window.addEventListener('resize', sync, { passive: true });
    for (const query of ['(max-width: 768px)', '(pointer: coarse)']) {
      const mq = window.matchMedia ? window.matchMedia(query) : null;
      if (mq && typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', sync);
      }
    }
    return sync;
  }

  function adapterBadgeLabel(adapterType, adapterLabel) {
    const customLabel = typeof adapterLabel === 'string' ? adapterLabel.trim() : '';
    if (customLabel) return customLabel;
    if (adapterType === 'dsh') return 'DSH';
    if (adapterType === 'copilot-cli') return 'Copilot CLI';
    if (adapterType === 'other') return 'Other';
    return adapterType ? String(adapterType) : '';
  }

  function createPlusIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.1');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const l1 = document.createElementNS(SVG_NS, 'line');
    l1.setAttribute('x1', '12');
    l1.setAttribute('y1', '5');
    l1.setAttribute('x2', '12');
    l1.setAttribute('y2', '19');
    const l2 = document.createElementNS(SVG_NS, 'line');
    l2.setAttribute('x1', '5');
    l2.setAttribute('y1', '12');
    l2.setAttribute('x2', '19');
    l2.setAttribute('y2', '12');
    svg.append(l1, l2);
    return svg;
  }

  function createHostSwitcher({
    button,
    menu,
    getState,
    getActiveSession,
    hostActivityLabel,
    findLatestHostSession,
    onSelectHost,
    onNewChatOnHost,
    onManageHosts,
    getLanguage,
  }) {
    if (!button || !menu) {
      return { open() {}, close() {}, refresh() {} };
    }

    const lang = () => (typeof getLanguage === 'function' && getLanguage() === 'en' ? 'en' : 'zh-CN');
    const isEn = () => lang() === 'en';
    const isOpen = () => !menu.classList.contains('hidden');

    function menuItems() {
      return [...menu.querySelectorAll('[role="menuitem"]')].filter((el) => !el.disabled && el.getClientRects().length);
    }

    function close(restoreFocus = false) {
      if (!isOpen()) return;
      menu.classList.add('hidden');
      button.setAttribute('aria-expanded', 'false');
      if (restoreFocus) button.focus();
    }

    function render() {
      const state = getState() || {};
      const hosts = Array.isArray(state.hosts) ? state.hosts : [];
      const activeSession = typeof getActiveSession === 'function' ? getActiveSession() : null;
      const isRoom = Boolean(activeSession && (activeSession.kind === 'room' || activeSession.isRoom));
      const currentHostId = (!isRoom && activeSession && activeSession.hostId) || state.selectedHostId || '';
      const onlineCount = hosts.filter((h) => h && h.online).length;
      const en = isEn();

      const triggerLabel = en
        ? `Switch host or start chat (${onlineCount}/${hosts.length} online)`
        : `切换宿主机或新建对话（${onlineCount}/${hosts.length} 在线）`;
      button.title = triggerLabel;
      button.setAttribute('aria-label', triggerLabel);
      menu.setAttribute('aria-label', en ? 'Quick host switcher' : '快速切换宿主机');

      if (!isOpen()) return;

      menu.replaceChildren();

      const header = document.createElement('div');
      header.className = 'host-switcher-header';
      const title = document.createElement('span');
      title.className = 'host-switcher-title';
      title.textContent = en
        ? `Hosts · ${onlineCount}/${hosts.length} online`
        : `宿主机 · ${onlineCount}/${hosts.length} 在线`;
      header.appendChild(title);

      if (typeof onManageHosts === 'function') {
        const manageBtn = document.createElement('button');
        manageBtn.type = 'button';
        manageBtn.className = 'host-switcher-manage-btn';
        manageBtn.setAttribute('role', 'menuitem');
        manageBtn.textContent = en ? 'Manage' : '管理';
        manageBtn.addEventListener('click', () => {
          close(false);
          onManageHosts();
        });
        header.appendChild(manageBtn);
      }
      menu.appendChild(header);

      const list = document.createElement('div');
      list.className = 'host-switcher-list';

      if (hosts.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'host-switcher-empty';
        empty.textContent = en ? 'No hosts connected yet.' : '暂无宿主机节点';
        list.appendChild(empty);
        menu.appendChild(list);
        return;
      }

      const sorted = [...hosts].sort((a, b) => Number(Boolean(b?.online)) - Number(Boolean(a?.online)));

      for (const host of sorted) {
        if (!host || !host.hostId) continue;
        const isCurrent = host.hostId === currentHostId && !isRoom;
        const hostName = String(host.displayName || host.hostId);
        const latestSession = typeof findLatestHostSession === 'function' ? findLatestHostSession(host.hostId) : null;
        const canOpen = Boolean(host.online || latestSession);

        const row = document.createElement('div');
        row.className = 'host-switcher-row';
        row.dataset.hostId = host.hostId;
        if (isCurrent) row.classList.add('is-current');
        if (!host.online) row.classList.add('is-offline');

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'host-switcher-item';
        mainBtn.setAttribute('role', 'menuitem');
        mainBtn.dataset.hostAction = 'select';
        if (!canOpen) mainBtn.disabled = true;

        const dot = document.createElement('span');
        dot.className = `status-dot ${host.online ? 'online' : 'offline'}`;
        dot.setAttribute('aria-hidden', 'true');

        const info = document.createElement('span');
        info.className = 'host-switcher-item-info';

        const nameRow = document.createElement('span');
        nameRow.className = 'host-switcher-item-name-row';
        const nameEl = document.createElement('span');
        nameEl.className = 'host-switcher-item-name';
        nameEl.textContent = hostName;
        nameRow.appendChild(nameEl);

        if (isCurrent) {
          const badge = document.createElement('span');
          badge.className = 'host-switcher-current-tag';
          badge.textContent = en ? 'Current' : '当前';
          nameRow.appendChild(badge);
        }

        const metaEl = document.createElement('span');
        metaEl.className = 'host-switcher-item-meta';
        const metaParts = [];
        if (host.machine) metaParts.push(String(host.machine));
        const adapter = adapterBadgeLabel(host.adapterType, host.adapterLabel);
        if (adapter) metaParts.push(adapter);
        if (host.relayOnly || host.capabilities?.relayOnly) metaParts.push('Relay');
        if (host.online) {
          const activity = typeof hostActivityLabel === 'function' ? hostActivityLabel(host) : '';
          metaParts.push(activity || (en ? 'Online' : '在线'));
          const loadUi = typeof window !== 'undefined' ? window.HostLoadUi : null;
          const compactLoad = loadUi && host.loadSummary?.freshness === 'fresh'
            ? loadUi.formatCompactLoad(host.loadSummary, { language: en ? 'en' : 'zh-CN' })
            : '';
          if (compactLoad) metaParts.push(compactLoad);
        } else {
          metaParts.push(en ? 'Offline' : '离线');
          const loadUi = typeof window !== 'undefined' ? window.HostLoadUi : null;
          const lastLoad = loadUi && host.lastKnownLoad
            ? loadUi.formatCompactLoad(host.lastKnownLoad, { language: en ? 'en' : 'zh-CN' })
            : '';
          if (lastLoad) metaParts.push(`${en ? 'Prior' : '失联前'} ${lastLoad}`);
        }
        metaEl.textContent = metaParts.join(' · ');

        info.append(nameRow, metaEl);
        mainBtn.append(dot, info);
        mainBtn.addEventListener('click', () => {
          close(false);
          if (typeof onSelectHost === 'function') {
            Promise.resolve(onSelectHost(host, latestSession)).catch(() => {});
          }
        });
        row.appendChild(mainBtn);

        if (host.online && typeof onNewChatOnHost === 'function') {
          const newBtn = document.createElement('button');
          newBtn.type = 'button';
          newBtn.className = 'host-switcher-new-btn';
          newBtn.setAttribute('role', 'menuitem');
          newBtn.dataset.hostAction = 'new-chat';
          const newLabel = en ? `New 1:1 chat on ${hostName}` : `在「${hostName}」新建 1:1 对话`;
          newBtn.title = newLabel;
          newBtn.setAttribute('aria-label', newLabel);
          newBtn.appendChild(createPlusIcon());
          newBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            close(false);
            Promise.resolve(onNewChatOnHost(host)).catch(() => {});
          });
          row.appendChild(newBtn);
        }

        list.appendChild(row);
      }

      menu.appendChild(list);
    }

    function open(focusLast = false) {
      menu.classList.remove('hidden');
      button.setAttribute('aria-expanded', 'true');
      render();
      const visible = menuItems();
      const target = focusLast ? visible[visible.length - 1] : visible[0];
      target?.focus();
    }

    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (isOpen()) close(true);
      else open(false);
    });

    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        open(event.key === 'ArrowUp');
      } else if (event.key === 'Escape' && isOpen()) {
        event.preventDefault();
        close(true);
      }
    });

    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'Tab') {
        close(false);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const visible = menuItems();
      if (!visible.length) return;
      const idx = visible.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? visible.length - 1
          : (idx + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length;
      visible[next]?.focus();
    });

    document.addEventListener('click', (event) => {
      if (!isOpen()) return;
      if (!button.contains(event.target) && !menu.contains(event.target)) {
        close(false);
      }
    });

    return {
      open,
      close,
      refresh: render,
    };
  }

  window.HostSwitcher = Object.freeze({
    isCompactComposerViewport,
    resolvePromptPlaceholder,
    bindResponsivePlaceholder,
    createHostSwitcher,
  });
})();
