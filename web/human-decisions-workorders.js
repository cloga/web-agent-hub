(function initHumanDecisionsWorkOrders(root) {
  'use strict';

  const drafts = new Map();
  const idempotencyKeys = new Map();
  const recheckedVersions = new Set();

  function getDecisionId(decision) {
    return String(decision?.decisionId || decision?.id || '').trim();
  }

  function versionKey(decision) {
    const id = getDecisionId(decision);
    const t = decision?.actionTarget || {};
    return `${id}:${t.expectedUpdatedAt || decision?.updatedAt || ''}:${t.expectedDecisionVersion ?? 0}`;
  }

  function buildWorkOrderPrompt(decision, { recheck = false, continuation = null } = {}) {
    const target = decision?.actionTarget || {};
    const title = String(target.title || decision?.title || '原任务').replace(/\s+/g, ' ').trim();
    const roomId = String(target.roomId || decision?.sourceSessionId || '').trim();
    const workOrderId = String(target.workOrderId || decision?.workOrderId || '').trim();
    const repo = String(target.projectRepo || '').trim();
    return [
      recheck ? '我已在执行节点完成登录或配置，请安全重检并继续原任务，不要索取或输出凭据。'
        : continuation ? '请核对原任务的已有交付与中断原因，保留已有成果，并按以下返工意见新建续跑工单。'
          : '请核对原任务的已有交付与中断原因，保留已有成果，将剩余任务拆小后安全续跑。',
      `原任务：${title}`,
      repo && `仓库：${repo}`,
      roomId && workOrderId && `continuationOf: ${roomId}/${workOrderId}`,
      continuation?.note && `返工意见：${continuation.note}`,
      '沿用原任务验收标准与权限边界；先检查节点及当前状态，避免重复执行。',
    ].filter(Boolean).join('\n');
  }

  function getDraft(decisionId) {
    if (!drafts.has(decisionId)) drafts.set(decisionId, { open: false, note: '', continuation: null });
    return drafts.get(decisionId);
  }

  function getOrCreateKey(decisionId, workOrderId, action, note) {
    const existing = idempotencyKeys.get(decisionId);
    if (existing && existing.action === action && existing.note === note) return existing.key;
    const safeWo = String(workOrderId || 'wo').replace(/[^\w-]/g, '_').slice(0, 36);
    const tag = action === 'approve' ? 'app' : (action === 'reject_rework' ? 'rwk' : 'res');
    const rand = typeof root.crypto?.randomUUID === 'function'
      ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : String(Date.now());
    const key = `hd_${safeWo}_${tag}_${rand}`.slice(0, 80);
    idempotencyKeys.set(decisionId, { action, note, key });
    return key;
  }

  async function resolveWorkOrderDecision(decision, action, { note = '', isL3 = false } = {}, ctx) {
    const decisionId = getDecisionId(decision);
    const target = decision?.actionTarget;
    if (!decisionId || !target?.workOrderId || ctx.submittingIds.has(decisionId) || typeof root.fetch !== 'function') {
      return null;
    }
    const trimmedNote = String(note || '').trim();
    if (action === 'reject_rework' && !trimmedNote) {
      ctx.setFeedback('error', '请先填写具体返工意见');
      ctx.renderDrawer();
      return null;
    }
    ctx.submittingIds.add(decisionId);
    ctx.renderDrawer();
    const idempotencyKey = getOrCreateKey(decisionId, target.workOrderId, action, trimmedNote);
    const payload = {
      roomId: target.roomId,
      action,
      ...(action === 'approve' && (target.headSha || decision.headSha) ? { approvedHeadSha: target.headSha || decision.headSha } : {}),
      expectedUpdatedAt: target.expectedUpdatedAt,
      expectedDecisionVersion: target.expectedDecisionVersion,
      idempotencyKey,
      note: trimmedNote,
    };
    try {
      const { res, data } = await ctx.postJson(
        `/api/super-master/work-orders/${encodeURIComponent(target.workOrderId)}/decision`,
        payload,
      );
      if (!res || !res.ok || !data || data.ok === false) {
        if (res && res.status >= 400 && res.status < 500) idempotencyKeys.delete(decisionId);
        if (data?.continuation?.required === true) {
          getDraft(decisionId).continuation = { note: trimmedNote };
        }
        const fallbackErr = isL3 ? '提交 L3 工单决策失败，请稍后重试' : '提交工单决策失败，请稍后重试';
        ctx.setFeedback('error', (data && data.error) || fallbackErr);
        if (data?.workOrder) ctx.onWorkOrderUpdated?.(data.workOrder);
        await ctx.refresh({ silent: true });
        return null;
      }
      idempotencyKeys.delete(decisionId);
      drafts.delete(decisionId);
      if (data.workOrder) ctx.onWorkOrderUpdated?.(data.workOrder);
      if (action === 'approve') {
        const md = data.mergeDispatch && typeof data.mergeDispatch === 'object' ? data.mergeDispatch : null;
        if (md && md.dispatched === true) {
          ctx.setFeedback('success', md.hostId
            ? `已批准 L3 合并，已自动派发宿主机（${md.hostId}）执行 PR 合并`
            : '已批准 L3 合并，已自动派发宿主机执行 PR 合并');
        } else if (data.workOrder?.mergeState?.status === 'awaiting_ado_completion') {
          ctx.setFeedback('success', '已批准 ADO L3 合并，已自动路由继续完成合并');
        } else if (md && md.dispatched === false) {
          ctx.setFeedback('error', `已批准 L3 合并，但自动合并未派发（${md.reason || '无可用合并宿主机'}），请前往原会话处理`);
        } else if (isL3) {
          ctx.setFeedback('success', '已批准 L3 合并（SHA 校验通过）');
        } else {
          ctx.setFeedback('success', '已批准放行');
        }
      } else if (action === 'resolve') {
        ctx.setFeedback('success', '已关闭该待拍板工单');
      } else {
        ctx.setFeedback('success', '已退回工单修改');
      }
      await ctx.refresh({ silent: true });
      return data;
    } catch {
      ctx.setFeedback('error', isL3 ? '网络异常，提交 L3 工单决策失败' : '网络异常，提交工单决策失败，请重试');
      return null;
    } finally {
      ctx.submittingIds.delete(decisionId);
      ctx.renderDrawer();
    }
  }

  async function submitWorkOrderRecheck(decision, ctx) {
    const decisionId = getDecisionId(decision);
    const target = decision?.actionTarget;
    if (!decisionId || !target || ctx.submittingIds.has(decisionId)) return null;
    const prompt = buildWorkOrderPrompt(decision, { recheck: true });
    ctx.submittingIds.add(decisionId);
    ctx.renderDrawer();
    try {
      let info = null;
      if (typeof ctx.workOrderActions?.recheckWorkOrder === 'function') {
        info = await ctx.workOrderActions.recheckWorkOrder(target, prompt);
      } else if (typeof root.fetch === 'function') {
        const sid = String(target.recheckSessionId || target.roomId || decision.sourceSessionId || '').trim();
        if (!sid) throw new Error('未找到可用的重检会话');
        const safeId = String(target.workOrderId || decisionId).replace(/[^\w-]/g, '_').slice(0, 36);
        const clientItemId = `hd_recheck_${safeId}_${Date.now()}`.slice(0, 64);
        const { res, data } = await ctx.postJson(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
          prompt, deliveryMode: 'queue', executionMode: 'autopilot', clientItemId,
        });
        if (!res || !res.ok || data?.queued !== true) {
          throw new Error((data && data.error) || '未收到有效的重检提交回执，请重试。');
        }
        info = { sessionId: sid, sessionTitle: decision.sourceSessionTitle || 'Chief' };
      } else {
        throw new Error('当前环境不支持提交重检');
      }
      recheckedVersions.add(versionKey(decision));
      const dest = info?.sessionTitle ? `「${info.sessionTitle}」` : 'Chief';
      ctx.setFeedback('success', `已提交重检至${dest}（无需切回会话，后台正在核查并续跑）`);
      return info;
    } catch (err) {
      ctx.setFeedback('error', `重检提交失败：${err?.message || '请稍后重试'}`);
      return null;
    } finally {
      ctx.submittingIds.delete(decisionId);
      ctx.renderDrawer();
    }
  }

  async function submitWorkOrderChatRetry(decision, ctx, continuation = null) {
    const decisionId = getDecisionId(decision);
    const target = decision?.actionTarget;
    if (!decisionId || !target || ctx.submittingIds.has(decisionId)) return null;
    const prompt = buildWorkOrderPrompt(decision, { recheck: false, continuation });
    ctx.submittingIds.add(decisionId);
    ctx.renderDrawer();
    try {
      if (typeof ctx.workOrderActions?.chatRetryWorkOrder === 'function') {
        await ctx.workOrderActions.chatRetryWorkOrder(target, prompt);
        ctx.close();
        return true;
      }
      ctx.jumpToSourceSession(target.recheckSessionId || target.roomId || decision.sourceSessionId);
      return true;
    } catch (err) {
      ctx.setFeedback('error', `打开聊天重派失败：${err?.message || '请稍后重试'}`);
      return null;
    } finally {
      ctx.submittingIds.delete(decisionId);
      ctx.renderDrawer();
    }
  }

  function renderWorkOrderCardBody(decision, { makeNode, isSubmitting }) {
    const nodes = [];
    const brief = decision?.decisionBrief;
    if (brief && typeof brief === 'object') {
      const box = makeNode('div', 'hd-brief');
      const addLine = (label, text) => {
        if (!text) return;
        const p = makeNode('p', 'hd-brief-line');
        p.appendChild(makeNode('strong', '', label));
        p.appendChild(makeNode('span', '', String(text)));
        box.appendChild(p);
      };
      if (brief.whatHappened && String(brief.whatHappened).trim() !== String(decision.summary || '').trim()) {
        box.appendChild(makeNode('p', 'hd-brief-outcome', String(brief.whatHappened)));
      }
      addLine('卡在哪里：', brief.whyNeedYou);
      addLine('需要你做什么：', brief.whatToDo);
      if (box.childNodes.length > 0) nodes.push(box);
    }

    const decisionId = getDecisionId(decision);
    const draft = drafts.get(decisionId);
    if (decision?.status === 'pending' && draft?.open) {
      const wrap = makeNode('div', 'hd-rework-box');
      const input = makeNode('textarea', 'hd-rework-input');
      input.rows = 2;
      input.maxLength = 2000;
      input.value = draft.note;
      input.placeholder = '写一句具体返工意见（必填）';
      input.setAttribute('aria-label', '返工意见');
      input.setAttribute('data-hd-rework-input', decisionId);
      if (isSubmitting) input.disabled = true;
      input.addEventListener('input', () => { draft.note = input.value; });
      wrap.appendChild(input);
      nodes.push(wrap);
    }
    return nodes;
  }

  function renderWorkOrderActions(decision, ctx) {
    const target = decision?.actionTarget;
    if (!target) return null;
    const decisionId = getDecisionId(decision);
    const isSubmitting = ctx.submittingIds.has(decisionId);
    const actions = ctx.makeNode('div', 'hd-actions');

    if (target.kind === 'work_order_l3') {
      const options = Array.isArray(decision.options) ? decision.options.slice(0, 3) : [];
      const optClass = (opt) => (opt.style === 'primary' ? 'hd-btn hd-btn-primary' : (opt.style === 'danger' ? 'hd-btn hd-btn-danger' : 'hd-btn'));
      for (const opt of options) {
        if (!opt || !opt.id) continue;
        const action = opt.id === 'approve' ? 'approve' : 'reject_rework';
        actions.appendChild(ctx.createBtn({
          text: opt.label || String(opt.id),
          className: optClass(opt),
          disabled: isSubmitting,
          attrs: { 'data-option-id': opt.id },
          onClick: () => resolveWorkOrderDecision(decision, action, {
            isL3: true,
            note: action === 'reject_rework' ? '在待你拍板中退回修改' : '',
          }, ctx),
        }));
      }
      if (decision.sourceSessionId) {
        actions.appendChild(ctx.createBtn({
          text: '前往会话',
          disabled: isSubmitting,
          attrs: { 'data-action': 'jump-session' },
          onClick: () => ctx.jumpToSourceSession(decision.sourceSessionId, { turnId: decision.sourceTurnId }),
        }));
      }
      return actions.childNodes.length > 0 ? actions : null;
    }

    if (target.kind !== 'work_order_decision') return null;
    const kind = target.decisionKind || decision.decisionBrief?.decisionKind || 'manual_review';
    const draft = drafts.get(decisionId);
    const alreadyRechecked = recheckedVersions.has(versionKey(decision));

    if (target.canRecheck) {
      actions.appendChild(ctx.createBtn({
        text: alreadyRechecked ? '已提交重检（后台核查中）' : '我已完成登录，重检',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting || alreadyRechecked,
        attrs: { 'data-action': 'wo-recheck' },
        onClick: () => submitWorkOrderRecheck(decision, ctx),
      }));
    } else if (target.canChatRetry) {
      actions.appendChild(ctx.createBtn({
        text: kind === 'timeout_retry' ? '去聊天重派/拆单' : '去聊天重检续跑',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-chat-retry' },
        onClick: () => submitWorkOrderChatRetry(decision, ctx, null),
      }));
    } else if (kind === 'approval_or_choice') {
      if (target.canApprove) {
        actions.appendChild(ctx.createBtn({
          text: '批准放行',
          className: 'hd-btn hd-btn-primary',
          disabled: isSubmitting,
          attrs: { 'data-action': 'wo-approve' },
          onClick: () => resolveWorkOrderDecision(decision, 'approve', { note: '' }, ctx),
        }));
      }
      if (target.canRework && !draft?.open) {
        actions.appendChild(ctx.createBtn({
          text: '写意见调整',
          className: target.canApprove ? 'hd-btn' : 'hd-btn hd-btn-primary',
          disabled: isSubmitting,
          attrs: { 'data-action': 'wo-write-direction' },
          onClick: () => {
            getDraft(decisionId).open = true;
            ctx.renderDrawer();
            ctx.focusReworkInput?.(decisionId);
          },
        }));
      }
    } else if (target.canRework && !draft?.open) {
      actions.appendChild(ctx.createBtn({
        text: '写一句方向重做',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-write-direction' },
        onClick: () => {
          getDraft(decisionId).open = true;
          ctx.renderDrawer();
          ctx.focusReworkInput?.(decisionId);
        },
      }));
    }

    if (draft?.open) {
      actions.appendChild(ctx.createBtn({
        text: '提交返工意见',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-submit-rework' },
        onClick: () => resolveWorkOrderDecision(decision, 'reject_rework', { note: draft.note }, ctx),
      }));
      actions.appendChild(ctx.createBtn({
        text: '取消',
        className: 'hd-btn',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-cancel-rework' },
        onClick: () => {
          draft.open = false;
          ctx.renderDrawer();
        },
      }));
    }

    if (draft?.continuation) {
      actions.appendChild(ctx.createBtn({
        text: '发给 Chief 新建续跑单',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-continuation' },
        onClick: () => submitWorkOrderChatRetry(decision, ctx, draft.continuation),
      }));
    }

    if (target.canResolve) {
      const resolveLabel = kind === 'auth_or_credential'
        ? '暂不配置，忽略'
        : (['timeout_retry', 'approval_or_choice', 'host_offline'].includes(kind) ? '不再需要，关闭' : '放弃并关闭');
      actions.appendChild(ctx.createBtn({
        text: resolveLabel,
        className: 'hd-btn hd-btn-ghost',
        disabled: isSubmitting,
        attrs: { 'data-action': 'wo-resolve' },
        onClick: () => resolveWorkOrderDecision(decision, 'resolve', { note: '' }, ctx),
      }));
    }

    return actions.childNodes.length > 0 ? actions : null;
  }

  function createAppWorkOrderActions(deps = {}) {
    const {
      state: appState, els, api, serverQueue, isQueueSnapshot, isWritableSuperMasterSession,
      getCurrentSuperMasterSession, isRoomSession, isReadonlyWatchSession, selectSession,
      closeSuperMasterLedgerModal, saveDraft, autoResizePrompt, syncComposerActionButtons,
      upsertSuperMasterWorkOrder, refreshProjectLedger,
    } = deps;
    const findWritable = (target) => {
      const sessions = Array.isArray(appState?.sessions) ? appState.sessions : [];
      const isLive = (item) => Boolean(item && !item.archivedAt && !item.nextSessionId && !item.rolloverTargetId && !item.hidden && !isReadonlyWatchSession?.(item));
      for (const sid of [target?.recheckSessionId, target?.roomId].filter(Boolean)) {
        const s = sessions.find((item) => item && item.sessionId === sid);
        if (s && isLive(s) && (isWritableSuperMasterSession?.(s) || s.sessionRole === 'project_coordinator' || isRoomSession?.(s))) return s;
      }
      if (target?.projectId) {
        return sessions.find((item) => item?.sessionRole === 'project_coordinator'
          && item.projectId === target.projectId && isLive(item)) || null;
      }
      if (target?.recheckSessionId) {
        const knownRecheck = sessions.find((item) => item && item.sessionId === target.recheckSessionId);
        if (!knownRecheck) return null;
      }
      return getCurrentSuperMasterSession?.() || null;
    };
    return {
      recheckWorkOrder: async (target, prompt) => {
        const session = findWritable(target);
        const sessionId = session?.sessionId || target?.recheckSessionId || target?.roomId || '';
        if (!sessionId) throw new Error('未找到可用的 Chief / 项目会话，请先打开该会话后重试。');
        const snapshot = await serverQueue.append(sessionId, {
          prompt, deliveryMode: 'queue', executionMode: appState?.executionMode || appState?.defaultExecutionMode || 'autopilot',
        }, async (payload) => {
          const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/turns`, {
            method: 'POST', body: JSON.stringify(payload),
          });
          const acceptedSid = result?.phaseChange?.sessionId || sessionId;
          if (result?.queued !== true || (typeof isQueueSnapshot === 'function' && !isQueueSnapshot(result, acceptedSid))) {
            throw new Error('未收到有效的重检提交回执，请重试。');
          }
          return result;
        });
        const acceptedSid = snapshot?.phaseChange?.sessionId || sessionId;
        serverQueue.accept(snapshot, acceptedSid);
        return { sessionId: acceptedSid, sessionTitle: session?.title || (session?.isSuperMaster ? 'Chief' : '原会话') };
      },
      chatRetryWorkOrder: async (target, prompt) => {
        const session = findWritable(target);
        const sessionId = session?.sessionId || target?.recheckSessionId || target?.roomId || '';
        if (!sessionId) throw new Error('未找到可用的 Chief / 项目会话，请先打开该会话后重试。');
        closeSuperMasterLedgerModal?.({ restoreFocus: false });
        await selectSession(sessionId);
        if (appState?.activeSessionId !== sessionId || !els?.promptInput) return;
        const existing = els.promptInput.value;
        els.promptInput.value = existing.trim() ? `${existing}\n\n${prompt}` : prompt;
        saveDraft?.(sessionId, els.promptInput.value);
        autoResizePrompt?.();
        syncComposerActionButtons?.();
        els.promptInput.focus();
      },
      onWorkOrderUpdated: (workOrder) => {
        if (!workOrder?.roomId || !workOrder?.workOrderId) return;
        if (workOrder.projectId) refreshProjectLedger?.();
        else upsertSuperMasterWorkOrder?.(workOrder.roomId, workOrder);
      },
    };
  }

  function reset() {
    drafts.clear();
    idempotencyKeys.clear();
    recheckedVersions.clear();
  }

  root.HumanDecisionsWorkOrders = {
    reset,
    createAppWorkOrderActions,
    buildWorkOrderPrompt,
    renderWorkOrderCardBody,
    renderWorkOrderActions,
    resolveWorkOrderDecision,
    submitWorkOrderRecheck,
    submitWorkOrderChatRetry,
  };
})(typeof window !== 'undefined' ? window : globalThis);
