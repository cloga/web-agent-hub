(() => {
  'use strict';

  const WORK_ORDER_STATUS_LABELS = {
    pending: '待执行',
    running: '进行中',
    completed: '已完成',
    blocked: '环境阻塞',
    partial: '部分完成',
    failed: '失败',
    timed_out: '超时',
    offline: '离线',
  };

  function formatWorkOrderStatusText(status) {
    return WORK_ORDER_STATUS_LABELS[status] || status || '未知';
  }

  function formatExecutionModeLabel(mode) {
    if (mode === 'readonly') return '只读分析';
    if (mode === 'autopilot') return 'Autopilot';
    if (mode === 'hitl') return '允许修改（改前确认）';
    return '';
  }

  function formatWoTime(iso, full = false) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(full ? { year: 'numeric', second: '2-digit' } : {}),
    });
  }

  function formatAppendStatusText(status) {
    if (status === 'queued') return '排队中';
    if (status === 'running') return '执行中';
    if (status === 'completed') return '已完成';
    if (status === 'failed') return '失败';
    return status || '未知';
  }

  function matchHostProjectWorkspace(host, repoName) {
    const target = String(repoName || '').trim().toLowerCase();
    if (!host || !target) return null;
    const tree = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
    return tree.find((w) => w && w.git && w.git.repo && String(w.git.repo).trim().toLowerCase() === target) || null;
  }

  function createWorkOrdersUI(deps) {
    const {
      state,
      els,
      api,
      branding,
      getActiveSession,
      isRoomSession,
      isProjectLead,
      mergeWorkOrderSnapshot,
      computeMessagesRenderSignature,
      findCachedWorkOrderById,
      upsertSuperMasterWorkOrder,
      refreshSuperMasterWorkOrderViews,
      refreshRenderedWorkOrderCards,
      renderSuperMasterReasoningPicker,
      openSuperMasterLedgerModal,
      renderMessages,
    } = deps;

    let renderDetailFn = deps.renderWorkOrderDetail || (() => {});

    function setDetailRenderer(fn) {
      if (typeof fn === 'function') renderDetailFn = fn;
    }

    function getRoomWorkOrders(roomId) {
      if (!roomId) return [];
      return state.roomWorkOrders.get(roomId) || [];
    }

    function findRoomWorkOrder(roomId, workOrderId) {
      if (!roomId || !workOrderId) return null;
      return getRoomWorkOrders(roomId).find((w) => w && w.workOrderId === workOrderId) || null;
    }

    function upsertRoomWorkOrder(roomId, workOrder) {
      if (!roomId || !workOrder || !workOrder.workOrderId) return;
      const list = getRoomWorkOrders(roomId).slice();
      const idx = list.findIndex((w) => w && w.workOrderId === workOrder.workOrderId);
      if (idx >= 0) {
        const merged = mergeWorkOrderSnapshot(list[idx], workOrder);
        if (computeMessagesRenderSignature([list[idx]]) === computeMessagesRenderSignature([merged])) return false;
        list[idx] = merged;
      } else {
        list.unshift(workOrder);
      }
      list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      state.roomWorkOrders.set(roomId, list);
      return true;
    }

    async function loadRoomWorkOrders(roomId) {
      if (!roomId) return;
      state.workOrdersLoading = true;
      const requestStartedAt = new Date().toISOString();
      try {
        const data = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders`);
        const list = Array.isArray(data && data.workOrders) ? data.workOrders : [];
        const projectChat = isProjectLead(state.sessions.find((session) => session.sessionId === roomId));
        const merged = list.map((order) => mergeWorkOrderSnapshot(projectChat
          ? getRoomWorkOrders(roomId).find((cached) => cached.workOrderId === order.workOrderId)
          : findCachedWorkOrderById(order.workOrderId), order));
        for (const order of getRoomWorkOrders(roomId)) {
          if (String(order.updatedAt || order.createdAt || '') > requestStartedAt
            && !merged.some((item) => item.workOrderId === order.workOrderId)) merged.push(order);
        }
        state.roomWorkOrders.set(roomId, merged);
        if (!projectChat) for (const order of merged) upsertSuperMasterWorkOrder(roomId, order, { refresh: false });
        refreshSuperMasterWorkOrderViews();
        if (state.activeSessionId === roomId) {
          syncRoomSubviewUI();
          refreshRenderedWorkOrderCards();
        }
      } finally {
        state.workOrdersLoading = false;
      }
    }

    function syncRoomSubviewUI() {
      if (state.gameRoom && state.gameRoom.active) {
        if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
        if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
        if (els.composerWrap) els.composerWrap.classList.add('hidden');
        if (els.composer) els.composer.classList.add('hidden');
        return;
      }
      const active = getActiveSession();
      const inRoom = isRoomSession(active);
      renderSuperMasterReasoningPicker();
      if (els.roomSubviewTabs) {
        els.roomSubviewTabs.classList.toggle('hidden', !inRoom);
      }
      if (!inRoom) {
        if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
        if (els.messagesStage) els.messagesStage.classList.remove('hidden');
        if (els.composer) els.composer.classList.remove('hidden');
        return;
      }

      const orders = getRoomWorkOrders(active.sessionId);
      const runningCount = orders.filter((w) => w && w.status === 'running').length;
      if (els.roomTabWorkordersCount) {
        els.roomTabWorkordersCount.textContent = String(orders.length);
        els.roomTabWorkordersCount.classList.toggle('hidden', orders.length === 0);
      }
      if (els.roomTabWorkordersDot) {
        els.roomTabWorkordersDot.classList.toggle('hidden', runningCount === 0);
      }

      const isWorkOrdersTab = state.roomActiveTab === 'workorders';
      if (els.roomTabDiscussion) {
        els.roomTabDiscussion.classList.toggle('active', !isWorkOrdersTab);
        els.roomTabDiscussion.setAttribute('aria-selected', String(!isWorkOrdersTab));
      }
      if (els.roomTabWorkorders) {
        els.roomTabWorkorders.classList.toggle('active', isWorkOrdersTab);
        els.roomTabWorkorders.setAttribute('aria-selected', String(isWorkOrdersTab));
      }
      if (els.messagesStage) els.messagesStage.classList.toggle('hidden', isWorkOrdersTab);
      if (els.composer) els.composer.classList.toggle('hidden', isWorkOrdersTab);
      if (els.roomWorkordersView) els.roomWorkordersView.classList.toggle('hidden', !isWorkOrdersTab);

      if (isWorkOrdersTab) {
        if (state.activeWorkOrderId) {
          renderDetailFn(active.sessionId, state.activeWorkOrderId);
        } else {
          renderWorkOrdersList(active.sessionId);
        }
      }
    }

    function setRoomActiveTab(tab, { workOrderId = '' } = {}) {
      state.roomActiveTab = tab === 'workorders' ? 'workorders' : 'discussion';
      state.activeWorkOrderId = state.roomActiveTab === 'workorders' ? workOrderId : '';
      syncRoomSubviewUI();
    }

    function scheduleRoomWorkOrdersRefresh(roomId) {
      if (!roomId) return;
      if (state.roomWorkOrderRefreshTimer && state.roomWorkOrderRefreshRoomId === roomId) return;
      if (state.roomWorkOrderRefreshTimer) clearTimeout(state.roomWorkOrderRefreshTimer);
      state.roomWorkOrderRefreshRoomId = roomId;
      state.roomWorkOrderRefreshTimer = setTimeout(() => {
        state.roomWorkOrderRefreshTimer = null;
        state.roomWorkOrderRefreshRoomId = '';
        if (state.activeSessionId === roomId && state.roomActiveTab === 'workorders') {
          loadRoomWorkOrders(roomId).catch(() => {});
        }
      }, 350);
    }

    function openWorkOrderDetail(workOrderId) {
      if (!workOrderId) return;
      const active = getActiveSession();
      if (!isRoomSession(active)) {
        return openSuperMasterLedgerModal(workOrderId);
      }
      setRoomActiveTab('workorders', { workOrderId });
      if (active && isRoomSession(active)) {
        const cached = findRoomWorkOrder(active.sessionId, workOrderId);
        if (!cached || cached.broadcastCompact || cached.prompt === undefined) {
          loadRoomWorkOrders(active.sessionId).catch(() => {});
        }
      }
    }

    function jumpToWorkOrderSource(wo) {
      setRoomActiveTab('discussion');
      if (!wo || !els.messages) return;
      requestAnimationFrame(() => {
        let targetEl = null;
        if (wo.sourceMessageId) {
          targetEl = els.messages.querySelector(`[data-message-id="${CSS.escape(wo.sourceMessageId)}"]`);
        }
        if (!targetEl && wo.sourceTurnId) {
          targetEl = els.messages.querySelector(`[data-turn-id="${CSS.escape(wo.sourceTurnId)}"]`);
        }
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          targetEl.classList.add('source-highlight');
          setTimeout(() => targetEl.classList.remove('source-highlight'), 2200);
        }
      });
    }

    async function retryWorkOrderNodes(roomId, workOrderId, hostIds = []) {
      const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/retry`, {
        method: 'POST',
        body: JSON.stringify(hostIds.length > 0 ? { hostIds } : {}),
      });
      if (res && res.workOrder) {
        upsertRoomWorkOrder(roomId, res.workOrder);
        syncRoomSubviewUI();
        renderMessages();
      }
    }

    async function appendWorkOrderItem(roomId, workOrderId, content) {
      const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/append`, {
        method: 'POST',
        body: JSON.stringify({ content: String(content || '').trim() }),
      });
      if (res && res.workOrder) {
        upsertRoomWorkOrder(roomId, res.workOrder);
        syncRoomSubviewUI();
        renderMessages();
      }
      return res;
    }

    async function stopWorkOrderItem(roomId, workOrderId) {
      const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/stop`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res && res.workOrder) {
        upsertRoomWorkOrder(roomId, res.workOrder);
        syncRoomSubviewUI();
        renderMessages();
      }
      return res;
    }

    function renderWorkOrdersList(roomId) {
      if (!els.workordersListPane || !els.workordersDetailPane || !els.workordersList) return;
      els.workordersListPane.classList.remove('hidden');
      els.workordersDetailPane.classList.add('hidden');
      els.workordersList.textContent = '';

      const orders = getRoomWorkOrders(roomId);
      const runningCount = orders.filter((w) => w && w.status === 'running').length;
      if (els.workordersSummaryMeta) {
        els.workordersSummaryMeta.textContent = orders.length === 0
          ? '暂无派单记录'
          : `共 ${orders.length} 条${runningCount > 0 ? ` · ${runningCount} 条进行中` : ''}`;
      }

      if (orders.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'workorders-empty';
        const title = document.createElement('strong');
        title.textContent = '本群还没有正式派单';
        const hint = document.createElement('span');
        hint.textContent = '本群当前没有进行中或历史派单记录。';
        empty.appendChild(title);
        empty.appendChild(hint);
        els.workordersList.appendChild(empty);
        return;
      }

      for (const wo of orders) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'wo-card';
        card.setAttribute('role', 'listitem');
        card.addEventListener('click', () => openWorkOrderDetail(wo.workOrderId));

        const head = document.createElement('div');
        head.className = 'wo-card-head';
        const titleEl = document.createElement('span');
        titleEl.className = 'wo-card-title';
        titleEl.textContent = wo.title || '派单任务';
        const statusEl = document.createElement('span');
        statusEl.className = `wo-status-pill is-${wo.status || 'running'}`;
        statusEl.textContent = formatWorkOrderStatusText(wo.status);
        head.appendChild(titleEl);
        head.appendChild(statusEl);
        card.appendChild(head);

        const meta = document.createElement('div');
        meta.className = 'wo-card-meta';
        const snap = wo.configSnapshot || {};
        const modePill = document.createElement('span');
        modePill.className = 'wo-pill';
        modePill.textContent = formatExecutionModeLabel(snap.executionMode) || '允许修改';
        meta.appendChild(modePill);

        if (snap.projectRepo && snap.projectRepo.repo) {
          const repoPill = document.createElement('span');
          repoPill.className = 'wo-pill';
          const refPart = snap.baselineRef ? ` @ ${snap.baselineRef}` : '';
          const commitPart = snap.baselineCommit ? ` (${snap.baselineCommit.slice(0, 7)})` : '';
          repoPill.textContent = `${snap.projectRepo.repo}${refPart}${commitPart}`;
          meta.appendChild(repoPill);
        }

        const timeSpan = document.createElement('span');
        timeSpan.textContent = formatWoTime(wo.createdAt);
        meta.appendChild(timeSpan);

        const appends = Array.isArray(wo.appends) ? wo.appends : [];
        if (appends.length > 0) {
          const activeAppends = appends.filter((a) => a && (a.status === 'queued' || a.status === 'running')).length;
          const appendPill = document.createElement('span');
          appendPill.className = activeAppends > 0 ? 'wo-status-pill is-running' : 'wo-pill';
          appendPill.textContent = activeAppends > 0
            ? `追加 ${appends.length} 条 · ${activeAppends} 条进行中`
            : `追加 ${appends.length} 条`;
          meta.appendChild(appendPill);
        }
        card.appendChild(meta);

        const nodeChips = document.createElement('div');
        nodeChips.className = 'wo-node-chips';
        const targetIds = Array.isArray(wo.targetHostIds) ? wo.targetHostIds : Object.keys(wo.nodes || {});
        if (targetIds.length === 1) {
          const hid = targetIds[0];
          const node = wo.nodes && wo.nodes[hid];
          if (node) {
            const chip = document.createElement('span');
            chip.className = 'wo-node-chip';
            const nameSpan = document.createElement('span');
            branding.setDisplayRole(nameSpan, 'builder', `: ${node.displayName || hid}`);
            chip.appendChild(nameSpan);
            nodeChips.appendChild(chip);
          }
        } else {
          for (const hid of targetIds) {
            const node = wo.nodes && wo.nodes[hid];
            if (!node) continue;
            const chip = document.createElement('span');
            chip.className = 'wo-node-chip';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = node.displayName || hid;
            const stSpan = document.createElement('span');
            stSpan.className = `wo-status-pill is-${node.status || 'pending'}`;
            stSpan.textContent = formatWorkOrderStatusText(node.status);
            chip.appendChild(nameSpan);
            chip.appendChild(stSpan);
            nodeChips.appendChild(chip);
          }
        }
        card.appendChild(nodeChips);
        els.workordersList.appendChild(card);
      }
    }

    if (els.roomTabDiscussion) {
      els.roomTabDiscussion.addEventListener('click', () => setRoomActiveTab('discussion'));
    }
    if (els.roomTabWorkorders) {
      els.roomTabWorkorders.addEventListener('click', () => {
        setRoomActiveTab('workorders');
        const active = getActiveSession();
        if (active && isRoomSession(active)) {
          loadRoomWorkOrders(active.sessionId).catch(() => {});
        }
      });
    }
    if (els.workordersRefreshBtn) {
      els.workordersRefreshBtn.addEventListener('click', () => {
        const active = getActiveSession();
        if (active && isRoomSession(active)) {
          loadRoomWorkOrders(active.sessionId).catch(() => {});
        }
      });
    }
    if (els.workordersBackListBtn) {
      els.workordersBackListBtn.addEventListener('click', () => {
        state.activeWorkOrderId = '';
        syncRoomSubviewUI();
      });
    }

    return {
      formatWorkOrderStatusText,
      formatExecutionModeLabel,
      getRoomWorkOrders,
      findRoomWorkOrder,
      upsertRoomWorkOrder,
      loadRoomWorkOrders,
      formatWoTime,
      syncRoomSubviewUI,
      setRoomActiveTab,
      scheduleRoomWorkOrdersRefresh,
      openWorkOrderDetail,
      jumpToWorkOrderSource,
      retryWorkOrderNodes,
      formatAppendStatusText,
      matchHostProjectWorkspace,
      appendWorkOrderItem,
      stopWorkOrderItem,
      renderWorkOrdersList,
      setDetailRenderer,
    };
  }

  window.HubWorkOrdersUI = {
    create: createWorkOrdersUI,
    formatWorkOrderStatusText,
    formatExecutionModeLabel,
    formatWoTime,
    formatAppendStatusText,
    matchHostProjectWorkspace,
  };
})();
