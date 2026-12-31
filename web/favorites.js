(() => {
  'use strict';

  const FAVORITES_FOLD_STORAGE_KEY = 'hub_favorites_fold_v1';
  const ACTIVE_FAVORITE_STORAGE_PREFIX = 'web_agent_hub_active_favorite:';

  function loadFavoritesCollapsed() {
    try {
      const accordion = localStorage.getItem('hub_sidebar_expanded_section_v1');
      if (accordion === 'favorites') return false;
      if (accordion && accordion !== 'favorites') return true;
      const raw = localStorage.getItem(FAVORITES_FOLD_STORAGE_KEY);
      if (raw === 'false' || raw === '0') return false;
      return true;
    } catch {
      return true;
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
      onBeginFavoriteLoading,
      setSessionLoading,
      renderMessages,
      createSidebarSection,
      createSidebarSessionMeta,
      createSidebarLeadingIcon,
      createActionSvg,
      resolveUnifiedSessionStatus,
      formatRelativeTime,
      createDragHandleIcon,
      bindSidebarReorder,
      getPendingModelPreference,
    } = deps;

    let favorites;

    function currentFavorites() {
      if (favorites?.member !== state.member) {
        favorites = {
          member: state.member, snapshot: null, request: 0, applied: 0, listApplied: 0, invalidatedThrough: 0,
          error: '', pending: false, collapsed: loadFavoritesCollapsed(), expanded: false,
          selectedKey: '', itemRevisions: new Map(), openIntent: null, openedBinding: null, loadingRollback: null,
        };
      }
      return favorites;
    }

    function activeFavoriteStorageKey() {
      const mid = state.member?.memberId;
      return mid ? `${ACTIVE_FAVORITE_STORAGE_PREFIX}${mid}` : '';
    }

    function saveActiveFavoriteOrigin(sessionId, key) {
      if (embedMode) return;
      const storageKey = activeFavoriteStorageKey();
      if (!storageKey) return;
      try {
        if (sessionId && key) localStorage.setItem(storageKey, JSON.stringify({ sessionId: String(sessionId), key: String(key) }));
        else localStorage.removeItem(storageKey);
      } catch {}
    }

    function restoreFavoriteSourceForSession(sessionId) {
      if (embedMode || !sessionId) return '';
      const storageKey = activeFavoriteStorageKey();
      if (!storageKey) return '';
      let saved = null;
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) saved = JSON.parse(raw);
      } catch {
        return '';
      }
      if (!saved || saved.sessionId !== sessionId || !saved.key) return '';
      const items = currentFavorites().snapshot?.items;
      if (!Array.isArray(items) || items.length === 0) return '';
      const matched = items.find((item) => item && (item.key === saved.key || item.sessionId === sessionId));
      if (!matched) {
        saveActiveFavoriteOrigin('', '');
        return '';
      }
      return matched.key;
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

    function beginFavoriteLoading(view, item) {
      if (!view.loadingRollback) {
        view.loadingRollback = {
          sessionId: state.activeSessionId,
          messages: Array.isArray(state.messages) ? state.messages.slice() : [],
          title: els?.chatTitle ? els.chatTitle.textContent : '',
        };
      }
      onBeginFavoriteLoading?.();
      state.messages = [];
      if (els?.chatTitle) els.chatTitle.textContent = item?.title || nav('untitled');
      setSessionLoading?.(true, { timeoutMs: 10000 });
      renderMessages?.();
    }

    function endFavoriteLoading(view) {
      const snap = view.loadingRollback;
      view.loadingRollback = null;
      if (snap && state.activeSessionId === snap.sessionId) {
        state.messages = snap.messages;
        if (els?.chatTitle) els.chatTitle.textContent = snap.title;
      }
      setSessionLoading?.(false);
      renderMessages?.();
    }

    function invalidateFavoriteAccess(view, message, { key, sessionId } = {}) {
      if (currentFavorites() !== view) return;
      view.applied = ++view.request;
      if (key && !sessionId) {
        if (view.openIntent?.key === key) {
          view.openIntent = null;
          endFavoriteLoading(view);
        }
        if (view.openedBinding?.key === key) view.openedBinding = null;
      } else {
        view.invalidatedThrough = view.applied;
        if (view.openIntent) {
          view.openIntent = null;
          endFavoriteLoading(view);
        }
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

    function isFavorited(hostId, dshSessionId, sessionId) {
      const items = currentFavorites().snapshot?.items;
      if (!Array.isArray(items) || items.length === 0) return false;
      const key = favoriteKey(hostId, dshSessionId, sessionId);
      return items.some((item) => item.key === key);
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
      row.dataset.favoriteControl = `original:${key}`;
      if (!embedMode && state.member) {
        wrap.classList.add('has-favorite-star');
        wrap.appendChild(createFavoriteStar(key, title, 'tree'));
      }
    }

    async function openFavorite(item) {
      const view = currentFavorites();
      if (!view.snapshot || navigator.onLine === false || (!item.sessionId && !item.online)) return;
      const liveSession = findLiveFavoriteSession(item);
      if (liveSession?.sessionId) {
        view.error = '';
        toggleSidebar(false);
        try {
          await selectSession(liveSession.sessionId, { expandTree: false, favoriteSource: item.key });
        } catch (error) {
          if (currentFavorites() !== view) return;
          view.error = 'favoriteOpenError';
          renderSessions();
        }
        return;
      }

      const sequence = ++view.request;
      const intent = view.openIntent = { key: item.key };
      view.error = '';
      toggleSidebar(false);
      beginFavoriteLoading(view, item);
      try {
        const { session } = await api('/api/sessions', {
          method: 'POST', timeoutMs: 10000,
          body: JSON.stringify({ favoriteKey: item.key, favoriteMemberId: view.member.memberId }),
        });
        if (currentFavorites() !== view || view.openIntent !== intent || sequence <= view.invalidatedThrough || navigator.onLine === false
          || !view.snapshot?.items.some((entry) => entry.key === item.key)) {
          if (currentFavorites() === view && view.openIntent === intent) {
            view.openIntent = null;
            endFavoriteLoading(view);
          }
          return;
        }
        const index = state.sessions.findIndex((entry) => entry.sessionId === session.sessionId);
        if (index >= 0) state.sessions[index] = session;
        else state.sessions.unshift(session);
        if (index < 0 && !item.sessionId) view.openedBinding = { key: item.key, session, through: view.request };
        await selectSession(session.sessionId, { expandTree: false, favoriteSource: item.key });
      } catch (error) {
        if (currentFavorites() !== view) return;
        const stillCurrent = view.openIntent === intent;
        if (stillCurrent) {
          view.openIntent = null;
          endFavoriteLoading(view);
        }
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

    function normalizeModelPreference(pref) {
      if (!pref || typeof pref !== 'object') return null;
      if (pref.mode === 'automatic') return { mode: 'automatic' };
      if (pref.mode === 'pinned' && typeof pref.id === 'string' && pref.id.trim()) {
        return { mode: 'pinned', id: pref.id.trim() };
      }
      return null;
    }

    function findLiveFavoriteSession(item) {
      const sessions = Array.isArray(state.sessions) ? state.sessions : [];
      if (item?.sessionId) return sessions.find((s) => s.sessionId === item.sessionId) || null;
      if (item?.dshSessionId) {
        return sessions.find((s) => s.hostId === item.hostId && s.dshSessionId === item.dshSessionId) || null;
      }
      return null;
    }

    function parseFavoriteTimestampMs(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim()) {
        const ms = Date.parse(value);
        if (Number.isFinite(ms)) return ms;
      }
      return Number.NEGATIVE_INFINITY;
    }

    function resolveFavoriteUpdatedAt(item) {
      const live = findLiveFavoriteSession(item);
      const itemMs = parseFavoriteTimestampMs(item?.updatedAt);
      const liveMs = parseFavoriteTimestampMs(live?.updatedAt);
      if (liveMs > itemMs) return { updatedAt: live.updatedAt, updatedMs: liveMs };
      return { updatedAt: item?.updatedAt || live?.updatedAt || '', updatedMs: itemMs };
    }

    function sortFavoritesByUpdatedAt(items) {
      return items
        .map((item, idx) => ({ item, idx, ...resolveFavoriteUpdatedAt(item) }))
        .sort((a, b) => (b.updatedMs !== a.updatedMs ? b.updatedMs - a.updatedMs : a.idx - b.idx));
    }

    function isRelayFavorite(item) {
      if (item?.relayOnly) return true;
      return Boolean(findLiveFavoriteSession(item)?.relayOnly);
    }

    function resolveInheritedModelPreference(item) {
      const source = findLiveFavoriteSession(item);
      const pending = source && typeof getPendingModelPreference === 'function'
        ? normalizeModelPreference(getPendingModelPreference(source.sessionId))
        : null;
      if (pending) return pending;
      const livePref = normalizeModelPreference(source?.chatPreferences?.model?.value);
      if (livePref) return livePref;
      const livePreferredModel = typeof source?.preferredModel === 'string' ? source.preferredModel.trim() : '';
      if (livePreferredModel) return { mode: 'pinned', id: livePreferredModel };
      return normalizeModelPreference(item.modelPreference);
    }

    async function startNewSessionFromFavorite(item) {
      const view = currentFavorites();
      if (!view.snapshot || view.startingNewChat || view.pending || navigator.onLine === false || !item.online || !item.hostId) return;
      view.startingNewChat = true;
      view.error = '';
      renderSessions();
      try {
        const ungrouped = item.workspaceId === '__ungrouped__';
        const modelPreference = resolveInheritedModelPreference(item);
        state.selectedHostId = item.hostId;
        const session = await createNewSession({
          hostId: item.hostId,
          workspaceId: ungrouped ? '' : (item.workspaceId || ''),
          workspaceTitle: ungrouped ? '' : (item.workspaceTitle || ''),
          ...(modelPreference ? { modelPreference } : {}),
        });
        toggleSidebar(false);
        if (currentFavorites() !== view) return;
        if (session?.sessionId) {
          const key = JSON.stringify([session.sessionId]);
          await editFavorite({ key, action: 'add' });
          if (currentFavorites() !== view) return;
          const sorted = sortFavoritesByUpdatedAt(view.snapshot?.items || []);
          const addedIndex = sorted.findIndex(({ item: entry }) => entry.key === key);
          if (addedIndex >= 0) {
            if (addedIndex >= 8) view.expanded = true;
            if (state.activeSessionId === session.sessionId) view.selectedKey = key;
          }
        }
      } catch {
        if (currentFavorites() !== view) return;
        view.error = 'favoriteNewChatError';
      } finally {
        view.startingNewChat = false;
        if (currentFavorites() === view) renderSessions();
      }
    }

    function renderSection(activeSession = null, hasActive = false) {
      if (embedMode || !state.member) return null;
      const view = currentFavorites();
      const offline = navigator.onLine === false;
      const items = offline ? [] : view.snapshot?.items || [];
      const { section } = createSidebarSection({
        key: 'favorites', className: 'favorites-section', icon: createFavoriteIcon(), collapsed: view.collapsed,
        count: view.snapshot && !offline ? items.length : null, setCollapsed,
        hasActive: Boolean(hasActive),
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

      const sortedEntries = sortFavoritesByUpdatedAt(items);
      const visibleEntries = view.expanded ? sortedEntries : sortedEntries.slice(0, 8);
      for (const { item, updatedAt } of visibleEntries) {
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
          sessionId, dshSessionId: item.dshSessionId, updatedAt, isBusy: item.busy, isActive,
        });
        button.setAttribute('aria-disabled', String(!item.sessionId && !item.online));
        if (isActive && view.selectedKey === item.key) button.setAttribute('aria-current', 'true');
        const primary = document.createElement('span');
        primary.className = 'favorite-primary';
        const title = document.createElement('span');
        title.className = 'tree-session-title';
        title.textContent = item.title;
        primary.append(title, createSidebarSessionMeta(status, formatRelativeTime(updatedAt)));
        const secondary = document.createElement('span');
        secondary.className = 'favorite-source';
        const machine = item.machine || nav('unknownMachine');
        const agent = item.agent || nav('unknownAgent');
        const path = [machine, agent, item.workspaceTitle || nav('ungrouped'), item.title].join(' → ');
        const fullPath = item.workspacePath ? `${path} (${item.workspacePath})` : path;
        secondary.textContent = `${machine} · ${agent}`;
        button.title = `${fullPath} · ${status.label}${updatedAt ? ` · ${updatedAt}` : ''}`;
        const copy = document.createElement('span');
        copy.className = 'favorite-copy';
        copy.append(primary, secondary);
        button.append(createSidebarLeadingIcon(isRelayFavorite(item) ? 'chat-relay' : 'chat'), copy);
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

        row.append(button, newChatBtn, createFavoriteStar(item.key, item.title, 'favorites'));
        group.appendChild(row);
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

    function matchesActiveFavorite(isMachineViewActive, activeSession, { ignoreCollapsed = false } = {}) {
      const view = currentFavorites();
      const raw = !embedMode && (ignoreCollapsed || !view.collapsed) && navigator.onLine !== false ? view.snapshot?.items || [] : [];
      const sorted = sortFavoritesByUpdatedAt(raw);
      return Boolean(isMachineViewActive && activeSession && sorted.some(({ item }, index) =>
        (view.expanded || index < 8) && item.key === view.selectedKey && (item.sessionId
          ? item.sessionId === activeSession.sessionId
          : item.hostId === activeSession.hostId && item.dshSessionId && item.dshSessionId === activeSession.dshSessionId)));
    }

    function isFavoriteSelected(isMachineViewActive, activeSession) {
      return matchesActiveFavorite(isMachineViewActive, activeSession, { ignoreCollapsed: false });
    }

    function hasActiveFavorite(isMachineViewActive, activeSession) {
      return matchesActiveFavorite(isMachineViewActive, activeSession, { ignoreCollapsed: true });
    }

    function onSessionDeleted(sessionId) {
      if (embedMode) return;
      const view = currentFavorites();
      const shouldRefresh = view.snapshot || view.pending;
      invalidateFavoriteAccess(view, '', { sessionId });
      if (shouldRefresh) refreshSessionsStatus().catch(() => {});
    }

    function onSelectSession(favoriteSource = '', sessionId = '') {
      if (embedMode) return;
      const view = currentFavorites();
      view.selectedKey = favoriteSource;
      view.openIntent = null;
      view.loadingRollback = null;
      saveActiveFavoriteOrigin(favoriteSource ? (sessionId || state.activeSessionId || '') : '', favoriteSource || '');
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
      openFavorite,
      startNewSessionFromFavorite,
      isFavorited,
      isFavoriteSelected,
      hasActiveFavorite,
      onSessionDeleted,
      onSelectSession,
      restoreFavoriteSourceForSession,
      onOffline,
      restoreFocus,
      clearSelectedKey: () => { if (!embedMode) { currentFavorites().selectedKey = ''; saveActiveFavoriteOrigin('', ''); } },
      clearOpenIntent: () => { if (!embedMode) currentFavorites().openIntent = null; },
    };
  }

  window.HubFavorites = { createFavoritesController };
})();
