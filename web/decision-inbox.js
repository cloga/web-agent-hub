(function (root) {
  'use strict';

  const TABS = [
    ['needs_decision', '待你拍板', 'needsDecision'],
    ['in_flight', '自动推进中', 'inFlight'],
    ['completed_digest', '静默验收摘要', 'completedDigest'],
  ];
  const COMMITMENT_STATUS = { proposed: '待确认', open: '跟进中', deferred: '暂缓', completed: '已验收', cancelled: '已取消' };
  const COMMITMENT_ACTION = { confirm: '确认', link: '关联工单', complete: '凭证销项', cancel: '取消', defer: '暂缓', resume: '恢复' };
  const STATUS = {
    running: '执行中', queued: '排队中', preparing: '准备中', retrying: '重试中',
    pending_verification: '待并行验收', verifying: '并行验收中', reworking: '自动返工中',
    pending_delivery: '返工执行中', verified: '验收通过', escalated: '需要拍板',
    rejected: '验收驳回', completed: '已交付 · 未验收', blocked: '执行阻塞', failed: '执行失败',
    stopped: '已停止', cancelled: '已取消', timed_out: '执行超时', offline: '节点离线',
  };

  const MACHINE_TEXT = /(?:\b(?:legacy_sm_verify_|sm_verify_|wo_)[\w-]*|\b[a-f0-9]{7,64}\b|工单验收驳回|工单终态与交付核查|attempt\s*\d|\\n)/i;
  const RELEASE_STAGES = [
    ['merged', '合并', { confirmed: '已合并', not_applicable: '不适用', pending: '待合并', unconfirmed: '未确认' }],
    ['deployed', '部署', { confirmed: '已部署', not_applicable: '不适用', pending: '待部署', unconfirmed: '未确认' }],
    ['hostUpdated', '宿主更新', { confirmed: '已更新', not_applicable: '无需更新', pending: '待更新', unconfirmed: '未确认' }],
  ];
  const VALID_RELEASE_STATUSES = new Set(['confirmed', 'not_applicable', 'pending', 'unconfirmed']);

  function releaseStagesFor(order) {
    const source = (order && (order.releaseStatus || order.releaseEvidence || order.deliveryEvidence)) || {};
    return RELEASE_STAGES.map(([key, title, labels]) => {
      const entry = source[key] && typeof source[key] === 'object' ? source[key] : {};
      const status = VALID_RELEASE_STATUSES.has(entry.status) ? entry.status : 'unconfirmed';
      const detailParts = [];
      if (status === 'confirmed') {
        if (key === 'merged' && Number.isSafeInteger(Number(entry.prNumber)) && Number(entry.prNumber) > 0) {
          detailParts.push(`PR #${Number(entry.prNumber)}`);
        }
        const version = String(entry.version || entry.manifestVersion || entry.hostVersion || '').trim();
        if (/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
          detailParts.push(`v${version.replace(/^v/, '')}`);
        }
        const sha = String(entry.sha || entry.commit || entry.manifestCommit || '').trim();
        if (/^[0-9a-f]{7,64}$/i.test(sha)) {
          detailParts.push(sha.slice(0, 7));
        }
      }
      const suffix = detailParts.length ? ` (${detailParts.join(' · ')})` : '';
      return { key, status, label: `${title}：${labels[status]}${suffix}` };
    });
  }
  const BRIEFS = {
    timeout_retry: ['执行中断 · 待重派', '执行已中断，交付情况仍需重新核对。', '这次执行无法直接自动续跑，需要你决定拆小重派还是取消。', '建议：去聊天带上原任务重派或拆单；不再需要则关闭。', 'chat_retry'],
    auth_or_credential: ['需你登录/给凭据', '执行遇到了登录或凭据门槛，暂时无法继续。', '登录、双重验证或提供新凭据必须由你本人完成。', '建议：在对应节点完成登录或安全配置后点「我已完成登录，重检」；不要在聊天中发送凭据。', 'recheck'],
    approval_or_choice: ['需你选方案/审批', '任务已停在需要你确认的审批或方案选择处。', '这一步涉及你的授权或方向选择，不能由执行者代你决定。', '建议：确认授权范围后批准，或写一句意见调整；不再需要则关闭。', 'approve'],
    circuit_breaker: ['2次验收未过', '任务已连续两次未通过验收，自动返工已暂停。', '继续原样重试可能反复失败，需要你给出新的方向或决定放弃。', '建议：写一句具体方向重做，或放弃并关闭。', 'reject_rework'],
    host_offline: ['节点失联', '执行节点暂时无法连接，任务无法继续。', '平台无法代你恢复这台设备的网络或运行状态。', '建议：恢复节点在线后去聊天重检续跑；不再需要则关闭。', 'chat_retry'],
    manual_review: ['自愈已尽 · 待定方向', '任务在现有权限内尝试恢复后仍未完成。', '自动恢复路径已用尽，需要你决定下一步方向。', '建议：写一句具体方向重做，或放弃并关闭。', 'reject_rework'],
  };

  function briefFor(order) {
    const category = order.escalationMeta?.blockerCategory;
    const reworkBlocked = order.verificationStatus === 'escalated'
      && (order.escalationMeta?.reworkFailed === true
        || (order.verificationAlertPending === true && Number(order.verificationAttempts) < 2));
    const kind = order.pendingHumanApproval || ['l3_human_approval', 'cost_or_cloud_resource', 'product_or_safety_policy'].includes(category) ? 'approval_or_choice'
      : ['interactive_auth', 'new_secret_or_credential'].includes(category) ? 'auth_or_credential'
        : category === 'host_offline_unreachable' ? 'host_offline'
          : reworkBlocked ? 'timeout_retry'
            : category === 'autonomy_budget_exhausted' || (order.verificationStatus === 'escalated' && order.verificationAttempts >= 2) ? 'circuit_breaker'
              : category === 'self_heal_exhausted' ? 'manual_review'
                : ['failed', 'blocked', 'timed_out', 'error'].includes(order.status) ? 'timeout_retry' : 'manual_review';
    const provided = order.decisionBrief;
    if (provided && BRIEFS[provided.decisionKind]
      && ['badgeLabel', 'whatHappened', 'whyNeedYou', 'whatToDo', 'recommendedAction'].every((field) => (
        typeof provided[field] === 'string' && provided[field].trim() && !MACHINE_TEXT.test(provided[field])
      ))) return provided;
    let [badgeLabel, whatHappened, whyNeedYou, whatToDo, action] = BRIEFS[kind];
    if (kind === 'timeout_retry' && /timed?\s*out|timeout|超时|2400s/i.test(`${order.status} ${order.error || ''}`)) {
      badgeLabel = '执行超时 · 待重派';
      whatHappened = '执行因超时中断，已有交付仍需重新核对。';
    }
    if (kind === 'timeout_retry' && reworkBlocked) {
      whatHappened = '自动返工无法启动，执行已中断，已有交付仍需重新核对。';
    }
    if (kind === 'approval_or_choice' && !order.pendingHumanApproval) {
      whatToDo = '建议：写一句意见明确方案或授权范围；不再需要则关闭。';
    }
    return {
      decisionKind: kind, badgeLabel, whatHappened, whyNeedYou, whatToDo,
      recommendedAction: kind === 'approval_or_choice' && !order.pendingHumanApproval ? 'reject_rework' : action,
    };
  }

  function inboxOrders(orders) {
    return orders.filter((order) => !/^(?:legacy_sm_verify_|sm_verify_)/.test(order.workOrderId || '')
      && order.recoveredFromSession !== true).map((order) => {
      const active = ['running', 'queued', 'preparing', 'retrying'].includes(order.status)
        || order.verificationReworkPending
        || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus);
      if (!active && (order.humanResolvedAt || order.autoArchivedReason)) return { ...order, bucket: 'completed_digest' };
      if (order.triageState === 'needs_lead_triage' && !order.pendingHumanApproval && !order.stoppedAt
        && !order.supersededBy && !['verified', 'stopped'].includes(order.verificationStatus)) {
        return { ...order, bucket: 'in_flight' };
      }
      return order;
    });
  }

  function countsFor(input) {
    const orders = inboxOrders(input);
    const counts = { needsDecision: 0, inFlight: 0, completedDigest: 0, total: orders.length };
    for (const order of orders) {
      const tab = TABS.find(([key]) => key === order.bucket);
      if (tab) counts[tab[2]]++;
    }
    return counts;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  class DecisionInbox {
    constructor({ tabs, list, api, onUpdate, refresh, navigate, stop, chatRetry, onBulkSettled = () => {},
      confirm = (message) => root.confirm(message), getMemberId = () => '', sourceUrl, focusOrder }) {
      Object.assign(this, { tabs, list, api, onUpdate, refresh, navigate, stop, chatRetry, onBulkSettled, confirm, getMemberId, sourceUrl, focusOrder });
      this.selected = '';
      this.orders = [];
      this.drafts = new Map();
      this.pending = new Set();
      this.requests = new Map();
      this.messages = new Map();
      this.expanded = new Set();
      this.previousNeeds = 0;
    }

    render(orders, { focusWorkOrderId = '' } = {}) {
      orders = inboxOrders(orders);
      this.orders = orders;
      for (const order of orders) {
        const pending = order.pendingHumanDecision;
        if (pending && pending.requestedByMemberId === this.getMemberId()) {
          const { requestedByMemberId, ...payload } = pending;
          const key = `${order.roomId}:${order.workOrderId}`;
          if (!this.requests.has(key)) this.requests.set(key, payload);
          if (!this.drafts.has(key)) this.drafts.set(key, { note: pending.note, rework: true });
        }
      }
      const counts = countsFor(orders);
      if (!this.selected || (counts.needsDecision > 0 && this.previousNeeds === 0)) {
        this.selected = counts.needsDecision ? 'needs_decision' : counts.inFlight ? 'in_flight' : 'completed_digest';
      }
      this.previousNeeds = counts.needsDecision;
      if (focusWorkOrderId) {
        this.selected = orders.find((order) => order.workOrderId === focusWorkOrderId)?.bucket || this.selected;
      }
      const focused = document.activeElement;
      const focusKey = focused?.dataset?.inboxInput;
      const selection = focusKey ? [focused.selectionStart, focused.selectionEnd] : null;
      this.tabs.textContent = '';
      const tabs = this.sourceUrl ? [...TABS, ['commitments', '待跟进']] : TABS;
      tabs.forEach(([key, label, countKey], index) => {
        const button = element('button', `sm-ledger-filter-btn inbox-tab is-${key}`);
        button.type = 'button';
        button.id = `inbox-tab-${key}`;
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(this.selected === key));
        button.setAttribute('aria-controls', this.list.id);
        button.tabIndex = this.selected === key ? 0 : -1;
        if (this.selected === key) button.classList.add('is-active');
        button.append(element('span', 'inbox-tab-label', label));
        if (countKey) button.append(element('span', 'inbox-count', String(counts[countKey])));
        if (key === 'commitments') {
          this.commitmentBadge = element('span', 'sm-ledger-item-meta');
          button.append(this.commitmentBadge);
          this.renderCommitmentBadge();
        }
        const select = (tab) => {
          this.selected = tab;
          if (tab === 'commitments') this.loadCommitments();
          else this.render(this.orders);
        };
        button.addEventListener('click', () => select(key));
        button.addEventListener('keydown', (event) => {
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
            : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
          if (next < 0) return;
          event.preventDefault();
          select(tabs[next][0]);
          this.tabs.children[next].focus();
        });
        this.tabs.append(button);
      });
      this.list.setAttribute('aria-labelledby', `inbox-tab-${this.selected}`);
      this.list.textContent = '';
      if (this.selected === 'commitments') return this.renderCommitments();
      const visible = orders.filter((order) => order.bucket === this.selected).sort((a, b) => (
        Number(Boolean(a.humanAckAt)) - Number(Boolean(b.humanAckAt))
        || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      ));
      if (this.bulkPending || this.bulkRequestKey || counts.needsDecision >= 2 || visible.some((order) => order.autoArchivedReason)) {
        const cleanup = element('div', 'inbox-cleanup');
        const button = element('button', 'btn-secondary inbox-cleanup-button', '批量清理历史项');
        button.type = 'button'; button.dataset.bulkResolve = 'stale'; button.disabled = Boolean(this.bulkPending);
        button.addEventListener('click', () => this.bulkResolve());
        cleanup.append(button, element('span', 'sm-ledger-item-meta', '仅清理过期或已被新单接替的历史记录'));
        this.list.append(cleanup);
      }
      if (this.bulkMessage) {
        const message = element('p', 'inbox-feedback', this.bulkMessage);
        message.setAttribute('role', 'status'); this.list.append(message);
      }
      for (const order of visible) this.list.append(this.card(order));
      if (!visible.length) this.list.append(element('p', 'mcp-settings-empty', '此栏暂无工单。'));
      if (focusKey) {
        const input = [...this.list.querySelectorAll('[data-inbox-input]')].find((node) => node.dataset.inboxInput === focusKey);
        if (input) { input.focus(); input.setSelectionRange(...selection); }
      }
    }

    renderCommitmentBadge() {
      if (!this.commitmentBadge) return;
      const summary = this.commitmentSummaryRequest?.memberId === this.getMemberId() ? this.commitmentSummary : null;
      const count = (bucket) => `${bucket.count}${bucket.limited ? '+' : ''}`;
      this.commitmentBadge.textContent = !summary ? '' : summary.unavailable ? '摘要未加载'
        : `未派 ${count(summary.unlinked)} · 到期 ${count(summary.due)}`;
      this.commitmentBadge.hidden = !summary;
    }

    async loadCommitmentSummary() {
      const request = { memberId: this.getMemberId() };
      this.commitmentSummaryRequest = request;
      this.commitmentSummary = null;
      this.renderCommitmentBadge();
      const current = () => this.commitmentSummaryRequest === request && this.getMemberId() === request.memberId;
      try {
        const { summary } = await this.api('/api/super-master/commitments?view=summary');
        if (current()) this.commitmentSummary = summary;
      } catch {
        if (current()) this.commitmentSummary = { unavailable: true };
      }
      if (current()) this.renderCommitmentBadge();
    }

    async loadCommitments({ after = '', history = this.commitmentHistory || false } = {}) {
      const request = { memberId: this.getMemberId() };
      this.commitmentRequest = request;
      this.commitmentHistory = history;
      this.commitmentPage = null;
      this.commitmentError = '';
      this.render(this.orders);
      try {
        const query = new URLSearchParams({ after, history: history ? '1' : '0' });
        const data = await this.api(`/api/super-master/commitments?${query}`);
        if (this.commitmentRequest === request && this.getMemberId() === request.memberId) this.commitmentPage = data;
      } catch (error) {
        if (this.commitmentRequest === request && this.getMemberId() === request.memberId) {
          this.commitmentError = error.message || '无法读取待跟进。';
        }
      }
      if (this.commitmentRequest === request && this.selected === 'commitments') this.render(this.orders);
    }

    commitmentButton(label, action) {
      const button = element('button', 'btn-secondary commitment-action', label);
      button.type = 'button';
      button.addEventListener('click', action);
      return button;
    }

    renderCommitments() {
      const page = this.commitmentRequest?.memberId === this.getMemberId() ? this.commitmentPage : null;
      const toolbar = element('div', 'commitment-actions');
      toolbar.append(this.commitmentButton('刷新待跟进', () => Promise.all([this.loadCommitments(), this.loadCommitmentSummary()])),
        this.commitmentButton(this.commitmentHistory ? '仅看未完成' : '含历史记录',
          () => this.loadCommitments({ history: !this.commitmentHistory })));
      this.list.append(toolbar);
      const status = element('p', 'sm-ledger-item-meta', this.commitmentError || (!page ? '正在读取待跟进…'
        : page.items.length ? '' : '本页暂无可查看的事项。可从 Super Master 的原消息标记。'));
      status.setAttribute('role', this.commitmentError ? 'alert' : 'status');
      if (status.textContent) this.list.append(status);
      if (!page) return;
      const items = [...page.items].sort((a, b) => Number(b.due) - Number(a.due) || b.updatedAt.localeCompare(a.updatedAt));
      for (const item of items) {
        const card = element('article', 'sm-ledger-item inbox-card commitment-card');
        card.setAttribute('role', 'listitem');
        card.append(element('h4', 'sm-ledger-item-title', item.title),
          element('p', 'sm-ledger-item-meta', `${COMMITMENT_STATUS[item.status]}${item.due ? ' · 到期核对' : ''} · ${item.project} · ${item.updatedAt.slice(0, 10)}`),
          element('p', 'sm-ledger-item-text', `下一步：${item.nextAction}${item.assignee ? ` · 负责人：${item.assignee}` : ''}`),
          element('p', 'sm-ledger-item-meta', `${item.id}${item.checkDate ? ` · 核对日期：${item.checkDate}` : ''}`));
        if (item.checkCondition) card.append(element('p', 'sm-ledger-item-text', `核对条件：${item.checkCondition}`));
        if (item.reason && ['deferred', 'cancelled'].includes(item.status)) card.append(element('p', 'sm-ledger-item-text', `理由：${item.reason}`));
        const acceptance = element('details');
        acceptance.append(element('summary', '', '验收条件与凭据'));
        item.acceptance.forEach((value, i) => {
          const criterion = element('p', 'sm-ledger-item-text', value);
          if (item.evidence?.[i]) {
            const evidence = element('a', 'commitment-action', '查看凭据');
            evidence.href = item.evidence[i];
            evidence.target = '_blank';
            evidence.rel = 'noopener noreferrer';
            criterion.append(' · ', evidence);
          }

          acceptance.append(criterion);
        });
        card.append(acceptance);
        const actions = element('div', 'commitment-actions');
        const source = element('a', 'commitment-action', '原消息');
        source.href = this.sourceUrl(item.source);
        actions.append(source);
        if (item.workOrder) {
          actions.append(this.commitmentButton('查看工单', () => this.focusOrder(item.workOrder.workOrderId)));
          card.append(element('p', 'sm-ledger-item-meta', `${item.workOrder.workOrderId} · ${STATUS[item.orderStatus] || item.orderStatus}`
            + (item.followup ? ` · 工单跟进：${item.followup.status}` : ' · 未设置工单自动跟进')));
          if (item.followup?.nextGoal) card.append(element('p', 'sm-ledger-item-text', `工单下一步：${item.followup.nextGoal}`));
        }
        if (['open', 'proposed', 'deferred'].includes(item.status)) {
          const edit = (action, label, fields = []) => actions.append(this.commitmentButton(label, () =>
            this.commitmentForm(label, fields, (values) => this.patchCommitment(item, action, values))));
          if (item.status === 'proposed') edit('confirm', '确认跟进');
          else {
            if (!item.workOrder && this.orders.length) edit('link', '关联已有工单', [['order', '选择已有工单', '', true,
              this.orders.map((order) => [JSON.stringify([order.roomId, order.workOrderId]), order.title || order.workOrderId])]]);
            if (item.status === 'deferred') edit('resume', '恢复跟进');
            else edit('defer', '暂缓', [['reason', '理由'], ['checkCondition', '核对条件', '', false], ['checkDate', '核对日期', '', false]]);
            edit('complete', '凭证销项', item.acceptance.map((criterion, index) => [`e${index}`, `凭据链接（HTTPS）：${criterion}`]));
          }
          edit('cancel', '取消事项', [['reason', '取消理由']]);
        }
        const history = element('details');
        history.append(element('summary', '', '变更记录'));
        const events = element('div');
        history.append(events);
        history.addEventListener('toggle', () => {
          if (history.open) this.loadCommitmentHistory(item.id, events);
        });
        card.append(actions, history);
        this.list.append(card);
      }
      if (page.next) this.list.append(this.commitmentButton('下一页', () => this.loadCommitments({ after: page.next })));
    }

    async loadCommitmentHistory(id, target, after = '') {
      const request = this.commitmentRequest;
      target.textContent = '正在读取变更记录…';
      try {
        const data = await this.api(`/api/super-master/commitments/${encodeURIComponent(id)}?after=${encodeURIComponent(after)}`);
        if (this.commitmentRequest !== request || request?.memberId !== this.getMemberId()) return;
        target.textContent = '';
        for (const event of data.events) {
          target.append(element('p', 'sm-ledger-item-text', [event.at.slice(0, 10), COMMITMENT_ACTION[event.action],
            event.reason, event.checkCondition, event.checkDate].filter(Boolean).join(' · ')));
        }
        if (!data.events.length) target.textContent = '尚无状态变更。';
        if (data.next) target.append(this.commitmentButton('更多变更', () => this.loadCommitmentHistory(id, target, data.next)));
      } catch (error) {
        if (this.commitmentRequest !== request || request?.memberId !== this.getMemberId()) return;
        const message = element('p', 'inbox-feedback', error.message || '无法读取变更记录。');
        message.setAttribute('role', 'alert');
        target.replaceChildren(message);
      }
    }

    clearCommitments() {
      this.commitmentRequest = this.commitmentPage = null;
      this.commitmentSummaryRequest = this.commitmentSummary = null;
      this.renderCommitmentBadge();
      this.commitmentError = '';
      if (this.selected === 'commitments') this.list.textContent = '';
    }

    async patchCommitment(item, action, values) {
      let payload = values;
      if (action === 'link') {
        const [roomId, workOrderId] = JSON.parse(values.order);
        payload = { roomId, workOrderId };
      } else if (action === 'complete') payload = { evidence: item.acceptance.map((_, i) => values[`e${i}`]) };
      await this.api(`/api/super-master/commitments/${encodeURIComponent(item.id)}`, {
        method: 'PATCH', body: JSON.stringify({ action, ...payload }),
      });
      await Promise.all([this.loadCommitments(), this.loadCommitmentSummary()]);
    }

    markCommitment({ sessionId, messageId, title }, onSaved) {
      this.commitmentForm('从消息登记待跟进', [
        ['title', '事项', title, true, null, 120], ['project', '项目', '', true, null, 120],
        ['nextAction', '下一步'], ['assignee', '负责人（可选）', '', false, null, 100],
        ['checkCondition', '依赖或核对条件（可选）', '', false, null, 240],
        ['checkDate', '核对日期（可选）', '', false], ['acceptance', '验收条件（每行一条）', '', true, null, 1200],
      ], async ({ acceptance, ...values }) => {
        const data = new TextEncoder().encode(JSON.stringify([values, acceptance.split('\n').map((line) => line.trim()).filter(Boolean)]));
        const hash = new Uint8Array(await root.crypto.subtle.digest('SHA-256', data));
        const itemKey = `member-${Array.from(hash.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        const saved = await this.api('/api/super-master/commitments', {
          method: 'POST', body: JSON.stringify({ ...values, itemKey, superMasterSessionId: sessionId,
            sourceMessageId: messageId, acceptance: acceptance.split('\n').map((line) => line.trim()).filter(Boolean) }),
        });
        if (!saved.item?.id) throw new Error('未收到登记凭证，请重试。');
        onSaved(saved.item.id);
      });
    }

    commitmentForm(title, fields, submit) {
      const dialog = element('dialog', 'commitment-dialog');
      const form = element('form', 'commitment-form');
      const heading = element('h3', '', title);
      heading.id = 'commitment-form-title';
      dialog.setAttribute('aria-labelledby', heading.id);
      form.append(heading);
      const inputs = new Map();
      for (const [key, label, initial = '', required = true, options, maxLength = 320] of fields) {
        const field = element('label', '', label);
        const input = element(options ? 'select' : key === 'acceptance' ? 'textarea' : 'input');
        if (options) for (const [value, name] of options) {
          const option = element('option', '', name);
          option.value = value;
          input.append(option);
        }
        else {
          if (key === 'checkDate') input.type = 'date';
          input.value = initial;
          input.maxLength = maxLength;
        }
        input.required = required;
        inputs.set(key, input);
        field.append(input);
        form.append(field);
      }
      const feedback = element('p', 'inbox-feedback');
      feedback.setAttribute('role', 'alert');
      const actions = element('div', 'commitment-actions');
      const cancel = this.commitmentButton('返回', () => dialog.close());
      const save = element('button', 'btn-primary commitment-action', '确认');
      save.type = 'submit';
      actions.append(cancel, save);
      form.append(feedback, actions);
      dialog.append(form);
      dialog.addEventListener('close', () => dialog.remove(), { once: true });
      dialog.addEventListener('cancel', (event) => { if (save.disabled) event.preventDefault(); });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (save.disabled) return;
        feedback.textContent = '';
        save.disabled = cancel.disabled = true;
        try {
          await submit(Object.fromEntries([...inputs].map(([key, input]) => [key, input.value.trim()])));
          dialog.close();
        } catch (error) {
          feedback.textContent = error.message || '未保存，请重试。';
        } finally {
          save.disabled = cancel.disabled = false;
        }
      });
      document.body.append(dialog);
      dialog.showModal();
    }

    card(order) {
      const key = `${order.roomId}:${order.workOrderId}`;
      const card = element('article', `sm-ledger-item inbox-card is-${order.bucket}`);
      card.dataset.ledgerWoId = order.workOrderId;
      card.setAttribute('role', 'listitem');
      card.setAttribute('aria-busy', String(this.pending.has(key)));
      const head = element('div', 'sm-ledger-item-head');
      const brief = briefFor(order);
      const safeTitle = String(order.title || '').replace(/\b(?:wo_|sm_verify_|legacy_sm_verify_)[\w-]*|\b[a-f0-9]{7,64}\b/gi, '').trim();
      head.append(element('h4', 'sm-ledger-item-title', safeTitle || '待处理任务'));
      const triaging = order.bucket === 'in_flight' && order.triageState === 'needs_lead_triage';
      const label = triaging ? '自治排障中' : order.bucket === 'needs_decision' ? brief.badgeLabel
        : order.humanResolvedAt ? '人工归档 · 非自动验收'
          : order.autoArchivedReason === 'superseded' || order.supersededByWorkOrderId || order.supersededBy ? '已由新任务接替'
            : order.autoArchivedReason === 'stale' ? '历史异常（已过期）'
              : order.verificationStatus === 'escalated'
                ? order.bucket === 'completed_digest' ? '已归档' : STATUS[order.status] || '系统自动推进中'
                : STATUS[order.verificationStatus] || STATUS[order.status] || order.status;
      head.append(element('span', triaging ? 'sm-ledger-pill inbox-triage-badge' : 'sm-ledger-pill', label));
      card.append(head);
      card.append(element('p', 'sm-ledger-item-meta', [
        order.projectRepo || order.roomTitle || '独立工作区',
        `节点：${order.targetDisplayName || order.targetHostId || '—'}`,
        this.elapsed(order),
      ].filter(Boolean).join(' · ')));
      const hasReleaseInput = Boolean(order.releaseStatus || order.releaseEvidence || order.deliveryEvidence);
      const showReleaseBoundary = hasReleaseInput
        || order.bucket === 'completed_digest'
        || order.status === 'completed'
        || order.verificationStatus === 'verified';
      if (showReleaseBoundary) {
        const releaseRow = element('div', 'inbox-release-status');
        releaseRow.setAttribute('aria-label', '发布状态边界');
        for (const stage of releaseStagesFor(order)) {
          const pill = element('span', `inbox-release-pill is-${stage.status}`, stage.label);
          pill.dataset.releaseStage = stage.key;
          releaseRow.append(pill);
        }
        card.append(releaseRow);
      }
      if (order.bucket === 'needs_decision') {
        const block = element('dl', 'inbox-brief');
        for (const [label, field] of [['发生了什么', 'whatHappened'], ['为何需你拍板', 'whyNeedYou'], ['建议操作', 'whatToDo']]) {
          block.append(element('dt', '', label), element('dd', '', brief[field]));
        }
        card.append(block);
      }
      if (order.humanAckAt) card.append(element('span', 'sm-ledger-item-meta', `已阅${order.humanAckNote ? `：${order.humanAckNote}` : ''}`));
      if (order.humanApprovedAt) card.append(element('span', 'sm-ledger-item-meta', '已记录人类批准；不替代验收或执行审批门禁。'));
      if (order.humanResolvedAt) card.append(element('p', 'sm-ledger-item-meta', order.resolutionNote || '人类已标记解决'));
      const anchors = element('div', 'inbox-anchors');
      const text = `${order.verificationEvidence || ''}\n${order.summary || ''}`;
      const urls = [...new Set(text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|commit\/[a-f0-9]{7,40}|actions\/runs\/\d+)/gi) || [])].slice(0, 4);
      if (order.headSha && /^[\w.-]+\/[\w.-]+$/.test(order.projectRepo || '') && /^[a-f0-9]{7,40}$/i.test(order.headSha)) {
        urls.unshift(`https://github.com/${order.projectRepo}/commit/${order.headSha}`);
      }
      for (const url of new Set(urls)) {
        const link = element('a', '', url.includes('/pull/') ? `PR #${url.split('/').at(-1)}` : url.includes('/commit/') ? `Commit ${url.split('/').at(-1).slice(0, 7)}` : 'CI 记录');
        link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        anchors.append(link);
      }
      const details = element('details', 'sm-ledger-quote-details is-evidence');
      details.open = this.expanded.has(key);
      details.addEventListener('toggle', () => {
        if (details.open) this.expanded.add(key); else this.expanded.delete(key);
      });
      details.append(element('summary', 'inbox-evidence-summary', '查看技术详情 / 验收原文'));
      const section = (title, text) => {
        if (!text) return;
        details.append(element('h5', 'inbox-evidence-heading', title),
          element('pre', 'inbox-evidence', String(text).replace(/(?:\\r?\\n)/g, '\n')));
      };
      section('错误信息', order.error);
      section('验收结论', order.verificationEvidence);
      section('验收历史', (order.verificationHistory || []).map((entry, index) => (
        `第 ${index + 1} 次 · ${STATUS[entry.verdict] || entry.verdict || entry.status || '验收记录'}\n${entry.evidence || entry.reason || ''}`
      )).join('\n\n'));
      section('交付摘要', order.summary);
      section('验收标准（DoD）', (order.acceptanceCriteria || []).map((item, index) => (
        `${index + 1}. ${typeof item === 'string' ? item : item.text || item.description || item.title || '待核对'}`
      )).join('\n'));
      section('阻塞核查', order.escalationMeta?.whyNotSelfHealable);
      section('已检查的控制面', (order.escalationMeta?.checkedControlPlanes || []).map((plane) => `已查 ${plane}`).join('\n'));
      section('任务记录', [
        `任务：${order.workOrderId}`, order.headSha && `交付 Commit：${order.headSha}`,
        order.verifiedAt && `验收时间：${order.verifiedAt}`,
        order.supersededByWorkOrderId && `接替任务：${order.supersededByWorkOrderId}`,
        order.humanApprovedAt && `人工批准时间：${order.humanApprovedAt}`,
        order.approvedHeadSha && `批准 Commit：${order.approvedHeadSha}`,
      ].filter(Boolean).join('\n'));
      if (anchors.children.length) details.append(element('h5', 'inbox-evidence-heading', 'PR / Commit / CI 链接'), anchors);
      const retryPayload = this.requests.get(key);
      if (retryPayload) {
        const recovery = element('div', 'inbox-recovery');
        recovery.append(element('p', 'sm-ledger-item-meta', '上次操作仍待确认，可安全重试原请求；不会新建重复返工。'));
        const retry = element('button', 'btn-secondary', '重试原决策');
        retry.type = 'button'; retry.disabled = this.pending.has(key);
        retry.dataset.decisionRetry = key;
        retry.addEventListener('click', () => {
          this.drafts.set(key, { note: retryPayload.note, rework: retryPayload.action === 'reject_rework' });
          this.decide(order, retryPayload.action);
        });
        recovery.append(retry); card.append(recovery);
      } else if (order.pendingHumanDecision) {
        card.append(element('p', 'sm-ledger-item-meta', '返工提交待恢复，请原操作成员打开看板重试原决策。'));
      }
      if (order.bucket === 'needs_decision') {
        const draft = this.drafts.get(key) || { note: '', rework: false };
        this.drafts.set(key, draft);
        const note = element('textarea', 'inbox-note');
        note.rows = 2; note.maxLength = 2000; note.value = draft.note;
        note.placeholder = draft.rework ? '写一句具体返工意见（必填）' : '简短备注（可选）';
        note.setAttribute('aria-label', '决策备注或返工意见');
        note.dataset.inboxInput = key;
        note.addEventListener('input', () => { draft.note = note.value; });
        note.disabled = this.pending.has(key);
        if (draft.rework) card.append(note);
        const actions = element('div', 'sm-ledger-item-actions inbox-actions');
        const add = (action, label) => {
          const button = element('button', action === 'approve' || action === 'reject_rework' ? 'btn-primary' : 'btn-ghost-sm', label);
          button.type = 'button'; button.dataset.decisionAction = action;
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => this.decide(order, action));
          actions.append(button);
        };
        const direction = (label) => {
          const button = element('button', 'btn-primary', label);
          button.type = 'button'; button.dataset.decisionAction = 'write_direction';
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => {
            draft.rework = true;
            this.render(this.orders);
            [...this.list.querySelectorAll('textarea')].find((input) => input.dataset.inboxInput === key)?.focus();
          });
          actions.append(button);
        };
        if (['timeout_retry', 'host_offline'].includes(brief.decisionKind)) {
          const button = element('button', 'btn-primary', brief.decisionKind === 'timeout_retry' ? '去聊天重派/拆单' : '去聊天重检续跑');
          button.type = 'button'; button.dataset.decisionAction = 'chat_retry';
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => this.prepareRetry(order));
          actions.append(button);
        } else if (brief.decisionKind === 'auth_or_credential') {
          const button = element('button', 'btn-primary', '我已完成登录，重检');
          button.type = 'button'; button.dataset.decisionAction = 'recheck';
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => this.prepareRetry(order, true));
          actions.append(button);
        } else if (brief.decisionKind === 'approval_or_choice') {
          if (order.pendingHumanApproval) add('approve', '批准放行');
          if (!draft.rework) direction('写意见调整');
        } else if (!draft.rework) direction('写一句方向重做');
        if (draft.rework) add('reject_rework', '提交返工意见');
        add('resolve', brief.decisionKind === 'auth_or_credential' ? '暂不配置，忽略'
          : ['timeout_retry', 'approval_or_choice', 'host_offline'].includes(brief.decisionKind) ? '不再需要，关闭' : '放弃并关闭');
        card.append(actions);
      }
      const navigation = element('div', 'sm-ledger-item-actions');
      const nav = (label, callback) => {
        const button = element('button', 'btn-ghost-sm', label);
        button.type = 'button';
        button.addEventListener('click', async () => {
          button.disabled = true;
          try { await callback(); } catch (error) {
            this.messages.set(key, error.message || '操作失败，请重试');
            this.render(this.orders);
          } finally { button.disabled = false; }
        });
        navigation.append(button);
      };
      if (order.targetSessionId) nav('打开执行会话', () => this.navigate(order.targetSessionId));
      if (order.ownerKind !== 'super_master' && order.roomTitle) nav('跳转项目群', () => this.navigate(order.roomId, true));
      if (['running', 'queued', 'retrying'].includes(order.status)) nav('急停', () => this.stop(order));
      card.append(navigation);
      card.append(details);
      if (this.messages.has(key)) {
        const message = element('p', 'inbox-feedback', this.messages.get(key));
        message.setAttribute('role', 'status');
        card.append(message);
      }
      return card;
    }

    async prepareRetry(order, recheck = false) {
      const key = `${order.roomId}:${order.workOrderId}`;
      if (this.pending.has(key)) return;
      this.pending.add(key); this.render(this.orders);
      try {
        if (typeof this.chatRetry !== 'function') throw new Error('暂时无法打开 Super Master，请刷新页面后重试。');
        const title = String(order.title || '原任务').replace(/\s+/g, ' ');
        const prompt = [
          recheck ? '我已在执行节点完成登录或配置，请安全重检并继续原任务，不要索取或输出凭据。'
            : '请核对原任务的已有交付与中断原因，保留已有成果，将剩余任务拆小后安全续跑。',
          `原任务：${title}`,
          order.projectRepo && `仓库：${order.projectRepo}`,
          `continuationOf: ${order.roomId}/${order.workOrderId}`,
          '沿用原任务验收标准与权限边界；先检查节点及当前状态，避免重复执行。',
        ].filter(Boolean).join('\n');
        await this.chatRetry(order, prompt);
      } catch (error) {
        this.messages.set(key, error.message || '打开聊天失败，请重试。');
      } finally {
        this.pending.delete(key); this.render(this.orders);
      }
    }

    async bulkResolve() {
      if (this.bulkPending) return;
      if (!this.confirm('确定批量关闭历史项？仅归档已过期的旧异常或已由新任务接替的终态记录；不会关闭执行中、登录待办或待审批任务，也不会标记验收通过。')) return;
      this.bulkRequestKey ||= `bulk_${crypto.randomUUID()}`;
      this.bulkPending = true; this.bulkMessage = '正在清理历史项…'; this.render(this.orders);
      try {
        const result = await this.api('/api/super-master/work-orders/bulk-resolve', {
          method: 'POST', timeoutMs: 45000,
          body: JSON.stringify({ scope: 'stale', note: '用户从任务看板批量关闭历史项', idempotencyKey: this.bulkRequestKey }),
        });
        if (!Array.isArray(result?.workOrders) || !Number.isSafeInteger(result.resolvedCount) || result.resolvedCount < 0
          || !Number.isSafeInteger(result.remainingCount) || result.remainingCount < 0) {
          throw new Error('Invalid bulk cleanup response');
        }
        for (const order of result.workOrders) this.onUpdate(order);
        this.bulkMessage = `已关闭 ${result.resolvedCount} 条历史项；当前决策任务不受影响。`;
        if (result.alreadyResolvedCount) this.bulkMessage += ` 另有 ${result.alreadyResolvedCount} 条已归档。`;
        if (result.remainingCount) this.bulkMessage += ` 还有 ${result.remainingCount} 条历史项，可再次清理。`;
        if (result.syncPending) this.bulkMessage += ' 实时同步延迟，其他页面可能稍后才看到更新。';
        this.bulkRequestKey = '';
      } catch (error) {
        const count = Number.isSafeInteger(error.data?.resolvedCount) && error.data.resolvedCount > 0
          ? `本次已关闭 ${error.data.resolvedCount} 条。` : '';
        const needsNewConfirmation = error.status === 403 || error.status === 409;
        if (needsNewConfirmation) this.bulkRequestKey = '';
        const reason = error.code === 'TIMEOUT' ? '请求超时，服务端可能仍在处理'
          : error.status === 403 ? '部分记录已不可访问'
          : error.status === 409 ? '部分记录状态已变化，需要重新核对'
          : '暂时无法确认服务端结果';
        const next = needsNewConfirmation ? '请核对台账后重新确认清理。' : '可重试同一次清理，不会重复归档。';
        this.bulkMessage = `清理未完成：${reason}。${count}${next}`;
      } finally {
        try {
          this.render(this.orders);
          await this.refresh({ afterBulk: true });
        } catch {
          this.bulkMessage += ' 台账未能刷新，请点击“刷新”重试。';
        } finally {
          this.bulkPending = false;
          this.onBulkSettled();
          this.render(this.orders);
        }
      }
    }

    elapsed(order) {
      const end = order.humanResolvedAt || order.verifiedAt || order.updatedAt;
      const duration = Math.max(0, (Date.parse(order.bucket === 'in_flight' ? new Date().toISOString() : end) - Date.parse(order.createdAt)) / 60000);
      const time = end && Number.isFinite(Date.parse(end)) ? new Date(end).toLocaleString() : '';
      return `${Number.isFinite(duration) ? `${Math.floor(duration)} 分钟` : ''}${time ? ` · ${time}` : ''}`;
    }

    async decide(order, action) {
      const key = `${order.roomId}:${order.workOrderId}`;
      if (this.pending.has(key)) return;
      const note = (this.drafts.get(key)?.note || '').trim();
      if (action === 'reject_rework' && !note) {
        this.messages.set(key, '请先填写返工意见。'); this.render(this.orders); return;
      }
      let payload = this.requests.get(key);
      if (payload && (payload.action !== action || payload.note !== note)) {
        this.messages.set(key, '上次请求结果未知，请保留原备注并重试同一操作。'); this.render(this.orders); return;
      }
      payload ||= {
        action, note, roomId: order.roomId, expectedUpdatedAt: order.updatedAt,
        expectedDecisionVersion: order.humanDecisionVersion || 0,
        idempotencyKey: `decision_${crypto.randomUUID()}`,
        ...(action === 'approve' && order.headSha ? { approvedHeadSha: order.headSha } : {}),
      };
      this.requests.set(key, payload);
      this.pending.add(key);
      this.messages.set(key, '正在保存…');
      this.render(this.orders);
      try {
        const result = await this.api(`/api/super-master/work-orders/${encodeURIComponent(order.workOrderId)}/decision`, {
          method: 'POST', body: JSON.stringify(payload),
        });
        this.requests.delete(key);
        this.messages.set(key, result.syncPending ? '决策已保存，实时同步延迟；请刷新其他窗口。'
          : action === 'approve' ? '批准已记录；若升级原因已解除，请标记解决。' : '决策已保存。');
        this.onUpdate(result.workOrder);
        await this.refresh();
      } catch (error) {
        const definitive = error.status >= 400 && error.status < 500;
        if (definitive) this.requests.delete(key);
        if (error.data?.workOrder) this.onUpdate(error.data.workOrder);
        this.messages.set(key, error.data?.continuation?.required
          ? `${error.message} 请在 Super Master 新建续跑工单；原单及返工意见已保留。`
          : `${error.message || '请求失败'}${definitive ? ' 请刷新后重试。' : ' 请用同一操作和备注重试（不会重复提交）。'}`);
      } finally {
        this.pending.delete(key);
        this.render(this.orders);
      }
    }
  }

  root.DecisionInbox = DecisionInbox;
  root.DecisionInboxCounts = countsFor;
  root.DecisionInboxBrief = briefFor;
  root.DecisionInboxReleaseStages = releaseStagesFor;
})(globalThis);
