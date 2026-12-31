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

  function classifyDecisionType(decision) {
    const cat = String(decision?.category || '').trim().toLowerCase();
    const target = decision?.actionTarget;
    const tags = Array.isArray(decision?.titleTags) ? decision.titleTags.map((t) => String(t || '').trim()) : [];
    const title = String(decision?.title || '').trim();
    if (cat === 'l3_merge' || target?.kind === 'work_order_l3') {
      const prNum = Number(decision?.prNumber);
      return {
        key: 'pr_merge',
        label: Number.isSafeInteger(prNum) && prNum > 0 ? `PR 合并 #${prNum}` : 'PR 合并审批',
        tone: 'pr',
        priority: 0,
      };
    }
    if (cat === 'host_action' || cat === 'chief_handoff' || target?.canApprove === true
      || decision?.approvalId || decision?.hostActionRunId || decision?.chiefHandoffRunId) {
      return {
        key: 'approval',
        label: cat === 'chief_handoff' ? 'Chief 审批' : '操作审批',
        tone: 'approval',
        priority: 1,
      };
    }
    if (cat === 'design_choice' || decision?.questionId
      || (decision?.sourceKind !== 'work_order' && Array.isArray(decision?.options) && decision.options.length > 0)) {
      return { key: 'design', label: '方案拍板', tone: 'design', priority: 1 };
    }
    if (tags.some((t) => /^Host Ops$/i.test(t)) || /^\[Host Ops\]/i.test(title)) {
      return { key: 'host_ops', label: '宿主机运维', tone: 'ops', priority: 2 };
    }
    if (tags.some((t) => /^Readonly Audit$/i.test(t)) || /^\[Readonly Audit\]/i.test(title)) {
      return { key: 'readonly_audit', label: '只读审计', tone: 'audit', priority: 2 };
    }
    if (decision?.sourceKind === 'work_order' || decision?.workOrderId) {
      return { key: 'work_order', label: '工单异常', tone: 'workorder', priority: 2 };
    }
    return { key: 'other', label: '待确认', tone: 'other', priority: 2 };
  }

  function isLowPriorityNoise(decision, nowMs = Date.now()) {
    return isBulkClosable(decision, nowMs);
  }

  function sortPendingDecisions(items, nowMs = Date.now()) {
    if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items : [];
    return items
      .map((item, index) => {
        const tier = isLowPriorityNoise(item, nowMs) ? 3 : classifyDecisionType(item).priority;
        return { item, index, tier };
      })
      .sort((a, b) => (a.tier - b.tier) || (a.index - b.index))
      .map((entry) => entry.item);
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

  function describeBulkCleanupError(res, data) {
    const code = String(data?.code || '').trim();
    if (code === 'STALE_HUMAN_DECISION') return '记录状态刚发生变化';
    if (code === 'WORK_ORDER_STILL_ACTIVE') return '工单仍在运行或验收中';
    if (code === 'FORBIDDEN' || res?.status === 403) return '无权限操作该记录';
    if (code === 'HUMAN_DECISION_UNAVAILABLE' || res?.status === 503 || res?.status === 504) return '服务暂时繁忙或超时';
    if (res?.status >= 500) return `服务异常 (${res.status})`;
    return '';
  }

  async function executeBulkCleanup(candidates, ctx) {
    let closed = 0;
    let skipped = 0;
    let alreadyClosed = 0;
    let failedReason = '';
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
            else {
              skipped += 1;
              if (res?.status === 409 && data?.code === 'DECISION_NOT_REQUIRED') alreadyClosed += 1;
              else if (!failedReason) failedReason = describeBulkCleanupError(res, data);
            }
          } else {
            const { res, data } = await ctx.postJson(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
              optionId: null, note: '', action: 'dismiss',
            });
            if (res?.ok && data?.ok !== false && data?.alreadyResolved !== true) closed += 1;
            else {
              skipped += 1;
              if (data?.alreadyResolved === true) alreadyClosed += 1;
              else if (!failedReason) failedReason = describeBulkCleanupError(res, data);
            }
          }
        } catch {
          skipped += 1;
          if (!failedReason) failedReason = '网络异常或请求超时';
        } finally {
          ctx.submittingIds?.delete(id);
        }
      }
    } finally {
      for (const id of lockedIds) ctx.submittingIds?.delete(id);
    }
    if (closed > 0 && skipped === 0) ctx.setFeedback('success', `已关闭 ${closed} 条较早/已合入记录`);
    else if (closed > 0) ctx.setFeedback('warning', `已关闭 ${closed} 条记录，另有 ${skipped} 条状态已变更已跳过`);
    else if (alreadyClosed > 0 && !failedReason) ctx.setFeedback('warning', '选中的记录已无需拍板（可能已被替代或已关闭），已刷新列表');
    else ctx.setFeedback('error', failedReason ? `未能关闭选中的记录（${failedReason}），请刷新后重试` : '未能关闭选中的记录，请刷新后重试');
    await ctx.refresh({ silent: true });
    return { closed, skipped };
  }

  const CATEGORY_LABELS = Object.freeze({
    l3_merge: 'L3 合并确认',
    design_choice: '方案确认',
    host_action: '主机操作审批',
    chief_handoff: '转交 Chief',
  });

  const WAKE_CHIP_TABLE = Object.freeze({
    dispatched: { text: '已唤醒 Agent', tone: 'ok' },
    queued: { text: '已入队等待执行', tone: 'ok' },
    approval_dispatched: { text: '已通知继续执行', tone: 'ok' },
    question_dispatched: { text: '已回复助手', tone: 'ok' },
    host_synced: { text: '已在原会话处理', tone: 'ok' },
    write_back_only: { text: '未唤醒 Agent', tone: 'warn' },
    dispatch_failed: { text: '未送达宿主机', tone: 'error' },
    forbidden: { text: '无权限唤醒', tone: 'error' },
  });

  function describeWakeChip(decision) {
    if (!decision || decision.status !== 'resolved') return null;
    const ws = String(decision.wakeStatus || '').trim().toLowerCase();
    if (!ws || (ws === 'host_synced' && decision.category === 'chief_handoff')) return null;
    if (WAKE_CHIP_TABLE[ws]) return WAKE_CHIP_TABLE[ws];
    if (ws === 'skipped' && (decision.sourceSessionId || decision.approvalId)) {
      return { text: '未唤醒 Agent', tone: 'warn' };
    }
    return null;
  }

  function canRetryDecisionWake(decision) {
    if (!decision || decision.status !== 'resolved') return false;
    const ws = String(decision.wakeStatus || '').trim().toLowerCase();
    return (ws === 'write_back_only' || ws === 'dispatch_failed' || ws === 'skipped')
      && Boolean(decision.sourceSessionId || (decision.approvalId && decision.hostId));
  }

  function hasActionRowJump(decision) {
    if (!decision || (decision.status || 'pending') !== 'pending' || !decision.sourceSessionId) return false;
    const t = decision.actionTarget;
    const kind = t?.kind || '';
    if (decision.readOnlyActions === true || kind === 'work_order_l3' || kind === 'session_attention') return true;
    return kind === 'work_order_decision'
      && !t.canRecheck && !t.canContinue && !t.canChatRetry && !t.canApprove && !t.canRework;
  }

  function buildCopyableDecisionText(decision) {
    if (!decision || typeof decision !== 'object') return '';
    const explicit = typeof decision.copyText === 'string' ? decision.copyText.trim() : '';
    if (explicit) return explicit;
    const title = String(decision.title || '').replace(/^转交\s*Chief\s*[·:：-]\s*/i, '').trim();
    const rawSummary = String(decision.summary || '').trim();
    const cleanedSummary = rawSummary.replace(/^来源：[^\n]*?批准后派发给\s*Chief\s*执行\s*/i, '').trim();
    const parts = [];
    if (title) parts.push(title);
    if (cleanedSummary && cleanedSummary !== title) parts.push(cleanedSummary);
    if (decision.decisionBrief?.whyNeedYou) parts.push(`卡在哪里：${String(decision.decisionBrief.whyNeedYou).trim()}`);
    if (Array.isArray(decision.evidenceLines) && decision.evidenceLines.length > 0) {
      parts.push(...decision.evidenceLines.slice(0, 4).map((l) => String(l || '').trim()).filter(Boolean));
    }
    return parts.join('\n\n').trim();
  }

  async function copyDecisionContent(decision, { setFeedback } = {}) {
    const text = buildCopyableDecisionText(decision);
    if (!text) {
      setFeedback?.('error', '无可复制的内容');
      return false;
    }
    try {
      if (root.navigator?.clipboard?.writeText) {
        await root.navigator.clipboard.writeText(text);
        setFeedback?.('success', '已复制内容，可直接粘贴到目标会话');
        return true;
      }
    } catch {
      // fall through to textarea fallback
    }
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        document.body.appendChild(ta);
        ta.select?.();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) {
          setFeedback?.('success', '已复制内容，可直接粘贴到目标会话');
          return true;
        }
      }
    } catch {
      // ignore fallback failure
    }
    setFeedback?.('error', '复制失败，请手动选中文本复制');
    return false;
  }

  const MERGE_DISPATCH_REASON_FEEDBACK = Object.freeze({
    already_merged: { tone: 'success', text: '该 PR 已在 GitHub 合并，已自动同步工单状态，无需重复合并' },
    merge_in_flight: { tone: 'success', text: '该 PR 的合并任务已在执行中，无需重复触发' },
    review_base_unavailable: { tone: 'warning', text: '暂时无法从 GitHub 确认目标分支基线，已自动排入重试队列，稍后将继续处理' },
    missing_independent_review_for_base: { tone: 'warning', text: '当前提交缺少对应最新基线的独立审校记录，已自动排入重审队列，审校通过后需重新确认' },
    missing_independent_review: { tone: 'warning', text: '当前提交缺少独立审校记录，请等待审校完成后再确认合并' },
    no_capable_merge_host: { tone: 'warning', text: '已批准 L3 合并，但当前暂无在线且具备合并权限的宿主机，宿主机恢复在线后可继续合并' },
    ci_in_flight: { tone: 'warning', text: '已批准 L3 合并，当前 PR 的 CI 检查仍在运行中，待 CI 通过后将继续合并' },
    stale_head: { tone: 'warning', text: 'PR 最新提交已变更，原审批 SHA 已失效，请刷新查看最新审校后再批准' },
    l3_approval_head_mismatch: { tone: 'warning', text: 'PR 最新提交与本次审批 SHA 不一致，请刷新查看最新审校后再批准' },
    merge_unconfirmed: { tone: 'warning', text: '上次合并结果尚未确认，系统正在核对 GitHub 合并状态，请稍后刷新查看' },
    merge_owner_unauthorized: { tone: 'error', text: '已批准 L3 合并，但当前会话缺少自动合并授权，请前往原会话处理' },
    merge_failed: { tone: 'error', text: '已批准 L3 合并，但上次自动合并失败，请前往原会话查看原因' },
    merge_hosts_exhausted: { tone: 'error', text: '已批准 L3 合并，但可用宿主机合并重试已耗尽，请前往原会话处理' },
    dispatch_failed: { tone: 'error', text: '已批准 L3 合并，但向宿主机派发合并指令失败，请前往原会话重试' },
    work_order_stopped: { tone: 'warning', text: '该工单已停止，未触发自动合并' },
    work_order_superseded: { tone: 'warning', text: '该工单已被后续工单替代，未触发自动合并' },
    work_order_active: { tone: 'warning', text: '该工单仍在执行中，暂未触发自动合并' },
    stage1_not_passed: { tone: 'warning', text: '当前交付尚未通过前置检查，暂未触发自动合并' },
    github_premerge_unverified: { tone: 'warning', text: '尚未确认该 PR 的 GitHub 合入前置检查，请稍后刷新查看' },
    invalid_pr_ready_evidence: { tone: 'error', text: '工单缺少完整的 PR 合入证据，请前往原会话核对' },
  });

  function formatMergeDispatchFeedback(mergeDispatch, workOrder, { isL3 = false } = {}) {
    const md = mergeDispatch && typeof mergeDispatch === 'object' ? mergeDispatch : null;
    if (md && md.dispatched === true) {
      return {
        tone: 'success',
        text: md.hostId
          ? `已批准 L3 合并，已自动派发宿主机（${md.hostId}）执行 PR 合并`
          : '已批准 L3 合并，已自动派发宿主机执行 PR 合并',
      };
    }
    if (workOrder?.mergeState?.status === 'awaiting_ado_completion') {
      return { tone: 'success', text: '已批准 ADO L3 合并，已自动路由继续完成合并' };
    }
    if (md && md.dispatched === false) {
      const reason = String(md.reason || '').trim().toLowerCase();
      const verificationStatus = String(md.verificationStatus || workOrder?.verificationStatus || '').trim().toLowerCase();
      if (reason === 'already_merged' || md.reconciledExternalMerge === true || verificationStatus === 'merged_externally') {
        return MERGE_DISPATCH_REASON_FEEDBACK.already_merged;
      }
      if (reason === 'stale_review_base' || reason === 'missing_independent_review_for_base') {
        const prefix = reason === 'stale_review_base'
          ? '目标分支已有新提交，原 L3 审校基线已过期；'
          : '当前提交缺少对应最新基线的独立审校记录；';
        if (md.reworkTriggered === true || verificationStatus === 'rejected' || verificationStatus === 'pending_delivery') {
          return {
            tone: 'warning',
            text: `${prefix}已自动核查最新 PR 状态并转入返工处理`,
          };
        }
        if (verificationStatus === 'needs_lead_triage' || verificationStatus === 'needs_lead_triage_incomplete' || verificationStatus === 'escalated') {
          return {
            tone: 'warning',
            text: `${prefix}自动重审未能直接启动，已转入异常排查队列，请稍后刷新查看或前往原会话处理`,
          };
        }
        if (md.reverificationTriggered === true || verificationStatus === 'verifying' || verificationStatus === 'preparing') {
          return {
            tone: 'warning',
            text: `${prefix}已自动重新发起基于最新基线的独立审校，审校通过后将重新生成 L3 合并确认`,
          };
        }
        return {
          tone: 'warning',
          text: `${prefix}已自动排入最新基线重审队列，审校通过后将重新生成 L3 合并确认`,
        };
      }
      if (MERGE_DISPATCH_REASON_FEEDBACK[reason]) {
        return MERGE_DISPATCH_REASON_FEEDBACK[reason];
      }
      return {
        tone: 'error',
        text: '已批准 L3 合并，但自动合并暂未派发，请前往原会话查看处理',
      };
    }
    if (isL3) return { tone: 'success', text: '已批准 L3 合并（SHA 校验通过）' };
    return { tone: 'success', text: '已批准放行' };
  }

  root.HumanDecisionsFilters = {
    CATEGORY_LABELS,
    describeWakeChip,
    canRetryDecisionWake,
    hasActionRowJump,
    formatMergeDispatchFeedback,
    isDecisionStale,
    decisionMatchesFilter,
    isBulkClosable,
    classifyDecisionType,
    isLowPriorityNoise,
    sortPendingDecisions,
    buildCopyableDecisionText,
    copyDecisionContent,
    renderFilterAndCleanupBar,
    executeBulkCleanup,
  };
}(typeof window !== 'undefined' ? window : globalThis));
