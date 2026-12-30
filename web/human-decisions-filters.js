(function initHumanDecisionsFilters(root) {
  'use strict';

  function getDecisionId(decision) {
    return String(decision?.decisionId || decision?.id || '').trim();
  }

  function isDecisionStale(decision, nowMs = Date.now()) {
    if (!decision || decision.status !== 'pending') return false;
    const ms = Date.parse(decision.updatedAt || decision.createdAt || '');
    return Number.isFinite(ms) && (nowMs - ms) >= 86_400_000;
  }

  function decisionMatchesFilter(decision, filterKey, nowMs = Date.now()) {
    if (!filterKey || filterKey === 'all') return true;
    const kind = decision?.actionTarget?.decisionKind || decision?.decisionBrief?.decisionKind || '';
    const cat = String(decision?.category || '').trim().toLowerCase();
    if (filterKey === 'approval') {
      return cat === 'l3_merge' || cat === 'host_action' || cat === 'chief_handoff'
        || kind === 'approval_or_choice' || kind === 'auth_or_credential';
    }
    if (filterKey === 'retry') return kind === 'timeout_retry' || kind === 'host_offline';
    if (filterKey === 'direction') return kind === 'circuit_breaker' || kind === 'manual_review' || cat === 'design_choice';
    if (filterKey === 'stale') return isDecisionStale(decision, nowMs);
    if (filterKey === 'merged') return Boolean(decision?.relatedMergedPr?.prNumber);
    return true;
  }

  function isBulkClosable(decision, nowMs = Date.now()) {
    if (!decision || decision.status !== 'pending') return false;
    if (!decision.relatedMergedPr?.prNumber && !isDecisionStale(decision, nowMs)) return false;
    const cat = String(decision.category || '').trim().toLowerCase();
    const kind = decision.actionTarget?.decisionKind || decision.decisionBrief?.decisionKind || '';
    const target = decision.actionTarget;
    if (cat === 'l3_merge' || cat === 'host_action' || cat === 'chief_handoff') return false;
    if (decision.approvalId || decision.questionId || decision.hostActionRunId || decision.chiefHandoffRunId) return false;
    if (target?.kind === 'work_order_l3' || target?.canApprove === true || kind === 'approval_or_choice') return false;
    if (target?.kind === 'work_order_decision') return target.canResolve === true;
    return decision.readOnlyActions !== true && !target;
  }

  function renderFilterAndCleanupBar({
    container, pendingItems, activeFilter, bulkConfirmOpen, bulkRunning,
    makeNode, createBtn, onSelectFilter, onToggleBulkConfirm, onRunBulkCleanup, nowMs = Date.now(),
  }) {
    if (!container) return { effectiveFilter: 'all', filteredItems: pendingItems, bulkCandidates: [] };
    while (container.firstChild) container.removeChild(container.firstChild);
    const bulkCandidates = pendingItems.filter((item) => isBulkClosable(item, nowMs));
    const specs = [
      ['all', '全部'], ['approval', '需审批'], ['retry', '待重派'], ['direction', '需方向'], ['merged', '已有合入'], ['stale', '较早'],
    ];
    const counts = Object.fromEntries(specs.map(([key]) => [
      key,
      key === 'all' ? pendingItems.length : pendingItems.filter((d) => decisionMatchesFilter(d, key, nowMs)).length,
    ]));
    const effectiveFilter = activeFilter !== 'all' && counts[activeFilter] > 0 ? activeFilter : 'all';
    const visiblePills = pendingItems.length > 1 ? specs.filter(([key]) => key === 'all' || counts[key] > 0) : [];
    const showBar = visiblePills.length > 2 || bulkCandidates.length > 0;
    container.classList.toggle('hidden', !showBar);
    if (showBar) {
      const row = makeNode('div', 'hd-filter-row');
      for (const [key, label] of visiblePills) {
        row.appendChild(createBtn({
          text: `${label} (${counts[key]})`,
          className: effectiveFilter === key ? 'hd-filter-pill is-active' : 'hd-filter-pill',
          disabled: bulkRunning,
          attrs: { 'data-hd-filter': key, 'aria-pressed': effectiveFilter === key ? 'true' : 'false' },
          onClick: () => onSelectFilter(key),
        }));
      }
      if (bulkCandidates.length > 0) {
        row.appendChild(createBtn({
          text: bulkRunning ? '正在清理…' : `清理较早/已合入 (${bulkCandidates.length})`,
          className: 'hd-filter-pill hd-bulk-trigger',
          disabled: bulkRunning,
          attrs: { 'data-action': 'hd-bulk-cleanup' },
          onClick: () => onToggleBulkConfirm(!bulkConfirmOpen),
        }));
      }
      container.appendChild(row);
      if (bulkConfirmOpen && bulkCandidates.length > 0) {
        const confirmBar = makeNode('div', 'hd-bulk-confirm');
        confirmBar.appendChild(makeNode(
          'p',
          'hd-bulk-confirm-text',
          `将关闭 ${bulkCandidates.length} 条较早或同 Issue 已合入的非审批记录（保留所有 L3 审批与实时提问）。`,
        ));
        const btns = makeNode('div', 'hd-bulk-confirm-actions');
        btns.appendChild(createBtn({
          text: bulkRunning ? '正在关闭…' : `确认关闭 ${bulkCandidates.length} 条`,
          className: 'hd-btn hd-btn-primary',
          disabled: bulkRunning,
          attrs: { 'data-action': 'hd-bulk-cleanup-confirm' },
          onClick: () => onRunBulkCleanup(bulkCandidates),
        }));
        btns.appendChild(createBtn({
          text: '取消', className: 'hd-btn', disabled: bulkRunning,
          attrs: { 'data-action': 'hd-bulk-cleanup-cancel' },
          onClick: () => onToggleBulkConfirm(false),
        }));
        confirmBar.appendChild(btns);
        container.appendChild(confirmBar);
      }
    }
    const filteredItems = effectiveFilter === 'all'
      ? pendingItems
      : pendingItems.filter((d) => decisionMatchesFilter(d, effectiveFilter, nowMs));
    return { effectiveFilter, filteredItems, bulkCandidates };
  }

  function makeBulkKey(workOrderId) {
    const safeWo = String(workOrderId || 'wo').replace(/[^\w-]/g, '_').slice(0, 36);
    const rand = typeof root.crypto?.randomUUID === 'function'
      ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    return `hd_bulk_${safeWo}_${rand}`.slice(0, 80);
  }

  async function executeBulkCleanup(candidates, ctx) {
    let closed = 0;
    let skipped = 0;
    const nowMs = Date.now();
    const eligible = [];
    const lockedIds = [];
    for (const item of (Array.isArray(candidates) ? candidates : [])) {
      const id = getDecisionId(item);
      if (!id) continue;
      if (!isBulkClosable(item, nowMs) || ctx.submittingIds?.has(id)) {
        skipped += 1;
        continue;
      }
      eligible.push({ id, item });
      if (ctx.submittingIds) {
        ctx.submittingIds.add(id);
        lockedIds.push(id);
      }
    }
    if (lockedIds.length > 0) ctx.renderDrawer?.();
    try {
      for (const { id, item } of eligible) {
        try {
          if (item.actionTarget?.kind === 'work_order_decision' && item.actionTarget.workOrderId && item.actionTarget.canResolve) {
            const t = item.actionTarget;
            const { res, data } = await ctx.postJson(`/api/super-master/work-orders/${encodeURIComponent(t.workOrderId)}/decision`, {
              roomId: t.roomId, action: 'resolve', expectedUpdatedAt: t.expectedUpdatedAt,
              expectedDecisionVersion: t.expectedDecisionVersion, idempotencyKey: makeBulkKey(t.workOrderId), note: '',
            });
            if (res?.ok && data?.ok !== false) { closed += 1; if (data.workOrder) ctx.onWorkOrderUpdated?.(data.workOrder); }
            else skipped += 1;
          } else {
            const { res, data } = await ctx.postJson(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
              optionId: null, note: '', action: 'dismiss',
            });
            if (res?.ok && data?.ok !== false && data?.alreadyResolved !== true) closed += 1;
            else skipped += 1;
          }
        } catch {
          skipped += 1;
        } finally {
          ctx.submittingIds?.delete(id);
        }
      }
    } finally {
      for (const id of lockedIds) ctx.submittingIds?.delete(id);
    }
    if (closed > 0 && skipped === 0) ctx.setFeedback('success', `已关闭 ${closed} 条较早/已合入记录`);
    else if (closed > 0) ctx.setFeedback('warning', `已关闭 ${closed} 条记录，另有 ${skipped} 条状态已变更已跳过`);
    else ctx.setFeedback('error', '未能关闭选中的记录，请刷新后重试');
    await ctx.refresh({ silent: true });
    return { closed, skipped };
  }

  root.HumanDecisionsFilters = {
    isDecisionStale,
    decisionMatchesFilter,
    isBulkClosable,
    renderFilterAndCleanupBar,
    executeBulkCleanup,
  };
}(typeof window !== 'undefined' ? window : globalThis));
