(() => {
  'use strict';

  function createMessageActionsUI(deps) {
    const {
      state,
      els,
      setRenderedUserTurns,
      hideTurnRailPreview,
      showTurnRailPreview,
      setActiveTurnRailIndex,
      syncActiveTurnRailTick,
      getThemedMemberDisplay,
      resolveRoomParticipantModel,
      formatModelLabel,
      renderMessages,
    } = deps;

    function renderTurnRail(entries) {
      setRenderedUserTurns(entries);
      if (!els.turnRail) return;
      els.turnRail.textContent = '';
      hideTurnRailPreview();
      if (!Array.isArray(entries) || entries.length < 2) {
        els.turnRail.classList.add('hidden');
        return;
      }
      entries.forEach((item, idx) => {
        const isAgent = item.kind === 'agent';
        const badgeText = item.badge || `#${idx + 1}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = isAgent ? 'turn-rail-item is-agent' : 'turn-rail-item';
        const label = item.preview ? `${badgeText} · ${item.preview}` : badgeText;
        btn.setAttribute(
          'aria-label',
          isAgent
            ? `跳转到 ${badgeText}：${item.preview || ''}`
            : `跳转到第 ${item.turnNum || (idx + 1)} 轮：${item.preview || ''}`,
        );
        btn.title = label;
        const tick = document.createElement('span');
        tick.className = isAgent ? 'turn-rail-tick is-agent' : 'turn-rail-tick';
        tick.setAttribute('aria-hidden', 'true');
        btn.appendChild(tick);

        btn.addEventListener('mouseenter', () => showTurnRailPreview(badgeText, item.preview || ''));
        btn.addEventListener('focus', () => showTurnRailPreview(badgeText, item.preview || ''));
        btn.addEventListener('mouseleave', hideTurnRailPreview);
        btn.addEventListener('blur', hideTurnRailPreview);
        btn.addEventListener('click', () => {
          if (!item.el) return;
          state.autoScrollPinned = idx === entries.length - 1;
          setActiveTurnRailIndex(idx);
          try {
            item.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } catch {
            item.el.scrollIntoView();
          }
          item.el.classList.remove('turn-jump-flash');
          void item.el.offsetWidth;
          item.el.classList.add('turn-jump-flash');
          if (window.innerWidth <= 768) {
            showTurnRailPreview(badgeText, item.preview || '', 1400);
          }
        });

        els.turnRail.appendChild(btn);
      });
      els.turnRail.classList.remove('hidden');
      syncActiveTurnRailTick();
    }

    async function copyRawText(text, { exact = false } = {}) {
      const payload = String(text || '');
      if (!payload) return false;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(payload);
          return true;
        }
      } catch {}
      if (exact) return false;
      try {
        const ta = document.createElement('textarea');
        ta.value = payload;
        ta.setAttribute('readonly', '');
        ta.className = 'sr-copy-fallback';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return Boolean(ok);
      } catch {
        return false;
      }
    }

    const SVG_NS = 'http://www.w3.org/2000/svg';

    function createActionSvg(name, size = 14) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.75');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      svg.classList.add('msg-action-icon');

      const add = (tag, attrs) => {
        const el = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) {
          el.setAttribute(k, String(v));
        }
        svg.appendChild(el);
      };

      if (name === 'copy') {
        add('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 });
        add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
      } else if (name === 'check') {
        add('polyline', { points: '20 6 9 17 4 12' });
      } else if (name === 'reply') {
        add('polyline', { points: '9 14 4 9 9 4' });
        add('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' });
      } else if (name === 'sliders') {
        add('path', { d: 'M3 5h18M3 12h18M3 19h18M8 3v4m8 3v4m-6 3v4' });
      } else if (name === 'steer') {
        add('path', { d: 'M3 20v-5a6 6 0 0 1 6-6h12m-5-5 5 5-5 5' });
      } else if (name === 'more') {
        add('circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
        add('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
        add('circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
      } else if (name === 'link') {
        add('path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' });
        add('path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' });
      } else if (name === 'layers') {
        add('polygon', { points: '12 2 2 7 12 12 22 7 12 2' });
        add('polyline', { points: '2 17 12 22 22 17' });
        add('polyline', { points: '2 12 12 17 22 12' });
      } else if (name === 'send') {
        add('line', { x1: 22, y1: 2, x2: 11, y2: 13 });
        add('polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
      } else if (name === 'chevron-right') {
        add('polyline', { points: '9 18 15 12 9 6' });
      } else if (name === 'chevron-up' || name === 'chevron-down') {
        svg.setAttribute('stroke-width', '2');
        add('polyline', { points: name === 'chevron-up' ? '18 15 12 9 6 15' : '6 9 12 15 18 9' });
      } else if (name === 'plus') {
        add('path', { d: 'M12 5v14M5 12h14' });
      } else if (name === 'folder') {
        add('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' });
      } else if (name === 'close') {
        add('line', { x1: 18, y1: 6, x2: 6, y2: 18 });
        add('line', { x1: 6, y1: 6, x2: 18, y2: 18 });
      } else if (name === 'gamepad') {
        add('line', { x1: 6, y1: 11, x2: 10, y2: 11 });
        add('line', { x1: 8, y1: 9, x2: 8, y2: 13 });
        add('line', { x1: 15, y1: 12, x2: 15.01, y2: 12 });
        add('line', { x1: 18, y1: 10, x2: 18.01, y2: 10 });
        add('path', { d: 'M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z' });
      } else if (name === 'chat') {
        svg.dataset.sessionIcon = 'chat';
        add('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' });
      } else if (name === 'chat-relay') {
        svg.dataset.sessionIcon = 'relay';
        add('path', { d: 'M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z' });
        add('path', { d: 'M9.5 12.2 11.2 14l3.5-3.8' });
      } else if (name === 'users') {
        add('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' });
        add('circle', { cx: 9, cy: 7, r: 4 });
        add('path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87' });
        add('path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' });
      } else if (name === 'server') {
        add('rect', { x: 2, y: 2, width: 20, height: 8, rx: 2, ry: 2 });
        add('rect', { x: 2, y: 14, width: 20, height: 8, rx: 2, ry: 2 });
        add('line', { x1: 6, y1: 6, x2: 6.01, y2: 6 });
        add('line', { x1: 6, y1: 18, x2: 6.01, y2: 18 });
      } else if (name === 'compass') {
        add('circle', { cx: 12, cy: 12, r: 10 });
        add('polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' });
      } else if (name === 'speaker') {
        add('path', { d: 'M11 5 6 9H3v6h3l5 4V5ZM15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14' });
      }
      return svg;
    }

    function createSidebarSectionIcon(name) {
      const svg = createActionSvg(name, 15);
      svg.setAttribute('stroke-width', '1.9');
      svg.setAttribute('class', 'sidebar-section-icon');
      return svg;
    }

    function createSidebarLeadingIcon(name) {
      const svg = createActionSvg(name, 16);
      svg.setAttribute('class', 'sidebar-leading-icon');
      return svg;
    }

    let msgToastTimer = null;
    function showMsgActionToast(message, durationMs = 1500) {
      if (!message) return;
      let toast = document.getElementById('msg-action-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'msg-action-toast';
        toast.className = 'msg-action-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        document.body.appendChild(toast);
      }
      toast.textContent = message;
      toast.classList.add('is-visible');
      if (msgToastTimer) clearTimeout(msgToastTimer);
      msgToastTimer = setTimeout(() => {
        toast.classList.remove('is-visible');
      }, durationMs);
    }

    async function copyTextWithFeedback(text, btn, defaultLabel) {
      const ok = await copyRawText(text);
      if (ok && btn) {
        btn.textContent = '已复制 ✓';
        setTimeout(() => { btn.textContent = defaultLabel; }, 1600);
      }
      return ok;
    }

    function flashMsgActionBtnCopied(btn, defaultLabel = '复制', copiedLabel = '已复制') {
      globalThis.hubTelemetry?.record('reply.copied', { sessionId: state.activeSessionId, hostId: state.selectedHostId });
      if (!btn) return;
      if (btn._copyFeedbackTimer) clearTimeout(btn._copyFeedbackTimer);
      const icoWrap = btn.querySelector('.msg-action-ico');
      const lbl = btn.querySelector('.msg-action-label');
      if (icoWrap) {
        icoWrap.textContent = '';
        icoWrap.appendChild(createActionSvg('check', 14));
      }
      if (lbl) lbl.textContent = copiedLabel;
      btn.classList.add('is-copied');
      btn._copyFeedbackTimer = setTimeout(() => {
        if (icoWrap) {
          icoWrap.textContent = '';
          icoWrap.appendChild(createActionSvg(btn.dataset.defaultIcon || 'copy', 14));
        }
        if (lbl) lbl.textContent = defaultLabel;
        btn.classList.remove('is-copied');
        btn._copyFeedbackTimer = null;
      }, 1500);
    }

    function createMsgIconActionBtn({ icon, label, title, ariaLabel, extraClass = '' }) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = extraClass ? `msg-action-btn ${extraClass}` : 'msg-action-btn';
      btn.dataset.defaultIcon = icon;
      if (title) btn.title = title;
      if (ariaLabel || title || label) {
        btn.setAttribute('aria-label', ariaLabel || label || title);
      }
      const icoWrap = document.createElement('span');
      icoWrap.className = 'msg-action-ico';
      icoWrap.appendChild(createActionSvg(icon, 14));
      btn.appendChild(icoWrap);
      if (label) {
        const lbl = document.createElement('span');
        lbl.className = 'msg-action-label';
        lbl.textContent = label;
        btn.appendChild(lbl);
      }
      return btn;
    }

    function createMessageCopyButton(getText, title) {
      const copyBtn = createMsgIconActionBtn({
        icon: 'copy',
        label: '复制',
        title,
        ariaLabel: title,
        extraClass: 'msg-action-copy',
      });
      copyBtn.addEventListener('click', async () => {
        const ok = await copyRawText(getText() || '');
        if (ok) flashMsgActionBtnCopied(copyBtn, '复制', '已复制');
      });
      return copyBtn;
    }

    let activeMsgMenu = null;

    function closeMsgMoreMenu() {
      if (!activeMsgMenu) return;
      const cur = activeMsgMenu;
      activeMsgMenu = null;
      if (typeof cur.cleanup === 'function') cur.cleanup();
      if (cur.el && cur.el.parentNode) cur.el.parentNode.removeChild(cur.el);
      if (cur.backdrop && cur.backdrop.parentNode) cur.backdrop.parentNode.removeChild(cur.backdrop);
      if (cur.msgRow) cur.msgRow.classList.remove('has-open-menu');
      if (cur.anchorBtn) cur.anchorBtn.setAttribute('aria-expanded', 'false');
      if (cur.type === 'sheet') {
        document.body.classList.remove('msg-sheet-open');
      }
    }

    function isMobileActionSheetViewport() {
      if (window.innerWidth <= 768) return true;
      try {
        return Boolean(window.matchMedia && window.matchMedia('(hover: none)').matches);
      } catch {
        return false;
      }
    }

    function openMsgMoreMenu({ anchorBtn, msgRow, previewText, primaryItems, secondaryItems, provenance }) {
      if (activeMsgMenu && activeMsgMenu.anchorBtn === anchorBtn) {
        closeMsgMoreMenu();
        return;
      }
      closeMsgMoreMenu();

      const appendProvenance = (container) => {
        if (!provenance) return;
        const info = document.createElement('div');
        info.className = 'reply-provenance-details';
        info.textContent = provenance;
        container.appendChild(info);
      };

      if (isMobileActionSheetViewport()) {
        const backdrop = document.createElement('div');
        backdrop.className = 'msg-action-sheet-backdrop';
        backdrop.setAttribute('role', 'presentation');

        const sheet = document.createElement('div');
        sheet.className = 'msg-action-sheet';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', '消息操作菜单');

        const handle = document.createElement('div');
        handle.className = 'msg-action-sheet-handle';
        handle.setAttribute('aria-hidden', 'true');
        sheet.appendChild(handle);

        if (previewText) {
          const preview = document.createElement('div');
          preview.className = 'msg-action-sheet-preview';
          preview.textContent = previewText;
          sheet.appendChild(preview);
        }

        const list = document.createElement('div');
        list.className = 'msg-action-sheet-list';

        const appendSheetItem = (item) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'msg-action-sheet-item';
          const ico = document.createElement('span');
          ico.className = 'msg-action-sheet-item-ico';
          ico.appendChild(createActionSvg(item.icon, 18));
          const body = document.createElement('span');
          body.className = 'msg-action-sheet-item-body';
          const titleEl = document.createElement('span');
          titleEl.className = 'msg-action-sheet-item-title';
          titleEl.textContent = item.title;
          body.appendChild(titleEl);
          if (item.desc) {
            const descEl = document.createElement('span');
            descEl.className = 'msg-action-sheet-item-desc';
            descEl.textContent = item.desc;
            body.appendChild(descEl);
          }
          btn.appendChild(ico);
          btn.appendChild(body);
          btn.addEventListener('click', () => {
            closeMsgMoreMenu();
            item.onSelect();
          });
          list.appendChild(btn);
        };

        const prim = Array.isArray(primaryItems) ? primaryItems : [];
        const sec = Array.isArray(secondaryItems) ? secondaryItems : [];
        for (const item of prim) appendSheetItem(item);
        if (prim.length > 0 && sec.length > 0) {
          const sep = document.createElement('div');
          sep.className = 'msg-action-sheet-sep';
          list.appendChild(sep);
        }
        for (const item of sec) appendSheetItem(item);
        sheet.appendChild(list);
        appendProvenance(list);

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'msg-action-sheet-cancel';
        cancelBtn.textContent = '取消';
        cancelBtn.addEventListener('click', () => closeMsgMoreMenu());
        sheet.appendChild(cancelBtn);

        backdrop.appendChild(sheet);
        backdrop.addEventListener('click', (e) => {
          if (e.target === backdrop) closeMsgMoreMenu();
        });

        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            closeMsgMoreMenu();
          }
        };
        document.addEventListener('keydown', onKeyDown);
        document.body.classList.add('msg-sheet-open');
        document.body.appendChild(backdrop);
        requestAnimationFrame(() => backdrop.classList.add('is-open'));

        if (msgRow) msgRow.classList.add('has-open-menu');
        if (anchorBtn) anchorBtn.setAttribute('aria-expanded', 'true');
        activeMsgMenu = {
          type: 'sheet',
          el: sheet,
          backdrop,
          anchorBtn,
          msgRow,
          cleanup: () => {
            document.removeEventListener('keydown', onKeyDown);
          },
        };
        return;
      }

      // Desktop floating popover with viewport boundary avoidance
      const popover = document.createElement('div');
      popover.className = 'msg-more-popover';
      popover.setAttribute('role', 'menu');

      for (const item of [...primaryItems, ...secondaryItems]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'msg-more-popover-item';
        btn.setAttribute('role', 'menuitem');
        const ico = document.createElement('span');
        ico.className = 'msg-more-popover-ico';
        ico.appendChild(createActionSvg(item.icon, 15));
        const body = document.createElement('span');
        body.className = 'msg-more-popover-body';
        const titleEl = document.createElement('span');
        titleEl.className = 'msg-more-popover-title';
        titleEl.textContent = item.title;
        body.appendChild(titleEl);
        if (item.desc) {
          const descEl = document.createElement('span');
          descEl.className = 'msg-more-popover-desc';
          descEl.textContent = item.desc;
          body.appendChild(descEl);
        }
        btn.appendChild(ico);
        btn.appendChild(body);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          closeMsgMoreMenu();
          item.onSelect();
        });
        popover.appendChild(btn);
      }
      appendProvenance(popover);

      popover.style.visibility = 'hidden';
      document.body.appendChild(popover);

      const anchorRect = anchorBtn.getBoundingClientRect();
      const popRect = popover.getBoundingClientRect();
      const margin = 8;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let top = anchorRect.bottom + 6;
      if (top + popRect.height > vh - margin && anchorRect.top - popRect.height - 6 >= margin) {
        top = anchorRect.top - popRect.height - 6;
      } else {
        top = Math.max(margin, Math.min(top, vh - popRect.height - margin));
      }

      let left = anchorRect.left;
      if (left + popRect.width > vw - margin) {
        left = anchorRect.right - popRect.width;
      }
      left = Math.max(margin, Math.min(left, vw - popRect.width - margin));

      popover.style.top = `${Math.round(top)}px`;
      popover.style.left = `${Math.round(left)}px`;
      popover.style.visibility = 'visible';
      popover.classList.add('is-open');

      const onOutsidePointer = (e) => {
        if (!popover.contains(e.target) && !anchorBtn.contains(e.target)) {
          closeMsgMoreMenu();
        }
      };
      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeMsgMoreMenu();
        }
      };
      const onViewportChange = () => closeMsgMoreMenu();

      document.addEventListener('pointerdown', onOutsidePointer, true);
      document.addEventListener('keydown', onKeyDown);
      window.addEventListener('resize', onViewportChange);
      if (els.messages) els.messages.addEventListener('scroll', onViewportChange, { passive: true });

      if (msgRow) msgRow.classList.add('has-open-menu');
      if (anchorBtn) anchorBtn.setAttribute('aria-expanded', 'true');
      activeMsgMenu = {
        type: 'popover',
        el: popover,
        backdrop: null,
        anchorBtn,
        msgRow,
        cleanup: () => {
          document.removeEventListener('pointerdown', onOutsidePointer, true);
          document.removeEventListener('keydown', onKeyDown);
          window.removeEventListener('resize', onViewportChange);
          if (els.messages) els.messages.removeEventListener('scroll', onViewportChange);
        },
      };
    }

    function formatThemedUserSenderName(rawName, senderId = '') {
      const name = String(rawName || '').trim();
      if (!name && senderId === 'owner') return 'Owner';
      return name || '用户';
    }

    function formatTurnMessageHeading(msg, room) {
      if (!msg) return '';
      if (msg.role === 'user') {
        const fallback = state.member ? getThemedMemberDisplay(state.member).name : '用户';
        const who = msg.senderName
          ? formatThemedUserSenderName(msg.senderName, msg.senderId)
          : fallback;
        return `### [用户] ${who}`;
      }
      const parts = [];
      const name = msg.senderName || (msg.role === 'system' ? '系统' : 'Agent');
      parts.push(name);
      if (msg.senderAdapterType) parts.push(String(msg.senderAdapterType).toUpperCase());
      const modelStr = msg.effectiveModel || (room ? resolveRoomParticipantModel(room, msg.senderId) : '');
      const shortModel = formatModelLabel(modelStr);
      if (shortModel) parts.push(shortModel);
      if (Number(msg.hopDepth || 0) > 0) parts.push(`接力 #${msg.hopDepth}`);
      return `### [${parts.join(' · ')}]`;
    }

    function formatTurnBundleForCopy(bundle, room) {
      if (!bundle) return '';
      const sections = [];
      if (bundle.userMsg && bundle.userMsg.content) {
        sections.push(`${formatTurnMessageHeading(bundle.userMsg, room)}\n${String(bundle.userMsg.content).trim()}`);
      }
      for (const rep of (bundle.replies || [])) {
        if (!rep || !rep.content) continue;
        sections.push(`${formatTurnMessageHeading(rep, room)}\n${String(rep.content).trim()}`);
      }
      return sections.join('\n\n---\n\n');
    }

    let selectionDeferredRenderBound = false;

    function hasActiveSelectionInMessages(container = els.messages) {
      if (!container || typeof window.getSelection !== 'function') return false;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return false;
      const anchor = sel.anchorNode;
      const focus = sel.focusNode;
      return Boolean((anchor && container.contains(anchor)) || (focus && container.contains(focus)));
    }

    function ensureSelectionDeferredRenderListener() {
      if (selectionDeferredRenderBound) return;
      selectionDeferredRenderBound = true;
      document.addEventListener('selectionchange', () => {
        if (!state.deferredRenderMessages) return;
        if (hasActiveSelectionInMessages()) return;
        state.deferredRenderMessages = false;
        renderMessages();
      });
    }

    const observedReplyActions = new Map();
    let replyActionsObserver;

    function measureReplyActions(actions, width, compact) {
      const provenance = actions.querySelector('.reply-provenance');
      const more = actions.querySelector('.msg-action-more');
      const buttons = [...actions.querySelectorAll('.msg-action-btn:not(.msg-action-more)')];
      const gap = parseFloat(getComputedStyle(actions).columnGap);
      const widths = buttons.map((btn) => btn.getBoundingClientRect().width + gap);
      const moreWidth = more.getBoundingClientRect().width + gap;
      const textWidth = provenance.scrollWidth;
      // Keep only primary actions (quote/copy) visible inline; tuck secondary actions & full provenance into `⋯`.
      const firstSecondary = buttons.findIndex((btn) => btn.classList.contains('msg-action-secondary'));
      let visible = firstSecondary >= 0 ? firstSecondary : buttons.length;
      let used = widths.slice(0, visible).reduce((sum, size) => sum + size, 0);
      const showMore = visible < buttons.length || used + textWidth > width || Boolean(provenance.textContent);
      if (showMore) {
        used += moreWidth;
        // Protect quote and copy before spending the remaining space on text.
        while (visible > 0) {
          const secondary = buttons[visible - 1].classList.contains('msg-action-secondary');
          if (used + (secondary ? textWidth : Math.min(textWidth, 24)) <= width) break;
          used -= widths[--visible];
        }
      }
      return () => {
        if (activeMsgMenu?.anchorBtn === more
          && (!showMore || buttons.some((btn, i) => btn.classList.contains('is-overflowed') !== (i >= visible)))) {
          closeMsgMoreMenu();
        }
        buttons.forEach((btn, i) => btn.classList.toggle('is-overflowed', i >= visible));
        more.classList.toggle('is-overflowed', !showMore);
        more.setAttribute('aria-haspopup', compact ? 'dialog' : 'menu');
      };
    }

    function syncReplyActionObservers(container) {
      const bars = [...container.querySelectorAll('.has-reply-provenance')];
      if (!replyActionsObserver && bars.length) {
        const compact = window.matchMedia('(max-width: 768px), (hover: none)');
        const applyLayouts = (entries) => {
          const updates = [];
          for (const [actions, width] of entries) {
            if (!observedReplyActions.has(actions) || !width || observedReplyActions.get(actions) === width) continue;
            observedReplyActions.set(actions, width);
            updates.push(measureReplyActions(actions, width, compact.matches));
          }
          updates.forEach((apply) => apply());
        };
        replyActionsObserver = new ResizeObserver((entries) => {
          applyLayouts(entries.map(({ target, contentRect }) => [target, contentRect.width]));
        });
        compact.addEventListener('change', () => {
          const entries = [...observedReplyActions.keys()].map((actions) => {
            observedReplyActions.set(actions, 0);
            return [actions, actions.getBoundingClientRect().width];
          });
          applyLayouts(entries);
        });
      }
      for (const actions of observedReplyActions.keys()) {
        if (container.contains(actions)) continue;
        replyActionsObserver.unobserve(actions);
        observedReplyActions.delete(actions);
      }
      for (const actions of bars) {
        if (observedReplyActions.has(actions)) continue;
        observedReplyActions.set(actions, 0);
        replyActionsObserver.observe(actions);
      }
    }

    const pwaTts = deps.ttsHooks && window.HubPwaTtsUi ? window.HubPwaTtsUi.create({
      state, els, createAction: createMsgIconActionBtn, onToast: showMsgActionToast, ...deps.ttsHooks,
    }) : null;

    return {
      pwaTts,
      renderTurnRail,
      copyRawText,
      createActionSvg,
      createSidebarSectionIcon,
      createSidebarLeadingIcon,
      showMsgActionToast,
      copyTextWithFeedback,
      flashMsgActionBtnCopied,
      createMsgIconActionBtn,
      createMessageCopyButton,
      closeMsgMoreMenu,
      isMobileActionSheetViewport,
      openMsgMoreMenu,
      formatThemedUserSenderName,
      formatTurnMessageHeading,
      formatTurnBundleForCopy,
      hasActiveSelectionInMessages,
      ensureSelectionDeferredRenderListener,
      measureReplyActions,
      syncReplyActionObservers,
      getActiveMsgMenu: () => activeMsgMenu,
    };
  }

  window.HubMessageActionsUI = {
    create: createMessageActionsUI,
  };
})();
