(() => {
  'use strict';

  const SECTION_ORDER_STORAGE_KEY = 'hub_sidebar_section_order_v1';
  const SIDEBAR_SECTION_ORDER = Object.freeze(['super-master', 'projects', 'favorites', 'rooms', 'game-room', 'machines', 'devices']);

  function computeReorderedList(currentVisibleIds, savedOrder, draggedId, targetId, position) {
    if (!draggedId || !targetId || draggedId === targetId) return savedOrder.slice();
    const visibleSet = new Set(currentVisibleIds);
    const ordered = currentVisibleIds.filter((id) => id !== draggedId);
    const targetIdx = ordered.indexOf(targetId);
    if (targetIdx < 0) return savedOrder.slice();
    const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx;
    ordered.splice(insertIdx, 0, draggedId);
    // Preserve saved order of any currently-unseen items (e.g. offline/unlinked) at the tail
    const tail = savedOrder.filter((id) => !visibleSet.has(id) && id !== draggedId);
    return [...ordered, ...tail];
  }

  function normalizeSidebarSectionOrder(savedOrder = []) {
    return [...new Set([...savedOrder, ...SIDEBAR_SECTION_ORDER])].filter((key) => SIDEBAR_SECTION_ORDER.includes(key));
  }

  function sortMachineGroups(machineGroups, savedOrder = []) {
    const rank = new Map();
    for (let i = 0; i < savedOrder.length; i += 1) {
      rank.set(savedOrder[i], i);
    }
    return machineGroups.slice().sort((a, b) => {
      const aOnline = a.hosts.some((h) => h.online) ? 1 : 0;
      const bOnline = b.hosts.some((h) => h.online) ? 1 : 0;
      if (aOnline !== bOnline) return bOnline - aOnline;
      const ra = rank.has(a.key) ? rank.get(a.key) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.key) ? rank.get(b.key) : Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }

  function createSidebarReorder(deps) {
    const {
      state,
      els,
      embedMode,
      nav,
      renderSessions,
      createSessionStatusIndicator,
      createActionSvg,
      renderSidebarDisclosure,
      getHubFavorites,
      loadStringOrder,
      getChiefLabel,
      onToggleSection,
    } = deps;
    let sectionOrder;

    function clearSidebarDragIndicators() {
      if (!els.sessionList) return;
      for (const el of els.sessionList.querySelectorAll('.is-dragging, .drag-over-before, .drag-over-after')) {
        el.classList.remove('is-dragging', 'drag-over-before', 'drag-over-after');
      }
    }

    function resolveSidebarDropTarget(drag, clientY) {
      if (!drag || !els.sessionList) return null;
      const allSiblings = Array.from(els.sessionList.querySelectorAll(`[data-drag-kind="${drag.kind}"]`))
        .filter((el) => el.dataset.dragScope === drag.scope);
      const draggedIdx = allSiblings.findIndex((el) => el.dataset.dragKey === drag.key);
      const candidates = allSiblings.filter((el) => el.dataset.dragKey !== drag.key);
      if (candidates.length === 0) return null;

      let hit = null;
      let bestDist = Infinity;
      for (const sib of candidates) {
        const r = sib.getBoundingClientRect();
        if (clientY >= r.top && clientY <= r.bottom) {
          hit = sib;
          bestDist = 0;
          break;
        }
        const dist = clientY < r.top ? (r.top - clientY) : (clientY - r.bottom);
        if (dist < bestDist) {
          bestDist = dist;
          hit = sib;
        }
      }
      if (!hit || bestDist > 48) return null;

      const r = hit.getBoundingClientRect();
      const targetIdx = allSiblings.indexOf(hit);
      let pos = clientY < r.top + r.height / 2 ? 'before' : 'after';
      // Eliminate no-op dead zones when dragging onto an immediately adjacent item
      if (draggedIdx >= 0 && targetIdx === draggedIdx - 1) {
        pos = 'before';
      } else if (draggedIdx >= 0 && targetIdx === draggedIdx + 1) {
        pos = 'after';
      }
      return { el: hit, targetKey: hit.dataset.dragKey || '', position: pos };
    }

    function applySidebarDropIndicator(resolved) {
      if (!els.sessionList) return;
      for (const el of els.sessionList.querySelectorAll('.drag-over-before, .drag-over-after')) {
        if (!resolved || el !== resolved.el) {
          el.classList.remove('drag-over-before', 'drag-over-after');
        }
      }
      if (resolved && resolved.el) {
        resolved.el.classList.toggle('drag-over-before', resolved.position === 'before');
        resolved.el.classList.toggle('drag-over-after', resolved.position === 'after');
      }
    }

    function finalizeSidebarDrag(commitReorder) {
      const drag = state.activeSidebarDrag;
      state.activeSidebarDrag = null;
      clearSidebarDragIndicators();
      const shouldRenderDeferred = state.pendingSessionRender;
      state.pendingSessionRender = false;
      if (commitReorder && drag && drag.targetKey && drag.targetKey !== drag.key && typeof drag.onCommit === 'function') {
        drag.onCommit(drag.key, drag.targetKey, drag.position || 'before');
        return;
      }
      if (shouldRenderDeferred) {
        renderSessions();
      }
    }

    if (els.sessionList) {
      els.sessionList.addEventListener('dragover', (e) => {
        const drag = state.activeSidebarDrag;
        if (!drag) return;
        const resolved = resolveSidebarDropTarget(drag, e.clientY);
        if (!resolved) {
          applySidebarDropIndicator(null);
          drag.targetKey = '';
          return;
        }
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        applySidebarDropIndicator(resolved);
        drag.targetKey = resolved.targetKey;
        drag.position = resolved.position;
      });

      els.sessionList.addEventListener('drop', (e) => {
        const drag = state.activeSidebarDrag;
        if (!drag) return;
        const resolved = resolveSidebarDropTarget(drag, e.clientY);
        if (resolved) {
          drag.targetKey = resolved.targetKey;
          drag.position = resolved.position;
        }
        e.preventDefault();
        e.stopPropagation();
        finalizeSidebarDrag(Boolean(drag.targetKey));
      });
    }

    let activeSidebarMenu = null;

    function captureSidebarSectionFocus() {
      const focused = document.activeElement;
      const key = activeSidebarMenu?.triggerEl.dataset.sectionOrderFocus;
      if (key && activeSidebarMenu.menuEl.contains(focused)) {
        return { key, command: Array.from(activeSidebarMenu.menuEl.querySelectorAll('button')).indexOf(focused) };
      }
      return { key: focused?.dataset.sectionOrderFocus, command: -1 };
    }

    function closeSidebarActionMenu() {
      if (!activeSidebarMenu) return;
      const { menuEl, triggerEl, onDocClick, onKeyDown } = activeSidebarMenu;
      activeSidebarMenu = null;
      if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
      if (triggerEl) triggerEl.setAttribute('aria-expanded', 'false');
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
    }

    function openSidebarActionMenu(hostContainerEl, triggerEl, items, { focusFirst = false } = {}) {
      const wasSame = activeSidebarMenu && activeSidebarMenu.triggerEl === triggerEl;
      closeSidebarActionMenu();
      if (wasSame || !hostContainerEl || !Array.isArray(items) || items.length === 0) return;

      const menuEl = document.createElement('div');
      menuEl.className = 'sidebar-action-menu';
      menuEl.setAttribute('role', 'menu');
      menuEl.addEventListener('click', (e) => e.stopPropagation());

      for (const item of items) {
        if (item.divider) {
          const sep = document.createElement('div');
          sep.className = 'sidebar-action-divider';
          sep.setAttribute('role', 'separator');
          menuEl.appendChild(sep);
          continue;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sidebar-action-item${item.accent ? ' accent' : ''}`;
        btn.setAttribute('role', 'menuitem');
        if (item.disabled) btn.disabled = true;
        const label = document.createElement('span');
        label.className = 'sidebar-action-label';
        label.textContent = item.label;
        btn.appendChild(label);
        if (item.meta) {
          const meta = document.createElement('span');
          meta.className = 'sidebar-action-meta';
          meta.textContent = item.meta;
          btn.appendChild(meta);
        }
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          closeSidebarActionMenu();
          if (typeof item.onSelect === 'function') item.onSelect();
        });
        menuEl.appendChild(btn);
      }

      hostContainerEl.appendChild(menuEl);
      const listRect = els.sessionList ? els.sessionList.getBoundingClientRect() : null;
      const triggerRect = triggerEl.getBoundingClientRect();
      const menuHeight = menuEl.offsetHeight || 120;
      if (listRect && triggerRect.bottom + menuHeight + 12 > listRect.bottom && triggerRect.top - menuHeight - 12 > listRect.top) {
        menuEl.classList.add('open-up');
      }
      triggerEl.setAttribute('aria-expanded', 'true');

      const onDocClick = (e) => {
        if (menuEl.contains(e.target) || triggerEl.contains(e.target)) return;
        closeSidebarActionMenu();
      };
      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          closeSidebarActionMenu();
          triggerEl.focus();
        }
      };
      document.addEventListener('click', onDocClick, true);
      document.addEventListener('keydown', onKeyDown, true);
      activeSidebarMenu = { menuEl, triggerEl, onDocClick, onKeyDown };
      if (focusFirst) menuEl.querySelector('button:not(:disabled)')?.focus();
    }

    function createSidebarMoreButton({ label, hasUpdate = false, onOpen }) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sidebar-more-btn${hasUpdate ? ' has-update' : ''}`;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', 'false');
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'currentColor');
      svg.setAttribute('aria-hidden', 'true');
      for (const cx of [3.5, 8, 12.5]) {
        const c = document.createElementNS(svgNs, 'circle');
        c.setAttribute('cx', String(cx));
        c.setAttribute('cy', '8');
        c.setAttribute('r', '1.35');
        svg.appendChild(c);
      }
      btn.appendChild(svg);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof onOpen === 'function') onOpen(btn);
      });
      return btn;
    }

    function createSidebarSessionMeta(status, relativeTime) {
      const meta = document.createElement('span');
      meta.className = 'tree-session-meta';
      if (status.state !== 'idle') meta.appendChild(createSessionStatusIndicator(status, { compact: true }));
      const time = document.createElement('span');
      time.className = 'tree-session-time';
      time.textContent = relativeTime;
      meta.appendChild(time);
      return meta;
    }

    function createSidebarSessionActions(...buttons) {
      const actions = document.createElement('div');
      actions.className = 'tree-session-actions';
      actions.append(...buttons);
      return actions;
    }

    function createDragHandleIcon(titleText) {
      const handle = document.createElement('span');
      handle.className = 'sidebar-drag-handle';
      handle.title = titleText || nav('drag');
      handle.setAttribute('aria-hidden', 'true');
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('width', '12');
      svg.setAttribute('height', '12');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'currentColor');
      for (const [cx, cy] of [[5, 3.5], [11, 3.5], [5, 8], [11, 8], [5, 12.5], [11, 12.5]]) {
        const dot = document.createElementNS(svgNs, 'circle');
        dot.setAttribute('cx', String(cx));
        dot.setAttribute('cy', String(cy));
        dot.setAttribute('r', '1.35');
        svg.appendChild(dot);
      }
      handle.appendChild(svg);
      return handle;
    }

    function bindSidebarReorder({ itemEl, dragEl, handleEl, kind, key, scope, onCommit }) {
      itemEl.dataset.dragKind = kind;
      itemEl.dataset.dragKey = key;
      itemEl.dataset.dragScope = scope;
      dragEl.draggable = true;
      dragEl.classList.add('is-reorderable');

      let suppressClickUntil = 0;

      dragEl.addEventListener('click', (e) => {
        if (Date.now() < suppressClickUntil) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);

      dragEl.addEventListener('dragstart', (e) => {
        state.activeSidebarDrag = { kind, key, scope, onCommit, targetKey: '', position: 'before' };
        itemEl.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', key); } catch {}
        }
      });

      dragEl.addEventListener('dragend', () => {
        finalizeSidebarDrag(false);
      });

      if (handleEl) {
        handleEl.addEventListener('click', (e) => {
          e.stopPropagation();
        });
      }

      // Touch / pen drag support: immediate in reorder-mode or on grip handle,
      // otherwise 350ms long-press on the row (cancels on >8px move to preserve scrolling).
      dragEl.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' || e.button > 0) return;
        const fromHandle = Boolean(handleEl && (e.target === handleEl || handleEl.contains(e.target)));
        const immediate = fromHandle || state.sidebarReorderMode;
        if (!immediate && e.target instanceof Element && e.target.closest('.sidebar-more-btn, .tree-action-btn, .agent-update-pill, .favorite-icon')) {
          return;
        }

        const pointerId = e.pointerId;
        const startX = e.clientX;
        const startY = e.clientY;
        let dragStarted = false;
        let longPressTimer = null;

        const blockTouchScroll = (ev) => {
          if (dragStarted) ev.preventDefault();
        };

        const beginTouchDrag = () => {
          if (dragStarted) return;
          dragStarted = true;
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          try { dragEl.setPointerCapture(pointerId); } catch {}
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate(15); } catch {}
          }
          state.activeSidebarDrag = { kind, key, scope, onCommit, targetKey: '', position: 'before' };
          itemEl.classList.add('is-dragging');
          window.addEventListener('touchmove', blockTouchScroll, { passive: false });
        };

        const cleanup = (commitReorder) => {
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          window.removeEventListener('touchmove', blockTouchScroll);
          if (dragStarted) {
            suppressClickUntil = Date.now() + 400;
            finalizeSidebarDrag(commitReorder);
          }
        };

        const onMove = (ev) => {
          if (ev.pointerId !== pointerId) return;
          if (!dragStarted) {
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            if (Math.hypot(dx, dy) > 8) {
              cleanup(false);
            }
            return;
          }
          ev.preventDefault();
          const drag = state.activeSidebarDrag;
          if (!drag) return;
          const resolved = resolveSidebarDropTarget(drag, ev.clientY);
          applySidebarDropIndicator(resolved);
          drag.targetKey = resolved ? resolved.targetKey : '';
          drag.position = resolved ? resolved.position : 'before';
        };

        const onUp = (ev) => {
          if (ev.pointerId !== pointerId) return;
          cleanup(true);
        };
        const onCancel = (ev) => {
          if (ev.pointerId !== pointerId) return;
          cleanup(false);
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);

        if (immediate) {
          e.preventDefault();
          e.stopPropagation();
          beginTouchDrag();
        } else {
          longPressTimer = setTimeout(beginTouchDrag, 350);
        }
      });
    }

    function createMachineSessionItem(row, status, hostId, dshSessionId, sessionId, title, ...actions) {
      if (!actions.length && (embedMode || !state.member)) return row;
      const wrap = document.createElement('div');
      wrap.className = `tree-session-item state-${status.state}`;
      wrap.appendChild(row);
      if (actions.length) wrap.appendChild(createSidebarSessionActions(...actions));
      getHubFavorites()?.decorateMachineSessionItem(wrap, row, hostId, dshSessionId, sessionId, title);
      return wrap;
    }

    function createSidebarSection({ key, className, icon, collapsed, count, setCollapsed, hasActive = false }) {
      const section = document.createElement('section');
      const isCollapsedActive = Boolean(collapsed && hasActive);
      section.className = `sidebar-section ${className}${collapsed ? ' collapsed' : ''}${isCollapsedActive ? ' has-collapsed-active' : ''}`;
      // Keep the room aliases used by embed mode and existing room controls.
      const part = (name) => `sidebar-section-${name}${key === 'rooms' ? ` room-section-${name}` : ''}`;
      const header = document.createElement('div');
      header.className = part('header');
      const disclosure = document.createElement('button');
      disclosure.type = 'button';
      disclosure.className = part('title-wrap');
      disclosure.dataset.sidebarDisclosure = key;
      disclosure.setAttribute('aria-expanded', String(!collapsed));
      disclosure.title = nav(collapsed ? 'expand' : 'collapse', nav(key));
      disclosure.setAttribute('aria-label', disclosure.title);
      const label = document.createElement('span');
      label.className = part('title');
      label.textContent = nav(key);
      const chevron = createActionSvg('chevron-right');
      chevron.classList.add(...part('chev').split(' '));
      icon.classList.add('sidebar-section-icon');
      disclosure.append(icon, label);
      if (isCollapsedActive) {
        const dot = document.createElement('span');
        dot.className = 'sidebar-active-dot';
        dot.setAttribute('aria-hidden', 'true');
        disclosure.appendChild(dot);
      }
      if (collapsed && count != null) {
        const badge = document.createElement('span');
        badge.className = part('count');
        badge.textContent = String(count);
        disclosure.appendChild(badge);
      }
      disclosure.appendChild(chevron);
      disclosure.addEventListener('click', () => {
        const nextCollapsed = !collapsed;
        if (typeof onToggleSection === 'function') {
          onToggleSection(key, nextCollapsed, setCollapsed);
        } else {
          setCollapsed(nextCollapsed);
        }
        renderSidebarDisclosure(disclosure);
      });
      header.appendChild(disclosure);
      section.appendChild(header);
      return { section, header, disclosure };
    }

    function createSidebarAddButton(label, open) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'room-create-btn';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.appendChild(createActionSvg('plus'));
      button.addEventListener('click', open);
      return button;
    }

    function bindSidebarSectionReorder(sections, keys, focus) {
      let focusTrigger;
      function commit(key, target, position) {
        sectionOrder = computeReorderedList(normalizeSidebarSectionOrder(sectionOrder), [], key, target, position);
        try {
          localStorage.setItem(SECTION_ORDER_STORAGE_KEY, JSON.stringify(sectionOrder));
        } catch (error) {
          console.warn('[sidebar] Could not save section order', error);
        }
        renderSessions();
      }
      for (const [index, key] of keys.entries()) {
        const header = sections[key].querySelector('.sidebar-section-header, .sm-pinned-top');
        const label = key === 'super-master' ? getChiefLabel() : nav(key === 'game-room' ? 'games' : key);
        const grip = createDragHandleIcon(nav('drag'));
        const more = createSidebarMoreButton({
          label: nav('moreActions', label),
          onOpen: (button) => {
            const move = (offset, position) => {
              button.focus({ preventScroll: true });
              commit(key, keys[index + offset], position);
            };
            openSidebarActionMenu(header, button, [
              { label: nav('up'), disabled: index === 0, onSelect: () => move(-1, 'before') },
              { label: nav('down'), disabled: index === keys.length - 1, onSelect: () => move(1, 'after') },
            ], { focusFirst: true });
          },
        });
        more.dataset.sectionOrderFocus = key;
        header.append(grip, more);
        bindSidebarReorder({ itemEl: header, dragEl: grip, handleEl: grip, kind: 'section', key, scope: 'top-level', onCommit: commit });
        if (key === focus.key) focusTrigger = more;
      }
      if (focusTrigger) {
        if (focus.command < 0) focusTrigger.focus();
        else {
          focusTrigger.click();
          const command = activeSidebarMenu?.menuEl.querySelectorAll('button')[focus.command];
          if (command && !command.disabled) command.focus();
        }
      }
    }

    function mountSidebarSections(sections, focus) {
      const customizable = !embedMode && Boolean(state.member);
      if (customizable) sectionOrder ??= loadStringOrder(SECTION_ORDER_STORAGE_KEY);
      const keys = normalizeSidebarSectionOrder(customizable ? sectionOrder : undefined).filter((key) => sections[key]);
      for (const key of keys) {
        if (customizable) sections[key].dataset.sidebarSection = key;
        els.sessionList.append(sections[key]);
      }
      const canReorderSections = customizable && keys.length > 1;
      if (canReorderSections && state.sidebarReorderMode) bindSidebarSectionReorder(sections, keys, focus);
      return canReorderSections;
    }

    return {
      SIDEBAR_SECTION_ORDER,
      computeReorderedList,
      sortMachineGroups,
      mountSidebarSections,
      captureSidebarSectionFocus,
      clearSidebarDragIndicators,
      resolveSidebarDropTarget,
      applySidebarDropIndicator,
      finalizeSidebarDrag,
      closeSidebarActionMenu,
      openSidebarActionMenu,
      createSidebarMoreButton,
      createSidebarSessionMeta,
      createSidebarSessionActions,
      createDragHandleIcon,
      bindSidebarReorder,
      createMachineSessionItem,
      createSidebarSection,
      createSidebarAddButton,
    };
  }

  window.HubSidebarReorder = {
    create: createSidebarReorder,
  };
})();
