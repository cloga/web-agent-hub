(function initHumanDecisionsWorkOrders(root) {
  'use strict';

  const drafts = new Map();
  const idempotencyKeys = new Map();
  const recheckedVersions = new Set();
  const continuedVersions = new Set();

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
    const kind = target.decisionKind || decision?.decisionBrief?.decisionKind || '';
    const title = String(target.title || decision?.title || '原任务').replace(/\s+/g, ' ').trim();
    const roomId = String(target.roomId || decision?.sourceSessionId || '').trim();
    const workOrderId = String(target.workOrderId || decision?.workOrderId || '').trim();
    const repo = String(target.projectRepo || '').trim();
    const leadIn = recheck
      ? '我已在执行节点完成登录或配置，请安全重检并继续原任务，不要索取或输出凭据。'
      : continuation
        ? '请核对原任务的已有交付与中断原因，保留已有成果，并按以下返工意见新建续跑工单。'
        : kind === 'host_offline'
          ? '请先核查原执行节点及同类在线节点状态，保留已有成果，安全续跑未完成部分。'
          : '请核对原任务的已有交付与中断原因，保留已有成果，将剩余任务拆小后安全续跑。';
    return [
      leadIn,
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
        if (action === 'resolve' && res?.status === 409 && data?.code === 'DECISION_NOT_REQUIRED') {
          drafts.delete(decisionId);
          ctx.setFeedback('warning', '该工单已无需拍板（可能已被后续工单替代或已完结），已刷新列表');
          if (data?.workOrder) ctx.onWorkOrderUpdated?.(data.workOrder);
          await ctx.refresh({ silent: true });
          return null;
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
      const feedback = (type, text) => ctx.setFeedback(type, text, data.dispatchedSessions);
      if (action === 'approve') {
        const md = data.mergeDispatch && typeof data.mergeDispatch === 'object' ? data.mergeDispatch : null;
        const formatter = root.HumanDecisionsFilters?.formatMergeDispatchFeedback;
        if (typeof formatter === 'function') {
          const fb = formatter(md, data.workOrder, { isL3 });
          feedback(fb.tone, fb.text);
        } else if (md && md.dispatched === true) {
          feedback('success', md.hostId
            ? `已批准 L3 合并，已自动派发宿主机（${md.hostId}）执行 PR 合并`
            : '已批准 L3 合并，已自动派发宿主机执行 PR 合并');
        } else if (data.workOrder?.mergeState?.status === 'awaiting_ado_completion') {
          feedback('success', '已批准 ADO L3 合并，已自动路由继续完成合并');
        } else if (md && md.dispatched === false) {
          feedback('warning', '已批准 L3 合并，但自动合并暂未派发，请前往原会话查看处理');
        } else if (isL3) {
          feedback('success', '已批准 L3 合并（SHA 校验通过）');
        } else {
          feedback('success', '已批准放行');
        }
      } else if (action === 'resolve') {
        feedback('success', '已关闭该待拍板工单');
      } else {
        feedback('success', '已退回工单修改');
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

  async function submitWorkOrderQueuedAction(decision, ctx, { recheck = false } = {}) {
    const decisionId = getDecisionId(decision);
    const target = decision?.actionTarget;
    if (!decisionId || !target || ctx.submittingIds.has(decisionId)) return null;
    const prompt = buildWorkOrderPrompt(decision, { recheck });
    const label = recheck ? '重检' : '继续';
    ctx.submittingIds.add(decisionId);
    ctx.renderDrawer();
    try {
      let info = null;
      const queueFn = recheck
        ? ctx.workOrderActions?.recheckWorkOrder
        : (ctx.workOrderActions?.continueWorkOrder || ctx.workOrderActions?.recheckWorkOrder);
      if (typeof queueFn === 'function') {
        info = await queueFn(target, prompt);
      } else if (typeof root.fetch === 'function') {
        const sid = String(target.recheckSessionId || target.roomId || decision.sourceSessionId || '').trim();
        if (!sid) throw new Error(`未找到可用的${label}会话`);
        const safeId = String(target.workOrderId || decisionId).replace(/[^\w-]/g, '_').slice(0, 36);
        const clientItemId = `hd_${recheck ? 'recheck' : 'cont'}_${safeId}_${Date.now()}`.slice(0, 64);
        const { res, data } = await ctx.postJson(`/api/sessions/${encodeURIComponent(sid)}/turns`, {
          prompt, deliveryMode: 'queue', executionMode: 'autopilot', clientItemId,
        });
        if (!res || !res.ok || data?.queued !== true) {
          throw new Error((data && data.error) || `未收到有效的${label}提交回执，请重试。`);
        }
        info = { sessionId: data?.phaseChange?.sessionId || sid, sessionTitle: decision.sourceSessionTitle || 'Chief' };
      } else {
        throw new Error(`当前环境不支持提交${label}`);
      }
      (recheck ? recheckedVersions : continuedVersions).add(versionKey(decision));
      const dest = info?.sessionTitle ? `「${info.sessionTitle}」` : 'Chief';
      ctx.setFeedback('success', `已提交${label}至${dest}（无需切回会话，后台正在核查并续跑）`);
      return info;
    } catch (err) {
      ctx.setFeedback('error', `${label}提交失败：${err?.message || '请稍后重试'}`);
      return null;
    } finally {
      ctx.submittingIds.delete(decisionId);
      ctx.renderDrawer();
    }
  }

  const submitWorkOrderRecheck = (decision, ctx) => submitWorkOrderQueuedAction(decision, ctx, { recheck: true });
  const submitWorkOrderContinue = (decision, ctx) => submitWorkOrderQueuedAction(decision, ctx, { recheck: false });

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

  function formatDecisionTimestamp(isoString, { status = 'pending', nowMs = Date.now() } = {}) {
    const raw = String(isoString || '').trim();
    if (!raw) return null;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    const shortDate = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const fullDate = `${d.getFullYear()}-${shortDate}`;
    const diffMs = Math.max(0, Number(nowMs) - ms);
    const mins = Math.floor(diffMs / 60_000);
    const hours = Math.floor(diffMs / 3_600_000);
    const days = Math.floor(diffMs / 86_400_000);
    const isStale = status === 'pending' && diffMs >= 86_400_000;
    let text;
    if (mins < 1) text = '刚刚';
    else if (mins < 60) text = `${mins}分钟前`;
    else if (hours < 24) text = `${hours}小时前`;
    else text = isStale ? `较早 · ${days}天前 · ${shortDate}` : `${days}天前 · ${shortDate}`;
    return { text, title: fullDate, isStale };
  }

  function renderCardHeader(decision, { makeNode, nowMs = Date.now() } = {}) {
    if (!decision || typeof makeNode !== 'function') return null;
    const status = decision.status || 'pending';
    const rawRepo = String(decision.projectRepo || decision.actionTarget?.projectRepo || '').trim();
    const shortRepo = rawRepo ? rawRepo.replace(/^dev\.azure\.com\//i, '').replace(/%20/g, ' ') : '';
    const hostLabel = String(decision.targetHostLabel || '').trim();
    const sessionTitle = String(decision.sourceSessionTitle || '').trim();
    const parts = [];
    if (shortRepo) parts.push(shortRepo);
    if (hostLabel && hostLabel !== shortRepo) parts.push(hostLabel);
    if (parts.length === 0 && sessionTitle) parts.push(sessionTitle);
    const tsIso = status !== 'pending'
      ? (decision.resolvedAt || decision.updatedAt || decision.createdAt)
      : (decision.updatedAt || decision.createdAt);
    const ts = formatDecisionTimestamp(tsIso, { status, nowMs });
    if (parts.length === 0 && !ts) return null;
    const head = makeNode('div', 'hd-card-head');
    if (parts.length > 0) {
      const ctxEl = makeNode('span', 'hd-card-context', parts.join(' · '));
      ctxEl.setAttribute('title', parts.join(' · '));
      head.appendChild(ctxEl);
    }
    if (ts) {
      const timeEl = makeNode('span', ts.isStale ? 'hd-card-time is-stale' : 'hd-card-time', ts.text);
      timeEl.setAttribute('title', ts.title);
      head.appendChild(timeEl);
    }
    return head;
  }

  function isSafeHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\/[^\s]+$/i.test(url.trim());
  }

  function humanizeBriefText(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    if (/EXECUTION_MODE_ESCALATION_BLOCKED|LEAD_TRIAGE_HANDBACK_SCOPE_DENIED/i.test(text)) {
      return '原任务以只读模式派发，无法执行宿主机本机命令；安全门禁不允许在原单上自动提权。如需继续，请关闭后以「允许执行」模式新开单；不再需要直接关闭即可。';
    }
    if (/hub_unified_premerge|pr_ready/i.test(text) && /(?:禁止修改|运维|宿主机|Host\s+Ops|只读)/i.test(text)) {
      return '该运维/只读任务无需修改代码或提 PR，但旧工单误套用了代码 PR 验收门禁，直接关闭即可。';
    }
    return text.replace(/\bhub_unified_premerge\b/g, 'PR 合前审校门禁').replace(/\bpr_ready\b/g, 'PR 交付凭证');
  }

  function shouldPreferCloseAction(decision) {
    if (!decision || decision.category === 'l3_merge') return false;
    if (Number.isSafeInteger(Number(decision.relatedMergedPr?.prNumber)) && Number(decision.relatedMergedPr.prNumber) > 0) return true;
    const tags = Array.isArray(decision.titleTags) ? decision.titleTags : [];
    const isNonCode = tags.some((t) => /^(?:Host Ops|Readonly Audit)$/i.test(String(t || '')))
      || /^\[(?:Host Ops|Readonly Audit)\]/i.test(String(decision.title || ''));
    const reason = `${decision.decisionBrief?.whyNeedYou || ''} ${(decision.evidenceLines || []).join(' ')}`;
    if (/EXECUTION_MODE_ESCALATION_BLOCKED/i.test(reason)) return true;
    return isNonCode && /hub_unified_premerge|pr_ready|未被持久化|未落盘|内存缓冲|物理.{0,8}(?:离线|不可达)|证据缺口/i.test(reason);
  }

  function renderWorkOrderCardBody(decision, { makeNode, isSubmitting }) {
    const nodes = [];
    const merged = decision?.relatedMergedPr;
    if (merged && Number.isSafeInteger(Number(merged.prNumber)) && Number(merged.prNumber) > 0) {
      const hint = makeNode('div', 'hd-merged-hint');
      const issuePart = Number.isSafeInteger(Number(merged.issueNumber)) && Number(merged.issueNumber) > 0
        ? `同 Issue #${merged.issueNumber} ` : '同任务 ';
      hint.appendChild(makeNode('span', '', `${issuePart}已有已合入交付 `));
      if (isSafeHttpsUrl(merged.prUrl)) {
        const link = makeNode('a', 'hd-merged-hint-link', `PR #${merged.prNumber}`);
        link.setAttribute('href', merged.prUrl.trim());
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        hint.appendChild(link);
      } else {
        hint.appendChild(makeNode('strong', '', `PR #${merged.prNumber}`));
      }
      hint.appendChild(makeNode('span', '', '，可能已完结，建议核对后直接关闭。'));
      nodes.push(hint);
    }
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
      addLine('卡在哪里：', humanizeBriefText(brief.whyNeedYou));
      addLine('需要你做什么：', humanizeBriefText(brief.whatToDo));
      if (box.childNodes.length > 0) nodes.push(box);
    }

    const evLines = Array.isArray(decision?.evidenceLines) ? decision.evidenceLines.filter((s) => typeof s === 'string' && s.trim()).slice(0, 4) : [];
    if (evLines.length > 0) {
      const details = makeNode('details', 'hd-evidence');
      details.appendChild(makeNode('summary', 'hd-evidence-summary', `查看完整报错与验收证据（${evLines.length}）`));
      const ul = makeNode('ul', 'hd-evidence-list');
      for (const line of evLines) ul.appendChild(makeNode('li', '', line));
      details.appendChild(ul);
      nodes.push(details);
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
        const hasOpts = actions.childNodes.length > 0;
        actions.appendChild(ctx.createBtn({
          text: hasOpts ? '前往会话' : '前往会话处理',
          className: hasOpts ? 'hd-btn' : 'hd-btn hd-btn-primary',
          disabled: isSubmitting,
          attrs: { 'data-action': 'jump-session' },
          onClick: () => ctx.jumpToSourceSession(decision.sourceSessionId, {
            turnId: decision.sourceTurnId,
            messageId: decision.sourceMessageId,
            workOrderId: decision.workOrderId,
          }),
        }));
      }
      if (target.canResolve) {
        actions.appendChild(ctx.createBtn({
          text: '忽略',
          className: 'hd-btn hd-btn-ghost',
          disabled: isSubmitting,
          attrs: { 'data-action': 'wo-resolve' },
          onClick: () => resolveWorkOrderDecision(decision, 'resolve', { note: '', isL3: true }, ctx),
        }));
      }
      return actions.childNodes.length > 0 ? actions : null;
    }

    if (target.kind !== 'work_order_decision') return null;
    const kind = target.decisionKind || decision.decisionBrief?.decisionKind || 'manual_review';
    const draft = drafts.get(decisionId);
    const verKey = versionKey(decision);
    const alreadyRechecked = recheckedVersions.has(verKey);
    const alreadyContinued = continuedVersions.has(verKey);
    const showContinue = target.canContinue !== undefined ? Boolean(target.canContinue) : Boolean(target.canChatRetry);
    const preferClose = shouldPreferCloseAction(decision) && Boolean(target.canResolve) && !draft?.open;

    if (target.canRecheck) {
      actions.appendChild(ctx.createBtn({
        text: alreadyRechecked ? '已提交重检（后台核查中）' : '我已完成登录，重检',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting || alreadyRechecked,
        attrs: { 'data-action': 'wo-recheck' },
        onClick: () => submitWorkOrderRecheck(decision, ctx),
      }));
    } else if (showContinue || target.canChatRetry) {
      if (showContinue) {
        actions.appendChild(ctx.createBtn({
          text: alreadyContinued ? '已提交继续（后台推进中）' : '一键继续',
          className: preferClose ? 'hd-btn' : 'hd-btn hd-btn-primary',
          disabled: isSubmitting || alreadyContinued,
          attrs: { 'data-action': 'wo-continue' },
          onClick: () => submitWorkOrderContinue(decision, ctx),
        }));
      }
      if (target.canChatRetry) {
        actions.appendChild(ctx.createBtn({
          text: kind === 'timeout_retry' ? '去聊天重派/拆单' : '去聊天重检续跑',
          className: (showContinue || preferClose) ? 'hd-btn' : 'hd-btn hd-btn-primary',
          disabled: isSubmitting,
          attrs: { 'data-action': 'wo-chat-retry' },
          onClick: () => submitWorkOrderChatRetry(decision, ctx, null),
        }));
      }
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
          className: (target.canApprove || preferClose) ? 'hd-btn' : 'hd-btn hd-btn-primary',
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
        className: preferClose ? 'hd-btn' : 'hd-btn hd-btn-primary',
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

    if (actions.childNodes.length === 0 && decision.sourceSessionId) {
      actions.appendChild(ctx.createBtn({
        text: '前往会话处理',
        className: 'hd-btn hd-btn-primary',
        disabled: isSubmitting,
        attrs: { 'data-action': 'jump-session' },
        onClick: () => ctx.jumpToSourceSession(decision.sourceSessionId, {
          turnId: decision.sourceTurnId,
          messageId: decision.sourceMessageId,
          workOrderId: decision.workOrderId,
        }),
      }));
    }

    if (target.canResolve) {
      const resolveLabel = preferClose
        ? (decision?.relatedMergedPr?.prNumber ? '确认已完结并关闭' : '确认结论并关闭')
        : (kind === 'auth_or_credential' ? '暂不配置，忽略' : '忽略并关闭');
      actions.appendChild(ctx.createBtn({
        text: resolveLabel,
        className: preferClose ? 'hd-btn hd-btn-primary' : 'hd-btn hd-btn-ghost',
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
      closeSuperMasterLedgerModal, openSuperMasterLedgerModal, openWorkOrderDetail, saveDraft,
      autoResizePrompt, syncComposerActionButtons, upsertSuperMasterWorkOrder, refreshProjectLedger,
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
    const queueCoordinatorTurn = async (target, prompt, actionLabel) => {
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
          throw new Error(`未收到有效的${actionLabel}提交回执，请重试。`);
        }
        return result;
      });
      const acceptedSid = snapshot?.phaseChange?.sessionId || sessionId;
      serverQueue.accept(snapshot, acceptedSid);
      return { sessionId: acceptedSid, sessionTitle: session?.title || (session?.isSuperMaster ? 'Chief' : '原会话') };
    };
    return {
      recheckWorkOrder: (target, prompt) => queueCoordinatorTurn(target, prompt, '重检'),
      continueWorkOrder: (target, prompt) => queueCoordinatorTurn(target, prompt, '继续'),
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
      openWorkOrderDetail: async (workOrderId, decision = null) => {
        const wid = String(workOrderId || '').trim();
        if (!wid) return;
        const srcSid = String(decision?.sourceSessionId || decision?.actionTarget?.roomId || '').trim();
        const sessions = Array.isArray(appState?.sessions) ? appState.sessions : [];
        const srcSession = srcSid ? sessions.find((s) => s && s.sessionId === srcSid) : null;
        if (srcSession && isRoomSession?.(srcSession) && typeof openWorkOrderDetail === 'function') {
          if (appState?.activeSessionId !== srcSid && typeof selectSession === 'function') {
            await selectSession(srcSid);
          }
          openWorkOrderDetail(wid);
          return;
        }
        if (typeof openSuperMasterLedgerModal === 'function') {
          openSuperMasterLedgerModal(wid);
        } else if (typeof openWorkOrderDetail === 'function') {
          openWorkOrderDetail(wid);
        }
      },
    };
  }

  function findPendingScrollTarget(container, { workOrderId = '', messageId = '', turnId = '' } = {}) {
    if (!container || typeof container.querySelectorAll !== 'function') return null;
    if (workOrderId) {
      for (const r of container.querySelectorAll('.dispatch-notice-row[data-work-order-id]')) {
        if (r.dataset?.workOrderId === workOrderId) return r;
      }
    }
    if (messageId) {
      for (const r of container.querySelectorAll('.msg-row[data-message-id], .dispatch-notice-row[data-message-id]')) {
        if (r.dataset?.messageId === messageId) return r;
      }
    }
    if (turnId) {
      for (const r of container.querySelectorAll('.msg-row.assistant[data-turn-id]')) {
        if (r.dataset?.turnId === turnId) return r;
      }
      for (const r of container.querySelectorAll('.msg-row[data-turn-id], .dispatch-notice-row[data-turn-id]')) {
        if (r.dataset?.turnId === turnId) return r;
      }
    }
    return null;
  }

  function createAppNavigator(deps = {}) {
    const {
      state: appState, els, embedMode = false, loadSessions, loadEarlierMessages, selectSession, toggleSidebar,
      closeAdminModal, closeSuperMasterLedgerModal, maybeScrollToPendingTurn, setSessionLoading, renderMessages,
      showTurnRailPreview, formatSyncNetworkError,
    } = deps;
    if (!appState || typeof selectSession !== 'function') return () => {};
    let jumpSeq = 0;
    return async (sessionId, { turnId = '', messageId = '', workOrderId = '' } = {}) => {
      const sid = String(sessionId || '').trim();
      if (!sid) return;
      const seq = ++jumpSeq;
      const targetTurnId = String(turnId || '').trim();
      const targetMsgId = String(messageId || '').trim();
      const targetWoId = String(workOrderId || '').trim();
      const hasAnchor = Boolean(targetWoId || targetMsgId || targetTurnId);
      const prevSessionId = appState.activeSessionId || '';
      const prevMessages = Array.isArray(appState.messages) ? appState.messages.slice() : [];
      const wasSameSession = prevSessionId === sid;
      const deviceWs = typeof document !== 'undefined' ? document.getElementById('device-workspace-view') : null;
      const integrationsWs = typeof document !== 'undefined' ? document.getElementById('integrations-view') : null;
      const hadOverlay = Boolean(appState.gameRoom?.active || (wasSameSession && appState.roomActiveTab === 'workorders')
        || (deviceWs && !deviceWs.classList.contains('hidden'))
        || (integrationsWs && !integrationsWs.classList.contains('hidden'))
        || (els?.smLedgerModal && !els.smLedgerModal.classList.contains('hidden'))
        || (els?.adminModal && !els.adminModal.classList.contains('hidden')));
      toggleSidebar?.(false);
      closeSuperMasterLedgerModal?.({ restoreFocus: false });
      if (els?.adminModal && !els.adminModal.classList.contains('hidden')) {
        if (typeof closeAdminModal === 'function') closeAdminModal();
        else els.adminModal.classList.add('hidden');
      }
      if (wasSameSession && appState.roomActiveTab === 'workorders') {
        appState.roomActiveTab = 'discussion';
        appState.activeWorkOrderId = '';
      }
      try {
        if (!embedMode && typeof loadSessions === 'function' && !appState.sessions?.some((s) => s.sessionId === sid)) {
          await loadSessions('', { skipAutoSelect: true }).catch(() => {});
          if (seq !== jumpSeq || (appState.activeSessionId || '') !== prevSessionId) return;
        }
        appState.pendingScrollWorkOrderId = '';
        appState.pendingScrollMessageId = '';
        appState.pendingScrollTurnId = '';
        await selectSession(sid);
        if (seq !== jumpSeq || (appState.activeSessionId || '') !== sid) return;
        appState.pendingScrollWorkOrderId = targetWoId;
        appState.pendingScrollMessageId = targetMsgId;
        appState.pendingScrollTurnId = targetTurnId;
        let scrolledToTarget = Boolean(hasAnchor && maybeScrollToPendingTurn?.());
        if (hasAnchor && !scrolledToTarget && typeof loadEarlierMessages === 'function') {
          for (let pageStep = 0; pageStep < 5 && !scrolledToTarget; pageStep += 1) {
            const paging = appState.messagePaging;
            const beforeLen = Array.isArray(appState.messages) ? appState.messages.length : 0;
            const beforeCursor = paging?.nextBeforeCursor || null;
            const beforeHasMore = Boolean(paging?.hasMore);
            if (paging && !beforeHasMore && !beforeCursor && !paging.earlierPhaseId) break;
            appState.pendingScrollWorkOrderId = '';
            appState.pendingScrollMessageId = '';
            appState.pendingScrollTurnId = '';
            await loadEarlierMessages();
            if (seq !== jumpSeq || (appState.activeSessionId || '') !== sid) return;
            appState.pendingScrollWorkOrderId = targetWoId;
            appState.pendingScrollMessageId = targetMsgId;
            appState.pendingScrollTurnId = targetTurnId;
            scrolledToTarget = Boolean(maybeScrollToPendingTurn?.());
            if (scrolledToTarget) break;
            const afterLen = Array.isArray(appState.messages) ? appState.messages.length : 0;
            const afterCursor = appState.messagePaging?.nextBeforeCursor || null;
            const afterHasMore = Boolean(appState.messagePaging?.hasMore);
            if (afterLen === beforeLen && afterCursor === beforeCursor && afterHasMore === beforeHasMore) break;
          }
        }
        if (hasAnchor && !scrolledToTarget) {
          appState.pendingScrollWorkOrderId = '';
          appState.pendingScrollMessageId = '';
          appState.pendingScrollTurnId = '';
          showTurnRailPreview?.('已进入原会话', '未在最近历史中找到该消息，可向上翻阅更早记录', 3500);
        } else if (wasSameSession && !hadOverlay && !scrolledToTarget) {
          const current = appState.sessions?.find((s) => s.sessionId === sid);
          showTurnRailPreview?.('已在原会话', current?.title || '当前已处于该会话', 2500);
        }
      } catch (err) {
        if (targetWoId && appState.pendingScrollWorkOrderId === targetWoId) appState.pendingScrollWorkOrderId = '';
        if (targetMsgId && appState.pendingScrollMessageId === targetMsgId) appState.pendingScrollMessageId = '';
        if (targetTurnId && appState.pendingScrollTurnId === targetTurnId) appState.pendingScrollTurnId = '';
        if (seq !== jumpSeq) return;
        const activeNow = appState.activeSessionId || '';
        if (activeNow && activeNow !== sid && activeNow !== prevSessionId) return;
        setSessionLoading?.(false);
        const restorePrev = () => {
          if (prevMessages.length && (!appState.messages || appState.messages.length === 0)) appState.messages = prevMessages;
          setSessionLoading?.(false);
          renderMessages?.();
        };
        if (activeNow === sid) {
          if (prevSessionId && prevSessionId !== sid) {
            await selectSession(prevSessionId).catch(() => {
              if ((appState.activeSessionId || '') === prevSessionId) restorePrev();
            });
            if (seq !== jumpSeq || (appState.activeSessionId || '') !== prevSessionId) return;
          } else {
            if (!prevSessionId) { appState.activeSessionId = null; globalThis.__hubActiveSessionId = ''; }
            restorePrev();
          }
        }
        const msg = typeof formatSyncNetworkError === 'function'
          ? formatSyncNetworkError(err, '原会话可能已删除或无权访问。')
          : (err?.message || '原会话可能已删除或无权访问。');
        showTurnRailPreview?.('无法跳回原会话', msg, 5000, { tone: 'error' });
      }
    };
  }

  function reset() {
    drafts.clear();
    idempotencyKeys.clear();
    recheckedVersions.clear();
    continuedVersions.clear();
  }

  root.HumanDecisionsWorkOrders = {
    reset,
    formatDecisionTimestamp,
    renderCardHeader,
    findPendingScrollTarget,
    createAppNavigator,
    createAppWorkOrderActions,
    buildWorkOrderPrompt,
    renderWorkOrderCardBody,
    renderWorkOrderActions,
    resolveWorkOrderDecision,
    submitWorkOrderRecheck,
    submitWorkOrderChatRetry,
  };
})(typeof window !== 'undefined' ? window : globalThis);
