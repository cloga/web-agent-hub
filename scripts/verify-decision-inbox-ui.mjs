import assert from 'node:assert/strict';

export async function verifyDecisionInboxUi(evaluate, viewport, capture = async () => {}) {
  const result = await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const modal = document.getElementById('sm-ledger-modal');
    modal.classList.remove('hidden');
    document.querySelector('.sidebar').classList.remove('open');
    const list = document.getElementById('sm-ledger-list');
    const tabs = document.getElementById('sm-ledger-filters');
    const base = {
      roomId: 'sm', ownerKind: 'super_master', title: '<img src=x onerror=alert(1)> Long decision title '.repeat(3),
      projectRepo: 'example-owner/web-agent-hub', targetDisplayName: 'Very-long-node-name-without-spaces'.repeat(3),
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z',
      headSha: 'a'.repeat(40), summary: 'Latest progress with a long anchor ' + 'x'.repeat(200),
      verificationEvidence: 'Verified https://github.com/example-owner/example-repo/pull/1 and commit ' + 'a'.repeat(40),
      error: 'First error line\\nSecond error line',
      verificationHistory: [{ verdict: 'rejected', evidence: 'Preserve the API contract.' }],
      escalationMeta: { blockerCategory: 'interactive_auth', checkedControlPlanes: ['source', 'directory'], whyNotSelfHealable: 'Interactive sign-in requires the owner.' },
    };
    let orders = [
      { ...base, workOrderId: 'decision', status: 'blocked', verificationStatus: 'escalated', bucket: 'needs_decision' },
      { ...base, workOrderId: 'approval', status: 'completed', verificationStatus: 'escalated', pendingHumanApproval: true, bucket: 'needs_decision' },
      { ...base, workOrderId: 'flight', status: 'failed', verificationStatus: 'needs_lead_triage',
        bucket: 'in_flight', triageState: 'needs_lead_triage', triageReason: '验收节点暂不可用' },
      { ...base, workOrderId: 'digest', status: 'completed', verificationStatus: 'verified', verifiedAt: base.updatedAt, bucket: 'completed_digest' },
    ];
    let fail = '', release, calls = [], navigated = 0, stopped = 0, retryPrompts = [], bulkCalls = 0, bulkKeys = [], confirmations = 0, allowBulk = false;
    let bulkRefreshes = 0;
    const config = {
      tabs, list, refresh: async (options) => { if (options?.afterBulk) bulkRefreshes++; },
      getMemberId: () => 'owner',
      navigate: async () => { navigated++; }, stop: async () => { stopped++; },
      chatRetry: async (order, prompt) => { retryPrompts.push({ order, prompt }); },
      confirm: () => { confirmations++; return allowBulk; },
      onUpdate: (order) => {
        orders = orders.map((item) => item.workOrderId === order.workOrderId ? { ...item, ...order } : item);
        inbox.render(orders);
      },
      api: async (path, options) => {
        const body = JSON.parse(options.body);
        if (path.endsWith('/bulk-resolve')) {
          bulkCalls++; bulkKeys.push(body.idempotencyKey);
          check(options.timeoutMs > 0 && options.timeoutMs <= 60000, 'bulk requests require a bounded deadline');
          check(body.scope === 'stale' && /^bulk_[a-zA-Z0-9_-]+$/.test(body.idempotencyKey), 'bulk cleanup uses a durable request key and never closes all current decisions');
          if (fail === 'bulk_network') { fail = ''; throw Object.assign(new Error('Temporary cleanup failure'), { code: 'TIMEOUT' }); }
          if (fail === 'bulk_conflict') {
            fail = ''; throw Object.assign(new Error('Archived selection changed'), { status: 409, data: { resolvedCount: 1 } });
          }
          return { workOrders: [], resolvedCount: 0, remainingCount: bulkCalls === 1 ? 1 : 0 };
        }
        calls.push({ path, body });
        if (fail === 'network') { fail = ''; throw new Error('Temporary network failure'); }
        if (fail === 'continuation') {
          fail = '';
          const error = new Error('Execution node cannot append');
          error.status = 409; error.data = { continuation: { required: true } }; throw error;
        }
        if (fail === 'defer') { fail = ''; await new Promise((resolve) => { release = resolve; }); }
        const id = decodeURIComponent(path.split('/').at(-2));
        const order = orders.find((item) => item.workOrderId === id);
        const workOrder = { ...order, pendingHumanDecision: null, humanDecisionVersion: (order.humanDecisionVersion || 0) + 1,
          updatedAt: new Date().toISOString(),
          ...(body.action === 'ack' ? { humanAckAt: new Date().toISOString(), humanAckNote: body.note } : {}),
          ...(body.action === 'resolve' ? { humanResolvedAt: new Date().toISOString(), bucket: 'completed_digest' } : {}),
          ...(body.action === 'approve' ? { humanApprovedAt: new Date().toISOString(), pendingHumanApproval: false } : {}),
          ...(body.action === 'reject_rework' ? { status: 'running', verificationStatus: 'pending_delivery', bucket: 'in_flight' } : {}),
        };
        return { workOrder };
      },
    };
    const inbox = new DecisionInbox(config);
    inbox.render(orders);
    check(inbox.selected === 'needs_decision', 'Needs Decision selected by default');
    check(tabs.children.length === 3 && tabs.children[0].textContent.includes('2'), 'three counted tabs');
    check(!list.querySelector('img') && list.textContent.includes('<img'), 'untrusted text is never parsed as markup');
    check(list.textContent.includes('需你登录/给凭据') && list.textContent.includes('已查 source'), 'precise category and folded control planes');
    const brief = list.querySelector('.inbox-brief');
    check(brief.querySelectorAll('dt').length === 3 && brief.textContent.includes('发生了什么')
      && brief.textContent.includes('为何需你拍板') && brief.textContent.includes('建议操作'), 'three human decision statements');
    check(!/wo_|[a-f0-9]{7,40}|attempt/.test(brief.textContent), 'brief never exposes machine evidence');
    check(list.querySelector('[data-decision-action="recheck"]').textContent.includes('我已完成登录'), 'auth contextual action');
    check(list.querySelector('[data-ledger-wo-id="approval"] [data-decision-action="approve"]'), 'approval contextual action');
    check([...list.querySelectorAll('.inbox-evidence')].some((node) => node.textContent.includes('First error line')
      && node.textContent.includes(String.fromCharCode(10))), 'technical text uses real line breaks');
    await inbox.prepareRetry(orders[0], true);
    check(retryPrompts.length === 1 && retryPrompts[0].prompt.includes('continuationOf: sm/decision')
      && retryPrompts[0].prompt.includes('不要索取或输出凭据') && calls.length === 0, 'auth recheck prepares safe chat context without auto-sending');
    check(list.querySelector('[data-bulk-resolve]'), 'multiple decisions expose historical cleanup');
    await inbox.bulkResolve();
    check(confirmations === 1 && bulkCalls === 0, 'cancelling bulk confirmation is side-effect free');
    allowBulk = true; await inbox.bulkResolve();
    check(bulkCalls === 1 && list.textContent.includes('当前决策任务不受影响'), 'confirmed cleanup targets stale history only');
    check(list.textContent.includes('还有 1 条历史项'), 'bounded cleanup exposes remaining history');
    fail = 'bulk_network'; await inbox.bulkResolve();
    inbox.render([orders[0]]);
    check(list.textContent.includes('清理未完成') && list.textContent.includes('超时')
      && list.querySelector('[data-bulk-resolve]:enabled'), 'uncertain cleanup remains retryable after the eligible list shrinks');
    await inbox.bulkResolve();
    inbox.render(orders);
    check(bulkCalls === 3 && list.textContent.includes('已关闭 0'), 'bulk cleanup can retry without touching current decisions');
    check(bulkKeys[0] !== bulkKeys[1] && bulkKeys[1] === bulkKeys[2], 'successful batches rotate keys while network retries preserve them');
    fail = 'bulk_conflict'; await inbox.bulkResolve();
    check(list.textContent.includes('本次已关闭 1 条') && list.textContent.includes('重新确认清理'), 'partial conflicts disclose the saved count and require a new confirmation');
    await inbox.bulkResolve();
    check(bulkKeys[3] !== bulkKeys[4], 'a definitively rejected selection does not trap subsequent confirmations on its old key');
    check(bulkRefreshes === 5, 'each settled attempt reconciles the ledger exactly once, even on timeout');
    check(!list.querySelector('details').open, 'technical evidence folded by default');
    check(list.querySelector('a').href.includes('/commit/'), 'delivery HEAD anchor');
    inbox.drafts.get('sm:decision').rework = true; inbox.render(orders);
    let note = list.querySelector('[data-ledger-wo-id="decision"] textarea');
    note.value = 'Keep this draft through realtime refresh'; note.dispatchEvent(new Event('input'));
    inbox.render(orders.map((order) => ({ ...order })));
    check(list.querySelector('[data-ledger-wo-id="decision"] textarea').value.includes('Keep this draft'), 'realtime preserves drafts');
    fail = 'defer';
    const pending = inbox.decide(orders[0], 'ack');
    await Promise.resolve();
    check([...list.querySelectorAll('[data-ledger-wo-id="decision"] .inbox-actions button')].every((button) => button.disabled), 'prevent double-clicks');
    await inbox.decide(orders[0], 'ack');
    check(calls.length === 1, 'one in-flight request');
    release(); await pending;
    check(inbox.selected === 'needs_decision' && list.textContent.includes('已阅'), 'Ack never archives');
    check(calls[0].body.expectedDecisionVersion === 0, 'CAS decision version is submitted');
    fail = 'network';
    await inbox.decide(orders[0], 'ack');
    check(list.textContent.includes('同一操作'), 'network failure includes safe retry guidance');
    const retryKey = calls.at(-1).body.idempotencyKey;
    await inbox.decide(orders[0], 'ack');
    check(calls.at(-1).body.idempotencyKey === retryKey, 'network retry reuses exact decision key');
    await inbox.decide(orders.find((order) => order.workOrderId === 'approval'), 'approve');
    check(calls.at(-1).body.approvedHeadSha === base.headSha, 'approval pins reviewed HEAD');
    check(list.textContent.includes('不替代验收'), 'approval is not forged verification');
    const decision = orders.find((order) => order.workOrderId === 'decision');
    inbox.drafts.get('sm:decision').note = '';
    const before = calls.length;
    await inbox.decide(decision, 'reject_rework');
    check(calls.length === before && list.textContent.includes('填写返工意见'), 'empty rework prevented');
    inbox.drafts.get('sm:decision').note = 'Preserve external APIs and refactor storage.';
    fail = 'continuation';
    await inbox.decide(decision, 'reject_rework');
    check(list.textContent.includes('新建续跑工单'), 'nonappendable path is explicit');
    await inbox.decide(decision, 'reject_rework');
    check(DecisionInboxCounts(orders).inFlight === 2, 'successful rework immediately changes bucket/counts');
    const approval = orders.find((order) => order.workOrderId === 'approval');
    await inbox.decide(approval, 'resolve');
    check(DecisionInboxCounts(orders).needsDecision === 0, 'resolve clears only outstanding human decisions');
    inbox.selected = 'in_flight';
    inbox.render(orders);
    const triageCard = list.querySelector('[data-ledger-wo-id="flight"]');
    check(triageCard?.querySelector('.inbox-triage-badge')?.textContent === '自治排障中', 'internal triage has a quiet badge');
    check(!triageCard.querySelector('[data-decision-action]'), 'internal triage never renders a human action');
    const incoming = { ...base, workOrderId: 'new', status: 'failed', escalationMeta: null, error: 'Timed out after 2400s', bucket: 'needs_decision' };
    orders.push(incoming); inbox.render(orders);
    check(inbox.selected === 'needs_decision', 'new decision automatically surfaces when none was pending');
    check(list.querySelector('[data-decision-action="chat_retry"]').textContent === '去聊天重派/拆单', 'timeout retry is explicit');
    await inbox.prepareRetry(incoming);
    check(retryPrompts.at(-1).prompt.includes('拆小') && retryPrompts.at(-1).prompt.includes('continuationOf: sm/new'), 'timeout carries original lineage into draft');
    const circuit = { ...base, workOrderId: 'circuit', escalationMeta: null, verificationStatus: 'escalated', verificationAttempts: 2, bucket: 'needs_decision' };
    inbox.render([circuit]);
    check(list.querySelector('[data-decision-action="write_direction"]').textContent === '写一句方向重做', 'circuit breaker requests human direction');
    list.querySelector('[data-decision-action="write_direction"]').click();
    check(list.querySelector('textarea') && document.activeElement === list.querySelector('textarea'), 'direction opens focused input');
    inbox.render(orders);
    const recoveredBody = { roomId: 'sm', action: 'reject_rework', note: 'Recover the original queued feedback.',
      idempotencyKey: 'decision_recover', expectedUpdatedAt: base.updatedAt, expectedDecisionVersion: 0 };
    const stranded = { ...base, workOrderId: 'stranded', status: 'running', verificationStatus: 'pending_delivery',
      bucket: 'in_flight', pendingHumanDecision: { ...recoveredBody, requestedByMemberId: 'owner' } };
    orders.push(stranded);
    const reloaded = new DecisionInbox(config);
    reloaded.render(orders);
    reloaded.selected = 'in_flight'; reloaded.render(orders);
    const retry = list.querySelector('[data-ledger-wo-id="stranded"] [data-decision-retry]');
    check(retry && !retry.disabled, 'fresh browser gets an original-request retry outside Needs Decision');
    const { requestedByMemberId, ...restored } = stranded.pendingHumanDecision;
    check(JSON.stringify(reloaded.requests.get('sm:stranded')) === JSON.stringify(restored), 'recover exact durable payload after reload');
    await reloaded.decide(stranded, 'reject_rework');
    check(calls.at(-1).body.idempotencyKey === recoveredBody.idempotencyKey, 'reloaded retry keeps original idempotency key');
    const otherMember = new DecisionInbox({ ...config, getMemberId: () => 'kid' });
    otherMember.selected = 'in_flight'; otherMember.render([stranded]);
    check(!list.querySelector('[data-decision-retry]') && list.textContent.includes('原操作成员'), 'only the original member can recover their idempotent request');
    orders = orders.filter((order) => order.workOrderId !== 'stranded');
    window.inboxUiFixture = { inbox, orders, list, tabs, check, modal };
    return { calls: calls.length };
  })()`);
  assert.equal(result.calls, 8, 'Four actions, failure retries and reload recovery, with no duplicate/empty-note submission');
  for (const theme of ['tech', 'business', 'playful']) {
    for (const bucket of ['needs_decision', 'in_flight', 'completed_digest']) {
      const metrics = await evaluate(`(() => {
        const { inbox, orders, list, tabs, modal } = inboxUiFixture;
        document.documentElement.dataset.theme = '${theme}';
        inbox.selected = '${bucket}'; inbox.render(orders);
        const card = modal.querySelector('.modal-card');
        const box = card.getBoundingClientRect();
        const header = modal.querySelector('.modal-header');
        const title = document.getElementById('sm-ledger-modal-title');
        const titleBox = title.getBoundingClientRect();
        const controls = modal.querySelector('.mcp-modal-header-actions').getBoundingClientRect();
        const tabTop = tabs.getBoundingClientRect().top;
        const seed = list.querySelector('.inbox-card');
        if (seed) for (let i = 0; i < 12; i++) list.append(seed.cloneNode(true));
        list.scrollTop = list.scrollHeight;
        const pinned = Math.abs(tabs.getBoundingClientRect().top - tabTop) < 1;
        const visible = [...modal.querySelectorAll('button, textarea, summary, a')].filter((node) => node.getClientRects().length);
        return {
          fits: box.left >= 0 && box.right <= innerWidth,
          overflow: [...modal.querySelectorAll('.sm-modal-body, .inbox-card, .inbox-actions, .inbox-evidence, .inbox-note'), tabs]
            .filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
            .map((node) => ({ className: node.className, scroll: node.scrollWidth, client: node.clientWidth })),
          targets: visible.every((node) => node.getBoundingClientRect().height >= 36),
          inputFont: list.querySelector('textarea') ? parseFloat(getComputedStyle(list.querySelector('textarea')).fontSize) : 16,
          evidenceFolded: [...list.querySelectorAll('details')].every((node) => !node.open),
          pinned: pinned && list.scrollTop > 0 && list.getBoundingClientRect().bottom <= box.bottom + 1,
          headerFits: header.scrollWidth <= header.clientWidth + 1 && titleBox.right <= controls.left
            && titleBox.height <= parseFloat(getComputedStyle(title).fontSize) * 1.8,
          panelSemantics: list.getAttribute('aria-labelledby') === tabs.querySelector('[aria-selected="true"]').id,
          color: getComputedStyle(card).backgroundColor,
        };
      })()`);
      assert.ok(metrics.fits && !metrics.overflow.length && metrics.targets && metrics.evidenceFolded && metrics.pinned
        && metrics.headerFits && metrics.panelSemantics,
        `${theme}/${bucket}/${viewport}: ${JSON.stringify(metrics)}`);
      if (viewport <= 768) assert.ok(metrics.inputFont >= 16, 'Mobile input must not auto-zoom');
      if (bucket === 'needs_decision') {
        await evaluate('inboxUiFixture.list.scrollTop = 0');
        await capture(`decision-inbox-${theme}-${viewport}`);
      }
    }
  }
  await evaluate(`(async () => {
    const { inbox, orders, list, tabs, check, modal } = inboxUiFixture;
    inbox.selected = 'completed_digest'; inbox.render(orders);
    check(list.textContent.includes('验收通过') && list.textContent.includes('人工归档'), 'digest distinguishes verified and human-resolved outcomes');
    const details = list.querySelector('details'); details.open = true; details.dispatchEvent(new Event('toggle'));
    inbox.render(orders);
    check(list.querySelector('details').open, 'evidence disclosure survives realtime refresh');
    tabs.querySelector('[aria-selected="true"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    check(inbox.selected === 'needs_decision' && document.activeElement === tabs.children[0], 'keyboard tab navigation');
    const app = layoutFixture;
    app.smPanelState.activeWorkOrders = orders;
    app.renderSuperMasterTopbarBadges();
    app.renderSuperMasterLedgerList();
    const badge = document.getElementById('sm-ledger-badge');
    check(badge.textContent === '1' && !badge.classList.contains('hidden'), 'real topbar counts decisions only');
    app.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder: {
      ...orders.find((order) => order.workOrderId === 'new'), humanResolvedAt: '9999-01-01T00:00:00Z',
      updatedAt: '9999-01-01T00:00:00Z', bucket: 'completed_digest',
    } } });
    check(badge.classList.contains('hidden'), 'real WebPubSub path immediately clears decision badge');
    check(app.smPanelState.inbox.orders.find((order) => order.workOrderId === 'new').bucket === 'completed_digest', 'real inbox wiring receives updated group');
    const previous = { sessionId: app.state.activeSessionId, sessions: app.state.sessions, messages: app.state.messages };
    const clickOrders = [
      { roomId: 'bucket-sm', workOrderId: 'blocked-rework', status: 'failed', verificationStatus: 'escalated',
        verificationAttempts: 1, escalationMeta: { reworkFailed: true }, bucket: 'needs_decision' },
      { roomId: 'bucket-sm', workOrderId: 'archived-rework', status: 'failed', verificationStatus: 'escalated',
        verificationAttempts: 1, bucket: 'completed_digest' },
      { roomId: 'bucket-sm', workOrderId: 'replaced-rework', status: 'failed', verificationStatus: 'escalated',
        autoArchivedReason: 'superseded', supersededByWorkOrderId: 'blocked-rework', bucket: 'completed_digest' },
    ];
    const restore = app.setSuperMasterTestHooks({
      api: async (path) => {
        if (path === '/api/super-master/commitments?view=summary') {
          return { summary: { unlinked: { count: 0 }, due: { count: 0 } } };
        }
        check(path.startsWith('/api/super-master/work-orders?'), 'detail navigation only refreshes the ledger');
        return { workOrders: clickOrders, offset: 0, total: clickOrders.length, hasMore: false };
      },
    });
    try {
      app.state.sessions = [...previous.sessions, { sessionId: 'bucket-sm', isSuperMaster: true }];
      app.state.activeSessionId = 'bucket-sm';
      app.state.messages = clickOrders.map((order) => ({ role: 'system', dispatchMeta: { ...order, kind: 'work_order' } }));
      app.smPanelState.activeWorkOrders = clickOrders;
      app.renderMessages();
      for (const order of clickOrders) {
        const row = document.querySelector('[data-work-order-id="' + order.workOrderId + '"]');
        check(row.querySelector('.dispatch-ownership-pill').classList.contains('is-human')
          === (order.bucket === 'needs_decision'), 'chat badge agrees with the backend bucket');
        row.querySelector('.dispatch-notice-btn').click();
        await app.smPanelState.loadPromise;
        await new Promise((resolve) => setTimeout(resolve, 0));
        check(app.smPanelState.inbox.selected === order.bucket,
          'actual chat detail click selects ' + order.bucket + ' for ' + order.workOrderId + ', got ' + app.smPanelState.inbox.selected);
        const card = list.querySelector('[data-ledger-wo-id="' + order.workOrderId + '"]');
        check(card, 'clicked work order is visible after ledger refresh');
        if (order.bucket === 'needs_decision') check(card.querySelector('.inbox-brief').textContent.includes('自动返工无法启动'), 'blocked rework has a plain Chinese explanation');
        else check(!card.querySelector('.sm-ledger-pill').textContent.includes('需要拍板'), 'archived escalation never asks for a decision');
      }
    } finally {
      restore();
      app.state.activeSessionId = previous.sessionId;
      app.state.sessions = previous.sessions;
      app.state.messages = previous.messages;
      app.renderMessages();
    }
    app.smPanelState.activeWorkOrders = [];
    app.smPanelState.delegatedWorkOrders = [];
    app.smPanelState.pendingVerifications = [];
    app.smPanelState.inbox = null;
    app.state.roomWorkOrders.delete('sm');
    modal.classList.add('hidden');
    document.documentElement.dataset.theme = 'business';
    delete window.inboxUiFixture;
  })()`);
  console.log(`[verify-web-mobile] Decision Inbox ${viewport}px: 3 themes, 3 buckets, 4 actions, safe retry, duplicate guard, realtime drafts, evidence and containment verified.`);
}
