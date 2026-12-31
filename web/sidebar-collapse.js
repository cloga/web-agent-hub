/* Desktop sidebar collapse/hover-peek + two-stage section fold controller */
(function initHubSidebarCollapse(globalScope) {
  'use strict';

  const SIDEBAR_COLLAPSED_STORAGE_KEY = 'web_agent_hub_sidebar_collapsed';

  function createSidebarCollapseController(deps) {
    const {
      els,
      state,
      embedMode,
      nav,
      currentFavorites,
      hubFavorites,
      getHubProjects,
      getDeviceControlUi,
      expandSidebarSection,
      hasFoldableSidebarSections,
      saveCollapsedMachines,
      saveWorkspaceExpandPref,
      renderSessions,
    } = deps;

    let desktopSidebarCollapsed = false;
    let sidebarPeekHideTimer = null;

    function isDesktopSidebarMode() {
      return !embedMode && globalScope.innerWidth > 768;
    }

    function clearSidebarPeekTimer() {
      if (sidebarPeekHideTimer) {
        clearTimeout(sidebarPeekHideTimer);
        sidebarPeekHideTimer = null;
      }
    }

    function updateDesktopSidebarButtons() {
      if (els.sidebarCollapseBtn) {
        const label = desktopSidebarCollapsed ? nav('pinSidebar') : nav('collapseSidebar');
        els.sidebarCollapseBtn.title = label;
        els.sidebarCollapseBtn.setAttribute('aria-label', label);
        els.sidebarCollapseBtn.setAttribute('aria-pressed', desktopSidebarCollapsed ? 'true' : 'false');
      }
      if (els.sidebarExpandBtn) {
        const label = nav('expandSidebar');
        els.sidebarExpandBtn.title = label;
        els.sidebarExpandBtn.setAttribute('aria-label', label);
        els.sidebarExpandBtn.setAttribute('aria-expanded', els.appView?.classList.contains('sidebar-peeking') ? 'true' : 'false');
      }
    }

    function setSidebarPeeking(peeking) {
      clearSidebarPeekTimer();
      const active = Boolean(peeking && desktopSidebarCollapsed && isDesktopSidebarMode());
      if (els.appView) {
        els.appView.classList.toggle('sidebar-peeking', active);
      }
      updateDesktopSidebarButtons();
    }

    function scheduleSidebarPeekHide(delayMs = 180) {
      clearSidebarPeekTimer();
      if (!desktopSidebarCollapsed || !isDesktopSidebarMode()) return;
      sidebarPeekHideTimer = setTimeout(() => {
        sidebarPeekHideTimer = null;
        if (els.sidebar?.querySelector('.sidebar-action-menu')) return;
        setSidebarPeeking(false);
      }, delayMs);
    }

    function setDesktopSidebarCollapsed(collapsed, { persist = true } = {}) {
      desktopSidebarCollapsed = Boolean(collapsed && !embedMode);
      clearSidebarPeekTimer();
      if (els.appView) {
        els.appView.classList.toggle('sidebar-collapsed', desktopSidebarCollapsed);
        if (!desktopSidebarCollapsed) {
          els.appView.classList.remove('sidebar-peeking');
        }
      }
      if (persist) {
        try {
          localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, desktopSidebarCollapsed ? '1' : '0');
        } catch {}
      }
      updateDesktopSidebarButtons();
    }

    function restoreDesktopSidebarCollapsed() {
      if (embedMode) return;
      let saved = false;
      try {
        saved = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
      } catch {}
      setDesktopSidebarCollapsed(saved, { persist: false });
    }

    function getSidebarFoldMode() {
      if (!state.anyWorkspaceExpanded) return 'expand-all';
      const path = state.activeSidebarPath;
      if (!path) return 'collapse-all';
      const hubProjects = getHubProjects();
      const deviceUi = typeof getDeviceControlUi === 'function' ? getDeviceControlUi() : globalScope.DeviceControlUi;
      const hasOtherSectionExpanded = (
        (path.section !== 'favorites' && state.hasFoldableFavorites && !currentFavorites().collapsed)
        || (path.section !== 'projects' && state.hasFoldableProjects && hubProjects && !hubProjects.isCollapsed())
        || (path.section !== 'rooms' && state.hasFoldableRooms && !state.roomsCollapsed)
        || (path.section !== 'game-room' && state.hasFoldableGameRooms && !state.gameRoomsCollapsed)
        || (path.section !== 'devices' && state.hasFoldableDevices && deviceUi && !deviceUi.isCollapsed())
        || (path.section !== 'machines' && (state.foldableMachineKeys.length > 0 || state.foldableAgentIds.length > 0) && !state.machinesSectionCollapsed)
      );
      if (hasOtherSectionExpanded) return 'collapse-others';
      if (path.section === 'machines' && !state.machinesSectionCollapsed) {
        const hasOtherMachine = state.foldableMachineKeys.some((mKey) => mKey !== path.machineKey && !state.collapsedMachines.has(mKey));
        const hasOtherAgent = state.foldableAgentIds.some((hid) => hid !== path.agentId && !state.collapsedAgents.has(hid));
        const hasOtherWs = (state.expandedWorkspaceKeys || []).some((wsKey) => wsKey !== path.wsKey);
        if (hasOtherMachine || hasOtherAgent || hasOtherWs) return 'collapse-others';
      }
      return 'collapse-all';
    }

    function updateSidebarFoldAllButton() {
      if (!els.sidebarFoldAllBtn) return;
      const hasFoldable = hasFoldableSidebarSections();
      els.sidebarFoldAllBtn.classList.toggle('hidden', !hasFoldable);
      const foldMode = getSidebarFoldMode();
      const expandAction = foldMode === 'expand-all';
      const labelKey = foldMode === 'expand-all'
        ? 'expandAll'
        : (foldMode === 'collapse-others' ? 'collapseOthers' : 'collapseAll');
      const label = nav(labelKey);
      els.sidebarFoldAllBtn.dataset.foldMode = foldMode;
      els.sidebarFoldAllBtn.title = label;
      els.sidebarFoldAllBtn.setAttribute('aria-label', label);
      if (els.sidebarFoldCollapseIcon) {
        els.sidebarFoldCollapseIcon.classList.toggle('hidden', expandAction);
      }
      if (els.sidebarFoldExpandIcon) {
        els.sidebarFoldExpandIcon.classList.toggle('hidden', !expandAction);
      }
    }

    function toggleAllWorkspaces() {
      if (!hasFoldableSidebarSections()) return;
      const foldMode = getSidebarFoldMode();
      const path = state.activeSidebarPath;
      const hubProjects = getHubProjects();
      const deviceUi = typeof getDeviceControlUi === 'function' ? getDeviceControlUi() : globalScope.DeviceControlUi;
      const setSingleExpanded = (sectionKey) => {
        if (typeof expandSidebarSection === 'function') {
          expandSidebarSection(sectionKey);
          return;
        }
        const target = sectionKey === 'game-room' ? 'games' : (sectionKey || '');
        if (state.hasFoldableFavorites) hubFavorites.setCollapsed(target !== 'favorites');
        if (state.hasFoldableProjects && hubProjects) hubProjects.setCollapsed(target !== 'projects');
        state.roomsCollapsed = target !== 'rooms';
        state.gameRoomsCollapsed = target !== 'games';
        state.machinesSectionCollapsed = target !== 'machines';
        if (deviceUi?.setCollapsed) deviceUi.setCollapsed(target !== 'devices');
      };
      if (foldMode === 'expand-all') {
        // Single-expand accordion contract: expanding from all-collapsed opens only the active (or default Compute) section.
        const targetSection = path?.section
          || ((state.foldableMachineKeys.length > 0 || state.foldableAgentIds.length > 0) ? 'machines'
            : (state.hasFoldableRooms ? 'rooms'
              : (state.hasFoldableProjects ? 'projects'
                : (state.hasFoldableFavorites ? 'favorites'
                  : (state.hasFoldableGameRooms ? 'games' : 'devices')))));
        setSingleExpanded(targetSection);
        if (targetSection === 'machines') {
          state.collapsedMachines.clear();
          saveCollapsedMachines();
          state.collapsedAgents.clear();
          for (const wsKey of Object.keys(state.workspaceExpandPref)) {
            state.workspaceExpandPref[wsKey] = true;
          }
          for (const host of (state.hosts || [])) {
            if (!host || !host.hostId) continue;
            for (const ws of (Array.isArray(host.workspaceTree) ? host.workspaceTree : [])) {
              if (ws && ws.workspaceId) {
                state.workspaceExpandPref[`${host.hostId}:${ws.workspaceId}`] = true;
              }
            }
          }
          for (const wsKey of state.foldableWorkspaceKeys) {
            state.workspaceExpandPref[wsKey] = true;
          }
        }
      } else if (foldMode === 'collapse-others' && path) {
        setSingleExpanded(path.section);
        if (path.section !== 'game-room' && state.gameRoom && state.gameRoom.expandedGameTypes) {
          state.gameRoom.expandedGameTypes.clear();
        }
        if (path.section === 'machines') {
          for (const mKey of state.foldableMachineKeys) {
            if (mKey === path.machineKey) state.collapsedMachines.delete(mKey);
            else state.collapsedMachines.add(mKey);
          }
          saveCollapsedMachines();
          for (const hid of state.foldableAgentIds) {
            if (hid === path.agentId) state.collapsedAgents.delete(hid);
            else state.collapsedAgents.add(hid);
          }
          for (const wsKey of state.foldableWorkspaceKeys) {
            state.workspaceExpandPref[wsKey] = wsKey === path.wsKey;
          }
          if (path.wsKey) state.workspaceExpandPref[path.wsKey] = true;
        } else {
          for (const mKey of state.foldableMachineKeys) state.collapsedMachines.add(mKey);
          saveCollapsedMachines();
          for (const hid of state.foldableAgentIds) state.collapsedAgents.add(hid);
          for (const wsKey of state.foldableWorkspaceKeys) state.workspaceExpandPref[wsKey] = false;
        }
        state.expandedSessionLists.clear();
      } else {
        setSingleExpanded('');
        if (state.gameRoom && state.gameRoom.expandedGameTypes) {
          state.gameRoom.expandedGameTypes.clear();
        }
        for (const mKey of state.foldableMachineKeys) {
          state.collapsedMachines.add(mKey);
        }
        saveCollapsedMachines();
        for (const hid of state.foldableAgentIds) {
          state.collapsedAgents.add(hid);
        }
        state.expandedSessionLists.clear();
        for (const wsKey of state.foldableWorkspaceKeys) {
          state.workspaceExpandPref[wsKey] = false;
        }
      }
      saveWorkspaceExpandPref();
      renderSessions();
    }

    function bindEvents() {
      if (els.sidebarCollapseBtn) {
        els.sidebarCollapseBtn.addEventListener('click', () => {
          setDesktopSidebarCollapsed(!desktopSidebarCollapsed);
        });
      }
      if (els.sidebarExpandBtn) {
        els.sidebarExpandBtn.addEventListener('click', () => {
          setDesktopSidebarCollapsed(false);
        });
        els.sidebarExpandBtn.addEventListener('mouseenter', () => {
          if (desktopSidebarCollapsed && isDesktopSidebarMode()) setSidebarPeeking(true);
        });
        els.sidebarExpandBtn.addEventListener('mouseleave', () => {
          scheduleSidebarPeekHide();
        });
      }
      if (els.sidebarHoverRail) {
        els.sidebarHoverRail.addEventListener('mouseenter', () => {
          if (desktopSidebarCollapsed && isDesktopSidebarMode()) setSidebarPeeking(true);
        });
        els.sidebarHoverRail.addEventListener('mouseleave', () => {
          scheduleSidebarPeekHide();
        });
      }
      if (els.sidebar) {
        els.sidebar.addEventListener('mouseenter', () => {
          if (desktopSidebarCollapsed && isDesktopSidebarMode()) clearSidebarPeekTimer();
        });
        els.sidebar.addEventListener('mouseleave', () => {
          if (desktopSidebarCollapsed && isDesktopSidebarMode()) scheduleSidebarPeekHide();
        });
      }
      globalScope.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && els.appView?.classList.contains('sidebar-peeking')) {
          setSidebarPeeking(false);
        }
      });
      document.addEventListener('pointerdown', (e) => {
        if (!els.appView?.classList.contains('sidebar-peeking')) return;
        if (els.sidebar?.contains(e.target) || els.sidebarExpandBtn?.contains(e.target)) return;
        setSidebarPeeking(false);
      });
      globalScope.addEventListener('resize', () => {
        if (!isDesktopSidebarMode() && els.appView?.classList.contains('sidebar-peeking')) {
          setSidebarPeeking(false);
        }
      });
      restoreDesktopSidebarCollapsed();
      if (els.sidebarFoldAllBtn) {
        els.sidebarFoldAllBtn.addEventListener('click', () => toggleAllWorkspaces());
      }
    }

    return {
      isCollapsed: () => desktopSidebarCollapsed,
      isDesktopSidebarMode,
      updateDesktopSidebarButtons,
      setSidebarPeeking,
      setDesktopSidebarCollapsed,
      restoreDesktopSidebarCollapsed,
      getSidebarFoldMode,
      updateSidebarFoldAllButton,
      toggleAllWorkspaces,
      bindEvents,
    };
  }

  const MAX_RECENT_WORKSPACE_SESSIONS = 10;

  function retainRecentWorkspaceSessions(items, { limit = MAX_RECENT_WORKSPACE_SESSIONS, isExempt = null } = {}) {
    if (!Array.isArray(items) || items.length <= limit) return Array.isArray(items) ? items : [];
    const retained = [];
    let kept = 0;
    for (const item of items) {
      if (isExempt && isExempt(item)) {
        retained.push(item);
        continue;
      }
      if (kept < limit) {
        kept += 1;
        retained.push(item);
      }
    }
    return retained;
  }

  globalScope.HubSidebarCollapse = {
    MAX_RECENT_WORKSPACE_SESSIONS,
    retainRecentWorkspaceSessions,
    createController: createSidebarCollapseController,
  };
})(typeof window !== 'undefined' ? window : globalThis);
