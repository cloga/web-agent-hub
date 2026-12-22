(() => {
  'use strict';

  const FAVORITES_FOLD_STORAGE_KEY = 'hub_favorites_fold_v1';

  function loadFavoritesCollapsed() {
    try {
      const raw = localStorage.getItem(FAVORITES_FOLD_STORAGE_KEY);
      return raw === 'true' || raw === '1';
    } catch {
      return false;
    }
  }

  function saveFavoritesCollapsed(collapsed) {
    try {
      localStorage.setItem(FAVORITES_FOLD_STORAGE_KEY, collapsed ? 'true' : 'false');
    } catch {
      // ignore storage errors
    }
  }

  function createFavoriteIcon(filled = false) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z');
    path.setAttribute('fill', filled ? 'currentColor' : 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  function createFavoritesController(deps) {
    const {
      state,
      els,
      embedMode,
      api,
      nav,
      renderSessions,
      refreshSessionsStatus,
      selectSession,
      createNewSession,
      toggleSidebar,
      uncollapseMachineForHost,
      setWorkspaceExpanded,
      createSidebarSection,
      createSidebarSessionMeta,
      createSidebarLeadingIcon,
      createActionSvg,
      resolveUnifiedSessionStatus,
      formatRelativeTime,
      createDragHandleIcon,
      bindSidebarReorder,
    } = deps;

    let favorites;

    function currentFavorites() {
      if (favorites?.member !== state.member) {
        favorites = {
          member: state.member, snapshot: null, request: 0, applied: 0, listApplied: 0, invalidatedThrough: 0,
          error: '', pending: false, collapsed: loadFavoritesCollapsed(), expanded: false, details: '',
          selectedKey: '', locatedSessionId: '', itemRevisions: new Map(), openIntent: null, openedBinding: null,
        };
      }
      return favorites;
    }

    function setCollapsed(collapsed) {
      const next = Boolean(collapsed);
      currentFavorites().collapsed = next;
      saveFavoritesCollapsed(next);
    }

    function applyFavorites(view, sequence, snapshot, error = '', fromList = false) {
      if (currentFavorites() !== view) return false;
      const superseded = sequence < view.applied;
      const sameMember = snapshot && snapshot.memberId === view.member?.memberId;
      if (superseded && (!fromList || !sameMember || !view.snapshot)) return false;
      if (sameMember) {
        const preserveCurrent = superseded
          || (!fromList && Boolean(view.snapshot) && snapshot.revision === view.snapshot.revision);
        if (preserveCurrent || snapshot.revision < (view.snapshot?.revision ?? 0)) {
          const byKey = new Map(snapshot.items.map((item) => [item.key, item]));
          view.snapshot.items = view.snapshot.items.flatMap((item) => {
            const current = byKey.get(item.key);
            if (current) return [preserveCurrent ? item : current];
            return view.itemRevisions.get(item.key) > snapshot.revision ? [item] : [];
          });
        } else {
          const previous = new Set((view.snapshot?.items || []).map((item) => item.key));
          view.itemRevisions = new Map(snapshot.items.map(({ key }) =>
            [key, previous.has(key) ? view.itemRevisions.get(key) ?? snapshot.revision : snapshot.revision]));
          view.snapshot = snapshot;
        }
      } else {
        view.snapshot = null;
        view.itemRevisions.clear();
      }
      if (superseded) return false;
      view.applied = sequence;
      view.error = error;
      return true;
    }

    function isFavoriteAccessDenied(error) {
      return [401, 403].includes(error.status) || error.code === 'FAVORITES_MEMBER_CHANGED';
    }

    function invalidateFavoriteAccess(view, message, { key, sessionId } = {}) {
      if (currentFavorites() !== view) return;
      view.applied = ++view.request;
      if (key && !sessionId) {
        if (view.openIntent?.key === key) view.openIntent = null;
        if (view.openedBinding?.key === key) view.openedBinding = null;
      } else {
        view.invalidatedThrough = view.applied;
        view.openedBinding = null;
      }
      if ((key || sessionId) && view.snapshot) {
        view.snapshot.items = view.snapshot.items.filter((item) =>
          !(key && item.key === key) && !(sessionId && item.sessionId === sessionId));
      } else {
        view.snapshot = null;
      }
      view.canClearUnavailable = false;
      view.error = message;
    }

    async function fetchSidebarSessions() {
      const view = currentFavorites();
      const sequence = ++view.request;
      try {
        const data = await api('/api/sessions');
        if (currentFavorites() !== view || (data.memberId && data.memberId !== view.member?.memberId)) {
          throw Object.assign(new Error('账号已切换，请重新加载页面。'), { code: 'FAVORITES_MEMBER_CHANGED' });
        }
        if (sequence <= view.invalidatedThrough || sequence < view.listApplied) return null;
        view.listApplied = sequence;
        applyFavorites(view, sequence, data.favorites, data.favorites ? '' : 'unavailableFavorites', true);
        const binding = view.openedBinding;
        if (binding) {
          const sameSession = (entry) => entry.key === binding.key
            && (!entry.sessionId || entry.sessionId === binding.session.sessionId);
          if (sequence > binding.through || !data.favorites?.items.some(sameSession)
            || !view.snapshot?.items.some(sameSession)
            || data.sessions.some((session) => session.sessionId === binding.session.sessionId)) {
            view.openedBinding = null;
          } else {
            data.sessions = [binding.session, ...data.sessions];
          }
        }
        return data;
      } catch (error) {
        if (isFavoriteAccessDenied(error)) invalidateFavoriteAccess(view, 'unavailableFavorites');
        else applyFavorites(view, sequence, null, 'unavailableFavorites');
        if (currentFavorites() === view) renderSessions();
        throw error;
      }
    }

    async function editFavorite(edit) {
      const view = currentFavorites();
      if (!view.snapshot || view.pending || navigator.onLine === false) return;
      const sequence = ++view.request;
      view.pending = true;
      view.error = '';
      view.canClearUnavailable = false;
      let reread = false;
      renderSessions();
      try {
        const data = await api('/api/session-favorites', {
          method: 'PUT', timeoutMs: 10000,
          body: JSON.stringify({ ...edit, memberId: view.member.memberId, revision: view.snapshot.revision }),
        });
        reread = !applyFavorites(view, sequence, data.favorites);
      } catch (error) {
        const message = error.code === 'FAVORITES_LIMIT_UNAVAILABLE' ? 'favoriteLimit' : 'favoriteSaveError';
        if (isFavoriteAccessDenied(error)) {
          invalidateFavoriteAccess(view, message);
        } else if (error.data?.favorites) {
          applyFavorites(view, sequence, error.data?.favorites, message);
        }
        if (currentFavorites() === view) {
          view.error = message;
          view.canClearUnavailable = error.code === 'FAVORITES_LIMIT_UNAVAILABLE';
        }
      } finally {
        view.pending = false;
        if (currentFavorites() === view) {
          renderSessions();
          if (reread && view.snapshot) refreshSessionsStatus().catch(() => {});
        }
      }
    }

    function favoriteKey(hostId, dshSessionId, sessionId) {
      const linked = currentFavorites().snapshot?.items.find((item) => sessionId ? item.sessionId === sessionId
        : item.hostId === hostId && item.dshSessionId === dshSessionId);
      return linked?.key || JSON.stringify(sessionId ? [sessionId] : [hostId, dshSessionId]);
    }

    function createFavoriteStar(key, title, scope) {
      const view = currentFavorites();
      const saved = Boolean(view.snapshot?.items.some((item) => item.key === key));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'favorite-icon favorite-star';
      button.dataset.favoriteControl = `${scope}:star:${key}`;
      button.setAttribute('aria-pressed', String(saved));
      button.setAttribute('aria-label', nav('star', title));
      button.title = nav(saved ? 'removeFavorite' : 'saveFavorite');
      button.setAttribute('aria-disabled', String(!view.snapshot || view.pending || navigator.onLine === false));
      button.appendChild(createFavoriteIcon(saved));
      button.addEventListener('click', () => editFavorite({ key, action: saved ? 'remove' : 'add' }));
      return button;
    }

    function decorateMachineSessionItem(wrap, row, hostId, dshSessionId, sessionId, title) {
      const key = favoriteKey(hostId, dshSessionId, sessionId);
      row.dataset.favoriteOriginal = key;
      row.dataset.favoriteControl = `original:${key}`;
      if (dshSessionId) row.dataset.favoriteNative = JSON.stringify([hostId, dshSessionId]);
      if (!embedMode && state.member) {
        wrap.classList.add('has-favorite-star');
        wrap.appendChild(createFavoriteStar(key, title, 'tree'));
      }
    }

    function locateFavorite(item) {
      const host = state.hosts.find((entry) => entry.hostId === item.hostId);
      if (!host?.online) return;
      const workspace = host.workspaceTree?.find((ws) => (ws.sessions || []).some((s) => s.sessionId === item.dshSessionId))
        || host.workspaceTree?.find((ws) => ws.workspaceId === item.workspaceId);
      const wsKey = `${item.hostId}:${workspace?.workspaceId || '__web_loose__'}`;
      currentFavorites().locatedSessionId = item.sessionId;
      currentFavorites().selectedKey = '';
      state.machinesSectionCollapsed = false;
      uncollapseMachineForHost(item.hostId);
      state.collapsedAgents.delete(item.hostId);
      setWorkspaceExpanded(wsKey, true);
      state.expandedSessionLists.add(wsKey);
      renderSessions();
      const rows = Array.from(els.sessionList.querySelectorAll('[data-favorite-original]'));
      const row = rows.find((entry) => entry.dataset.favoriteOriginal === item.key)
        || (!item.sessionId && item.dshSessionId
          && rows.find((entry) => entry.dataset.favoriteNative === JSON.stringify([item.hostId, item.dshSessionId])));
      if (row) {
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'center' });
      } else {
        currentFavorites().error = 'notInTree';
        renderSessions();
      }
    }

    async function openFavorite(item) {
      const view = currentFavorites();
      if (!view.snapshot || navigator.onLine === false || (!item.sessionId && !item.online)) return;
      const sequence = ++view.request;
      const intent = view.openIntent = { key: item.key };
      try {
        const { session } = await api('/api/sessions', {
          method: 'POST', timeoutMs: 10000,
          body: JSON.stringify({ favoriteKey: item.key, favoriteMemberId: view.member.memberId }),
        });
        if (currentFavorites() !== view || view.openIntent !== intent || sequence <= view.invalidatedThrough || navigator.onLine === false
          || !view.snapshot?.items.some((entry) => entry.key === item.key)) return;
        const index = state.sessions.findIndex((entry) => entry.sessionId === session.sessionId);
        if (index >= 0) state.sessions[index] = session;
        else state.sessions.unshift(session);
        if (index < 0 && !item.sessionId) view.openedBinding = { key: item.key, session, through: view.request };
        const selection = selectSession(session.sessionId, { expandTree: false, favoriteSource: item.key });
        if (currentFavorites() === view && (view.openIntent === intent
          || (!view.openIntent && state.activeSessionId === session.sessionId && !state.gameRoom?.active))) {
          toggleSidebar(false);
        }
        await selection;
      } catch (error) {
        if (currentFavorites() !== view) return;
        const message = 'favoriteOpenError';
        if (isFavoriteAccessDenied(error)) {
          invalidateFavoriteAccess(view, message);
        } else if (error.status === 404) {
          invalidateFavoriteAccess(view, message, { key: item.key });
          refreshSessionsStatus().catch(() => {});
        }
        view.error = message;
        renderSessions();
      }
    }

    async function startNewSessionFromFavorite(item) {
      const view = currentFavorites();
      if (!view.snapshot || view.startingNewChat || view.pending || navigator.onLine === false || !item.online || !item.hostId) return;
      view.startingNewChat = true;
      view.error = '';
      renderSessions();
      try {
        const ungrouped = item.workspaceId === '__ungrouped__';
        state.selectedHostId = item.hostId;
        const session = await createNewSession({
          hostId: item.hostId,
          workspaceId: ungrouped ? '' : (item.workspaceId || ''),
          workspaceTitle: ungrouped ? '' : (item.workspaceTitle || ''),
        });
        if (currentFavorites() !== view) return;
        if (session?.sessionId) {
          const key = JSON.stringify([session.sessionId]);
          await editFavorite({ key, action: 'add' });
          if (currentFavorites() !== view) return;
          const addedIndex = view.snapshot?.items?.findIndex((entry) => entry.key === key) ?? -1;
          if (addedIndex >= 0) {
            if (addedIndex >= 8) view.expanded = true;
            if (state.activeSessionId === session.sessionId) view.selectedKey = key;
          }
        }
        toggleSidebar(false);
      } catch {
        if (currentFavorites() !== view) return;
        view.error = 'favoriteNewChatError';
      } finally {
        view.startingNewChat = false;
        if (currentFavorites() === view) renderSessions();
      }
    }

    function renderSection(activeSession = null) {
      if (embedMode || !state.member) return null;
      const view = currentFavorites();
      const offline = navigator.onLine === false;
      const items = offline ? [] : view.snapshot?.items || [];
      const { section } = createSidebarSection({
        key: 'favorites', className: 'favorites-section', icon: createFavoriteIcon(), collapsed: view.collapsed,
        count: view.snapshot && !offline ? items.length : null, setCollapsed,
      });
      const notice = document.createElement('div');
      notice.className = 'favorite-notice';
      notice.setAttribute('role', view.error ? 'alert' : 'status');
      const noticeKey = offline ? 'offlineFavorites' : view.error || (!view.collapsed
        ? (view.snapshot ? (items.length ? '' : 'emptyFavorites') : 'loadingFavorites') : '');
      notice.textContent = noticeKey ? nav(noticeKey) : '';
      if (notice.textContent) section.appendChild(notice);
      if (view.canClearUnavailable && view.snapshot && !offline) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'workspace-more-btn';
        clear.textContent = nav('clearFavorites');
        clear.addEventListener('click', () => {
          if (window.confirm(nav('confirmClear'))) {
            editFavorite({ action: 'clear-unavailable' });
          }
        });
        section.appendChild(clear);
      }
      if (view.collapsed) return section;

      const visibleItems = view.expanded ? items : items.slice(0, 8);
      const canDragReorder = visibleItems.length > 1 && typeof createDragHandleIcon === 'function' && typeof bindSidebarReorder === 'function';
      for (const [index, item] of visibleItems.entries()) {
        const group = document.createElement('div');
        group.className = 'favorite-item';
        const row = document.createElement('div');
        row.className = 'favorite-row';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'favorite-open';
        const isActive = Boolean(activeSession && (item.sessionId
          ? item.sessionId === activeSession.sessionId
          : item.dshSessionId && item.hostId === activeSession.hostId && item.dshSessionId === activeSession.dshSessionId));
        const sessionId = item.sessionId || (isActive ? activeSession.sessionId : '');
        const status = resolveUnifiedSessionStatus({
          sessionId, dshSessionId: item.dshSessionId, updatedAt: item.updatedAt, isBusy: item.busy, isActive,
        });
        button.setAttribute('aria-disabled', String(!item.sessionId && !item.online));
        if (isActive && view.selectedKey === item.key) button.setAttribute('aria-current', 'true');
        const primary = document.createElement('span');
        primary.className = 'favorite-primary';
        const title = document.createElement('span');
        title.className = 'tree-session-title';
        title.textContent = item.title;
        primary.append(title, createSidebarSessionMeta(status, formatRelativeTime(item.updatedAt)));
        const secondary = document.createElement('span');
        secondary.className = 'favorite-source';
        const machine = item.machine || nav('unknownMachine');
        const agent = item.agent || nav('unknownAgent');
        const path = [machine, agent, item.workspaceTitle || nav('ungrouped'), item.title].join(' → ');
        const fullPath = item.workspacePath ? `${path} (${item.workspacePath})` : path;
        secondary.textContent = `${machine} · ${agent}`;
        button.title = `${fullPath} · ${status.label}${item.updatedAt ? ` · ${item.updatedAt}` : ''}`;
        const copy = document.createElement('span');
        copy.className = 'favorite-copy';
        copy.append(primary, secondary);
        button.append(createSidebarLeadingIcon('chat'), copy);
        button.addEventListener('click', () => openFavorite(item));

        const newChatBtn = document.createElement('button');
        newChatBtn.type = 'button';
        newChatBtn.className = 'favorite-icon favorite-new-chat';
        newChatBtn.dataset.favoriteControl = `new-chat:${item.key}`;
        const newChatTarget = [item.workspaceTitle || agent, machine].filter(Boolean).join(' · ');
        newChatBtn.setAttribute('aria-label', nav('newFavoriteChat', newChatTarget));
        newChatBtn.title = `${nav('newFavoriteChatTitle')} (${newChatTarget})`;
        newChatBtn.setAttribute('aria-disabled', String(offline || view.startingNewChat || view.pending || !item.online || !item.hostId));
        newChatBtn.appendChild(createActionSvg('plus'));
        newChatBtn.addEventListener('click', () => startNewSessionFromFavorite(item));

        const details = document.createElement('button');
        details.type = 'button';
        details.className = 'favorite-icon favorite-more';
        details.dataset.favoriteControl = `details:${item.key}`;
        details.setAttribute('aria-label', nav('details', item.title));
        details.setAttribute('aria-expanded', String(view.details === item.key));
        details.title = fullPath;
        details.appendChild(createActionSvg('more'));
        details.addEventListener('click', () => {
          view.details = view.details === item.key ? '' : item.key;
          renderSessions();
        });
        let dragHandle = null;
        if (canDragReorder) {
          dragHandle = createDragHandleIcon(nav('dragFavorite'));
          row.appendChild(dragHandle);
        }
        row.append(button, newChatBtn, createFavoriteStar(item.key, item.title, 'favorites'), details);
        if (canDragReorder) {
          bindSidebarReorder({
            itemEl: group,
            dragEl: row,
            handleEl: dragHandle,
            kind: 'favorite',
            key: item.key,
            scope: '__favorites__',
            onCommit: (draggedKey, targetKey, pos) => editFavorite({
              action: 'move', key: draggedKey, anchor: targetKey, position: pos,
            }),
          });
        }
        group.appendChild(row);
        if (view.details === item.key) {
          const panel = document.createElement('div');
          panel.className = 'favorite-details';
          const pathLabel = document.createElement('div');
          pathLabel.textContent = fullPath;
          panel.appendChild(pathLabel);
          for (const [id, text, disabled, onClick] of [
            ['locate', nav('locate'), !item.online, () => locateFavorite(item)],
            ['up', nav('up'), view.pending || !items[index - 1], () => editFavorite({ action: 'move', key: item.key, anchor: items[index - 1].key, position: 'before' })],
            ['down', nav('down'), view.pending || !items[index + 1], () => editFavorite({ action: 'move', key: item.key, anchor: items[index + 1].key, position: 'after' })],
          ]) {
            const action = document.createElement('button');
            action.type = 'button';
            action.dataset.favoriteControl = `${id}:${item.key}`;
            action.textContent = text;
            action.setAttribute('aria-disabled', String(disabled));
            if (!disabled) action.addEventListener('click', onClick);
            panel.appendChild(action);
          }
          group.appendChild(panel);
        }
        section.appendChild(group);
      }
      if (items.length > 8) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'workspace-more-btn';
        more.dataset.favoriteControl = 'show-more';
        more.setAttribute('aria-expanded', String(view.expanded));
        more.textContent = nav(view.expanded ? 'fewerFavorites' : 'moreFavorites', items.length - 8);
        more.addEventListener('click', () => {
          view.expanded = !view.expanded;
          renderSessions();
        });
        section.appendChild(more);
      }
      return section;
    }

    function isFavoriteSelected(isMachineViewActive, activeSession) {
      const view = currentFavorites();
      const visible = !embedMode && !view.collapsed && navigator.onLine !== false ? view.snapshot?.items || [] : [];
      return Boolean(isMachineViewActive && activeSession && visible.some((item, index) =>
        (view.expanded || index < 8) && item.key === view.selectedKey && (item.sessionId
          ? item.sessionId === activeSession.sessionId
          : item.hostId === activeSession.hostId && item.dshSessionId && item.dshSessionId === activeSession.dshSessionId)));
    }

    function getLocatedSessionId() {
      const view = currentFavorites();
      return !embedMode && view.snapshot?.items.some((item) => item.sessionId === view.locatedSessionId)
        ? view.locatedSessionId : '';
    }

    function onSessionDeleted(sessionId) {
      if (embedMode) return;
      const view = currentFavorites();
      const shouldRefresh = view.snapshot || view.pending;
      invalidateFavoriteAccess(view, '', { sessionId });
      if (shouldRefresh) refreshSessionsStatus().catch(() => {});
    }

    function onSelectSession(favoriteSource = '') {
      if (embedMode) return;
      const view = currentFavorites();
      view.selectedKey = favoriteSource;
      view.locatedSessionId = '';
      view.openIntent = null;
    }

    function onOffline() {
      if (embedMode || !state.member) return;
      invalidateFavoriteAccess(currentFavorites(), '');
      renderSessions();
    }

    function restoreFocus(favoriteFocus) {
      if (!favoriteFocus) return;
      const replacement = Array.from(els.sessionList.querySelectorAll('[data-favorite-control]'))
        .find((el) => el.dataset.favoriteControl === favoriteFocus);
      (replacement || els.sessionList.querySelector('[data-sidebar-disclosure="favorites"]'))?.focus({ preventScroll: true });
    }

    return {
      currentFavorites,
      setCollapsed,
      fetchSidebarSessions,
      decorateMachineSessionItem,
      renderSection,
      startNewSessionFromFavorite,
      isFavoriteSelected,
      getLocatedSessionId,
      onSessionDeleted,
      onSelectSession,
      onOffline,
      restoreFocus,
      clearSelectedKey: () => { if (!embedMode) currentFavorites().selectedKey = ''; },
      clearOpenIntent: () => { if (!embedMode) currentFavorites().openIntent = null; },
    };
  }

  window.HubFavorites = { createFavoritesController };
})();
