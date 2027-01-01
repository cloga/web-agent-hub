(function initHubWorkspaceShell(root) {
  'use strict';

  const SIDEBAR_COLLAPSIBLE_SECTIONS = Object.freeze([
    'projects',
    'favorites',
    'rooms',
    'games',
    'machines',
    'devices',
  ]);
  const EXPANDED_SECTION_STORAGE_KEY = 'hub_sidebar_expanded_section_v1';

  function normalizeSectionKey(raw) {
    const k = String(raw || '').trim();
    if (k === 'game-room') return 'games';
    return SIDEBAR_COLLAPSIBLE_SECTIONS.includes(k) ? k : '';
  }

  function loadExpandedSectionKey(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return '';
    try {
      const raw = String(store.getItem(EXPANDED_SECTION_STORAGE_KEY) || '').trim();
      if (raw === 'none') return 'none';
      return normalizeSectionKey(raw);
    } catch {
      return '';
    }
  }

  function saveExpandedSectionKey(key, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    const normalized = key === 'none' || !key ? 'none' : normalizeSectionKey(key);
    if (!normalized) return;
    try {
      store.setItem(EXPANDED_SECTION_STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }

  function expandOnlySection(targetKey, controllers, { persist = true, storage = null } = {}) {
    const target = targetKey === 'none' || !targetKey ? '' : normalizeSectionKey(targetKey);
    for (const key of SIDEBAR_COLLAPSIBLE_SECTIONS) {
      const ctrl = controllers && controllers[key];
      if (!ctrl || typeof ctrl.setCollapsed !== 'function') continue;
      ctrl.setCollapsed(key !== target);
    }
    if (persist) saveExpandedSectionKey(target || 'none', storage);
    return target;
  }

  function reconcileSingleExpand(controllers, { preferredKey = '', storage = null, persist = false } = {}) {
    const expanded = [];
    for (const key of SIDEBAR_COLLAPSIBLE_SECTIONS) {
      const ctrl = controllers && controllers[key];
      if (!ctrl || typeof ctrl.isCollapsed !== 'function') continue;
      if (!ctrl.isCollapsed()) expanded.push(key);
    }
    if (expanded.length <= 1) return expanded[0] || '';
    const pref = normalizeSectionKey(preferredKey);
    const saved = loadExpandedSectionKey(storage);
    const winner = (saved && saved !== 'none' && expanded.includes(saved))
      ? saved
      : ((pref && expanded.includes(pref)) ? pref : expanded[0]);
    for (const key of expanded) {
      if (key === winner) continue;
      controllers[key]?.setCollapsed?.(true);
    }
    if (persist) saveExpandedSectionKey(winner, storage);
    return winner;
  }

  function initialSectionCollapsed(key, defaultCollapsed = true, storage = null) {
    const saved = loadExpandedSectionKey(storage);
    if (!saved) return Boolean(defaultCollapsed);
    return saved !== normalizeSectionKey(key);
  }

  function createSidebarAccordion({ state, getHubProjects, getFavorites, getDeviceControlUi }) {
    const accessors = () => {
      const projects = typeof getHubProjects === 'function' ? getHubProjects() : null;
      const fav = typeof getFavorites === 'function' ? getFavorites() : null;
      const dev = typeof getDeviceControlUi === 'function' ? getDeviceControlUi() : null;
      return {
        projects: { isCollapsed: () => (projects?.isCollapsed ? projects.isCollapsed() : true), setCollapsed: (v) => { projects?.setCollapsed?.(Boolean(v)); } },
        favorites: { isCollapsed: () => (fav?.current ? fav.current().collapsed : true), setCollapsed: (v) => { fav?.setCollapsed?.(Boolean(v)); } },
        rooms: { isCollapsed: () => Boolean(state.roomsCollapsed), setCollapsed: (v) => { state.roomsCollapsed = Boolean(v); } },
        games: { isCollapsed: () => Boolean(state.gameRoomsCollapsed), setCollapsed: (v) => { state.gameRoomsCollapsed = Boolean(v); } },
        machines: { isCollapsed: () => Boolean(state.machinesSectionCollapsed), setCollapsed: (v) => { state.machinesSectionCollapsed = Boolean(v); } },
        devices: { isCollapsed: () => (dev?.isCollapsed ? dev.isCollapsed() : true), setCollapsed: (v) => { dev?.setCollapsed?.(Boolean(v)); } },
      };
    };
    return {
      expandOnly: (sectionKey, opts = {}) => expandOnlySection(sectionKey, accessors(), opts),
      reconcile: (opts = {}) => reconcileSingleExpand(accessors(), opts),
      toggle: (key, nextCollapsed, setCollapsed) => {
        if (!nextCollapsed) expandOnlySection(key, accessors());
        else { setCollapsed(true); saveExpandedSectionKey('none'); }
      },
    };
  }

  function createWorkspaceShell(opts = {}) {
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const panes = new Map();
    let activePaneId = 'chat';
    let renderCallback = null;
    let deactivating = false;
    let lastOverlayEscapeEvent = null;

    const OVERLAY_SELECTOR = 'dialog[open], .modal-backdrop:not(.hidden), .hd-drawer-backdrop:not(.hidden), [role="dialog"][aria-modal="true"]:not(.hidden)';

    function hasBlockingOverlay() {
      return Boolean(doc?.querySelector?.(OVERLAY_SELECTOR));
    }

    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', (e) => {
        if (e && e.key === 'Escape' && hasBlockingOverlay()) lastOverlayEscapeEvent = e;
      }, true);
    }

    function shouldIgnoreEscape(e) {
      return Boolean(!e || e.defaultPrevented || e === lastOverlayEscapeEvent || hasBlockingOverlay());
    }

    const getMainEls = () => (doc ? {
      chatMain: doc.querySelector('.chat-main'),
      messagesStage: doc.getElementById('messages-stage'),
      composerWrap: doc.getElementById('composer-wrap'),
      composer: doc.querySelector('.composer'),
      roomWorkordersView: doc.getElementById('room-workorders-view'),
      gameRoomView: doc.getElementById('game-room-view'),
    } : {});

    function resolvePaneEl(pane) {
      if (!pane) return null;
      if (typeof pane.getElement === 'function') return pane.getElement();
      if (pane.element) return pane.element;
      if (doc && pane.elementId) return doc.getElementById(pane.elementId);
      return null;
    }

    function syncMainChrome() {
      const { chatMain, messagesStage, composerWrap, composer, roomWorkordersView } = getMainEls();
      const activePane = activePaneId !== 'chat' ? panes.get(activePaneId) : null;
      const isManagedWorkspace = Boolean(activePane && !activePane.isLegacyManaged);
      if (chatMain) {
        if (chatMain.dataset) chatMain.dataset.activeWorkspace = activePaneId;
        chatMain.classList?.toggle('is-workspace-pane', isManagedWorkspace);
        chatMain.classList?.toggle('is-device-workspace', activePaneId === 'device');
      }
      for (const [id, pane] of panes.entries()) {
        const el = resolvePaneEl(pane);
        if (!el) continue;
        const isCurrent = id === activePaneId;
        el.classList?.toggle('hidden', !isCurrent);
        el.classList?.toggle('is-active', isCurrent);
      }
      if (activePaneId !== 'chat') {
        messagesStage?.classList?.add('hidden');
        composerWrap?.classList?.add('hidden');
        composer?.classList?.add('hidden');
      } else if (roomWorkordersView?.classList?.contains('hidden') !== false) {
        messagesStage?.classList?.remove('hidden');
        composerWrap?.classList?.remove('hidden');
        composer?.classList?.remove('hidden');
      }
    }

    function registerPane(id, config = {}) {
      const cleanId = String(id || '').trim();
      if (!cleanId || cleanId === 'chat') return;
      panes.set(cleanId, {
        id: cleanId,
        element: config.element || null,
        elementId: config.elementId || '',
        getElement: typeof config.getElement === 'function' ? config.getElement : null,
        onDeactivate: typeof config.onDeactivate === 'function' ? config.onDeactivate : null,
        isLegacyManaged: Boolean(config.isLegacyManaged),
      });
    }

    function activatePane(id, { skipRender = false } = {}) {
      const nextId = String(id || 'chat').trim() || 'chat';
      const prevId = activePaneId;
      if (prevId !== nextId && prevId !== 'chat' && !deactivating) {
        const prevPane = panes.get(prevId);
        if (prevPane && typeof prevPane.onDeactivate === 'function') {
          deactivating = true;
          try {
            prevPane.onDeactivate({ nextPaneId: nextId, fromShell: true });
          } finally {
            deactivating = false;
          }
        }
      }
      activePaneId = nextId;
      syncMainChrome();
      if (prevId !== nextId && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('hub:workspace-pane-change', { detail: { prevPaneId: prevId, nextPaneId: nextId } }));
      }
      if (!skipRender && typeof renderCallback === 'function') {
        renderCallback({ prevPaneId: prevId, nextPaneId: nextId });
      }
      return activePaneId;
    }

    function closeToChat(id = '', opts = {}) {
      const target = String(id || '').trim();
      if (target && activePaneId !== target) return activePaneId;
      return activatePane('chat', opts);
    }

    function setRenderCallback(fn) {
      renderCallback = typeof fn === 'function' ? fn : null;
    }

    function getActivePane() {
      return activePaneId;
    }

    function isPaneActive(id) {
      return activePaneId === String(id || '').trim();
    }

    function listRegisteredPanes() {
      return Array.from(panes.keys());
    }

    return {
      registerPane,
      activatePane,
      closeToChat,
      syncMainChrome,
      setRenderCallback,
      hasBlockingOverlay,
      shouldIgnoreEscape,
      getActivePane,
      isPaneActive,
      listRegisteredPanes,
    };
  }

  const shell = createWorkspaceShell();
  const api = {
    SIDEBAR_COLLAPSIBLE_SECTIONS,
    EXPANDED_SECTION_STORAGE_KEY,
    normalizeSectionKey,
    loadExpandedSectionKey,
    saveExpandedSectionKey,
    expandOnlySection,
    reconcileSingleExpand,
    initialSectionCollapsed,
    createSidebarAccordion,
    createWorkspaceShell,
    registerPane: (...a) => shell.registerPane(...a),
    activatePane: (...a) => shell.activatePane(...a),
    closeToChat: (...a) => shell.closeToChat(...a),
    syncMainChrome: (...a) => shell.syncMainChrome(...a),
    setRenderCallback: (...a) => shell.setRenderCallback(...a),
    hasBlockingOverlay: () => shell.hasBlockingOverlay(),
    shouldIgnoreEscape: (e) => shell.shouldIgnoreEscape(e),
    getActivePane: () => shell.getActivePane(),
    isPaneActive: (id) => shell.isPaneActive(id),
    listRegisteredPanes: () => shell.listRegisteredPanes(),
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.HubWorkspaceShell = api;
})(typeof window !== 'undefined' ? window : globalThis);
