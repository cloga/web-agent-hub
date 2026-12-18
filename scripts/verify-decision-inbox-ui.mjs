import assert from 'node:assert/strict';

export async function verifyDecisionInboxUi(evaluate, viewport, controls) {
  const { capture } = controls;
  const result = await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const modal = document.getElementById('sm-ledger-modal');
    modal.classList.remove('hidden');
    document.querySelector('.sidebar').classList.remove('open');
    const list = document.getElementById('sm-ledger-list');
    const tabs = document.getElementById('sm-ledger-filters');
    const base = {
      roomId: 'sm', ownerKind: 'super_master', targetSessionId: 'exec', title: '<img src=x onerror=alert(1)> Long decision title '.repeat(3),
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
      { ...base, workOrderId: 'approval', status: 'completed', verificationStatus: 'escalated', pendingHumanApproval: true,
        bucket: 'needs_decision', approvalStartsMerge: true, escalationMeta: { blockerCategory: 'l3_human_approval' },
        detectedHighRiskActions: ['更新生产授权'],
        deliverySummary: { prNumber: 497, prUrl: 'https://github.com/example-owner/web-agent-hub/pull/497',
          repo: base.projectRepo, headSha: base.headSha, riskTier: 'L3', requiresHumanApproval: true,
          checksPassed: 5, checksTotal: 5, checksFailed: 0 },
        latestReview: { verdict: 'verified', awaitingL3Approval: true, blockingFindings: [] } },
      { ...base, workOrderId: 'flight', status: 'lead_triage_incomplete', verificationStatus: 'lead_triage_incomplete',
        bucket: 'in_flight', triageState: 'lead_triage_incomplete', triageReason: '验收节点暂不可用：等待 runner-west 恢复' },
      { ...base, workOrderId: 'digest', status: 'completed', verificationStatus: 'verified', verifiedAt: base.updatedAt, bucket: 'completed_digest' },
      { ...base, workOrderId: 'stale', status: 'failed', bucket: 'completed_digest', staleEligible: true },
    ];
    let fail = '', release, calls = [], navigated = 0, stopped = 0, retryPrompts = [], rechecks = [], bulkCalls = 0, bulkKeys = [], confirmations = 0, allowBulk = false;
    let bulkRefreshes = 0;
    const config = {
      tabs, list, refresh: async (options) => { if (options?.afterBulk) bulkRefreshes++; },
      getMemberId: () => 'owner',
      navigate: async () => { navigated++; }, stop: async () => { stopped++; },
      chatRetry: async (order, prompt) => { retryPrompts.push({ order, prompt }); },
      recheck: async (order, prompt) => { rechecks.push({ order, prompt }); },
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
    check(list.querySelector('.inbox-details > summary')?.textContent === '查看详情', 'single primary detail entry point');
    check(!list.querySelector('img') && list.textContent.includes('<img'), 'untrusted text is never parsed as markup');
    const atAGlance = (id, required) => {
      const card = list.querySelector('[data-ledger-wo-id="' + id + '"]');
      const intro = card.querySelector('.inbox-decision-summary');
      check(intro && intro.getClientRects().length > 0 && !card.querySelector('.inbox-details').open
        && intro.getBoundingClientRect().bottom <= card.querySelector('.inbox-actions').getBoundingClientRect().top + 1
        && intro.scrollWidth <= intro.clientWidth + 1 && card.scrollWidth <= card.clientWidth + 1
        && required.every((text) => intro.innerText.includes(text)), id + ': reasons and status are visible before actions without opening details');
      return card;
    };
    const approvalCard = atAGlance('approval', ['PR #497', 'Commit aaaaaaa', 'L3 需审批', 'CI 5/5 通过', '最近审校：通过', '更新生产授权', '关闭或忽略只归档']);
    check(approvalCard.querySelector('.inbox-status-strip a').pathname.endsWith('/pull/497')
      && approvalCard.querySelectorAll('.inbox-status-strip a')[1].pathname.endsWith('/commit/' + base.headSha)
      && approvalCard.querySelector('[data-decision-action="approve"]').textContent === '批准合入 PR #497', 'L3 approval links and precise action');
    atAGlance('decision', ['Interactive sign-in requires the owner.', '需要你做什么', '重检会提交一次状态检查']);
    const decisionDetails = list.querySelector('[data-ledger-wo-id="decision"] .inbox-details');
    check(list.textContent.includes('需你登录/给凭据') && !decisionDetails.open
      && !decisionDetails.querySelector('pre, .inbox-markdown'), 'precise category and lazy evidence');
    decisionDetails.open = true; decisionDetails.dispatchEvent(new Event('toggle'));
    const brief = list.querySelector('.inbox-brief');
    check([...brief.querySelectorAll('dt')].map((node) => node.textContent).join('/') === '当前结果/原因或缺项/下一步', 'three human decision statements');
    check(!/wo_|[a-f0-9]{7,40}|attempt/.test(brief.textContent), 'brief never exposes machine evidence');
    check(list.querySelector('[data-decision-action="recheck"]').textContent.includes('我已完成登录'), 'auth contextual action');
    check(list.querySelector('[data-ledger-wo-id="approval"] [data-decision-action="approve"]'), 'approval contextual action');
    const detailFor = (label) => [...decisionDetails.querySelectorAll('details')].find((node) => node.firstChild.textContent === label);
    const source = detailFor('原始完整记录（含复制）');
    source.open = true; source.dispatchEvent(new Event('toggle'));
    check([...source.querySelectorAll('.inbox-evidence')].some((node) => node.textContent === base.error)
      && source.textContent.includes('已查 source'), 'exact technical text and folded control planes');
    check(decisionDetails.querySelector('.inbox-anchors a').href.includes('/commit/'), 'delivery HEAD anchor on first open');
    for (const node of [source, decisionDetails]) { node.open = false; node.dispatchEvent(new Event('toggle')); }
    await inbox.prepareRetry(orders[0], true);
    check(rechecks.length === 1 && retryPrompts.length === 0 && rechecks[0].prompt.includes('continuationOf: sm/decision')
      && rechecks[0].prompt.includes('不要索取或输出凭据') && calls.length === 0, 'auth recheck submits safe chat context without recording a decision');
    check(!list.querySelector('[data-bulk-resolve]'), 'stale cleanup is separate from the decision tab');
    document.getElementById('inbox-tab-completed_digest').click();
    check(list.querySelector('[data-bulk-resolve="stale"]'), 'eligible history exposes cleanup in the digest');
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
    document.getElementById('inbox-tab-needs_decision').click();
    check(!list.querySelector('details').open, 'technical evidence folded by default');
    inbox.drafts.get('sm:decision').rework = true; inbox.render(orders);
    let note = list.querySelector('[data-ledger-wo-id="decision"] textarea');
    note.value = 'Keep this draft through realtime refresh'; note.dispatchEvent(new Event('input'));
    note.focus(); note.setSelectionRange(5, 10, 'backward');
    inbox.render(orders.map((order) => ({ ...order })));
    note = list.querySelector('[data-ledger-wo-id="decision"] textarea');
    check(note.value.includes('Keep this draft') && document.activeElement === note && note.selectionStart === 5
      && note.selectionEnd === 10 && note.selectionDirection === 'backward', 'realtime preserves drafts, focus and selection');
    fail = 'defer';
    const pending = inbox.decide(orders[0], 'ack');
    await Promise.resolve();
    const decisionActions = () => list.querySelector('[data-ledger-wo-id="decision"] .inbox-actions');
    check([...decisionActions().querySelectorAll('button')].every((button) => button.disabled), 'prevent double-clicks');
    check(decisionActions().nextElementSibling.querySelector('[role="status"]')?.textContent.includes('正在保存'), 'saving status appears by the actions');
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
    const actions = decisionActions();
    const feedback = actions.nextElementSibling;
    const alert = feedback.querySelector('[role="alert"]');
    const handoff = [...feedback.querySelectorAll('button')].find((button) => button.textContent.includes('新建续跑单'));
    check(alert?.textContent.includes('新建续跑工单') && alert.textContent.includes('不会自动发送')
      && handoff && handoff.getBoundingClientRect().height >= 36 && feedback.scrollWidth <= feedback.clientWidth + 1
      && feedback.nextElementSibling.textContent.includes('打开执行会话')
      && !feedback.parentElement.querySelector('.inbox-details').open,
      'visible continuation alert and touch target are between the primary actions and folded details');
    const continuationCard = feedback.parentElement.cloneNode(true);
    const decisionCalls = calls.length;
    handoff.click(); await Promise.resolve();
    check(retryPrompts.length === 1 && retryPrompts[0].prompt.includes('continuationOf: sm/decision')
      && retryPrompts[0].prompt.includes('返工意见：Preserve external APIs and refactor storage.')
      && calls.length === decisionCalls && rechecks.length === 1, 'one click drafts lineage and feedback without posting another decision or recheck');
    await inbox.decide(decision, 'reject_rework');
    check(DecisionInboxCounts(orders).inFlight === 2, 'successful rework immediately changes bucket/counts');
    const approval = orders.find((order) => order.workOrderId === 'approval');
    await inbox.decide(approval, 'resolve');
    check(DecisionInboxCounts(orders).needsDecision === 0, 'resolve clears only outstanding human decisions');
    inbox.selected = 'in_flight';
    inbox.render(orders);
    const triageCard = list.querySelector('[data-ledger-wo-id="flight"]');
    check(triageCard?.querySelector('.inbox-triage-badge')?.textContent === '自动排查未完成'
      && triageCard.querySelector('.inbox-triage-summary').innerText.includes('runner-west'), 'incomplete triage shows the concrete reason');
    check(!triageCard.querySelector('[data-decision-action]'), 'internal triage never renders a human action');
    const incoming = { ...base, workOrderId: 'new', status: 'failed', escalationMeta: null, error: 'Timed out after 2400s', bucket: 'needs_decision' };
    orders.push(incoming); inbox.render(orders);
    check(inbox.selected === 'needs_decision', 'new decision automatically surfaces when none was pending');
    atAGlance('new', ['Timed out after 2400s', '只填入草稿']);
    check(list.querySelector('[data-decision-action="chat_retry"]').textContent === '去聊天重派/拆单', 'timeout retry is explicit');
    await inbox.prepareRetry(incoming);
    check(retryPrompts.at(-1).prompt.includes('拆小') && retryPrompts.at(-1).prompt.includes('continuationOf: sm/new'), 'timeout carries original lineage into draft');
    const circuit = { ...base, workOrderId: 'circuit', escalationMeta: null, error: '', verificationStatus: 'escalated',
      verificationAttempts: 2, bucket: 'needs_decision',
      deliverySummary: { prNumber: 498, prUrl: 'javascript:alert(1)', checksPassed: 3, checksFailed: 1, checksTotal: 5 },
      latestReview: { verdict: 'rejected', findingCounts: { P1: 2 }, blockingFindings: [
        { severity: 'P1', category: 'regression', message: '<img src=x onerror=alert(1)> PR #498: api/src/routes.js:17 gives 403; token=synthetic-secret wo_machine' },
        { severity: 'P1', category: 'test', message: '缺少 web/decision-inbox.js 的回归断言。' },
      ] },
    };
    inbox.render([circuit]);
    const circuitCard = atAGlance('circuit', ['PR #498', 'CI 1/5 失败', '审校拦下 2 个 P1', 'api/src/routes.js:17', 'web/decision-inbox.js']);
    check(!circuitCard.querySelector('img, .inbox-status-strip a')
      && !circuitCard.querySelector('.inbox-decision-summary').innerText.includes('synthetic-secret')
      && !circuitCard.querySelector('.inbox-decision-summary').innerText.includes('wo_machine'), 'malicious markup and URLs remain inert, secrets and machine IDs stay hidden');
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
    window.inboxUiFixture = { inbox, orders, list, tabs, check, modal, continuationCard };
    return { calls: calls.length };
  })()`);
  assert.equal(result.calls, 8, 'Four actions, failure retries and reload recovery, with no duplicate/empty-note submission');
  await evaluate(`(() => {
    const { list, tabs, continuationCard } = inboxUiFixture;
    document.documentElement.dataset.theme = 'tech';
    tabs.querySelector('[role="tab"]').click();
    list.replaceChildren(continuationCard);
    list.querySelector('.inbox-actions').scrollIntoView({ block: 'center' });
  })()`);
  await capture(`decision-inbox-continuation-${viewport}`);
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
    const restoreInitial = app.setSuperMasterTestHooks({ api: async () => ({
      workOrders: orders, offset: 0, total: orders.length, hasMore: false,
    }) });
    await app.openSuperMasterLedgerModal();
    restoreInitial();
    const badge = document.getElementById('sm-ledger-badge');
    check(badge.textContent === '1' && !badge.classList.contains('hidden'), 'real topbar counts decisions only');
    app.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder: {
      ...orders.find((order) => order.workOrderId === 'new'), humanResolvedAt: '9999-01-01T00:00:00Z',
      updatedAt: '9999-01-01T00:00:00Z', bucket: 'completed_digest',
    } } });
    check(badge.classList.contains('hidden'), 'real WebPubSub path immediately clears decision badge');
    document.getElementById('inbox-tab-completed_digest').click();
    check(list.querySelector('[data-ledger-wo-id="new"]'), 'real inbox wiring receives updated group');
    app.decisionInboxModal.close();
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
        check(tabs.querySelector('[aria-selected="true"]').id === 'inbox-tab-' + order.bucket,
          'actual chat detail click selects ' + order.bucket + ' for ' + order.workOrderId);
        const card = list.querySelector('[data-ledger-wo-id="' + order.workOrderId + '"]');
        check(card, 'clicked work order is visible after ledger refresh');
        if (order.bucket === 'needs_decision') {
          const details = card.querySelector('.inbox-details');
          details.open = true; details.dispatchEvent(new Event('toggle'));
          check(card.querySelector('.inbox-brief').textContent.includes('自动返工无法启动'), 'blocked rework has a plain Chinese explanation');
        } else check(!card.querySelector('.sm-ledger-pill').textContent.includes('需要拍板'), 'archived escalation never asks for a decision');
      }
    } finally {
      restore();
      app.state.activeSessionId = previous.sessionId;
      app.state.sessions = previous.sessions;
      app.state.messages = previous.messages;
      app.renderMessages();
    }
    if (app.smPanelState.ledgerRefreshTimer) {
      clearTimeout(app.smPanelState.ledgerRefreshTimer);
      app.smPanelState.ledgerRefreshTimer = null;
    }
    app.smPanelState.activeWorkOrders = [];
    app.smPanelState.delegatedWorkOrders = [];
    app.smPanelState.pendingVerifications = [];
    app.state.roomWorkOrders.delete('sm');
    app.decisionInboxModal.close();
    app.decisionInboxModal.forget(app.globalInboxSource);
    document.documentElement.dataset.theme = 'business';
    delete window.inboxUiFixture;
  })()`);
  await verifyAcceptanceDetails(evaluate, viewport, controls);
  console.log(`[verify-web-mobile] Decision Inbox ${viewport}px: 3 themes, 3 buckets, 4 actions, safe retry, realtime drafts, exact source, keyboard/touch, Markdown and containment verified.`);
}

async function verifyAcceptanceDetails(evaluate, viewport, { activate, capture }) {
  const fixture = '[data-ledger-wo-id="sample-accepted"]';
  await evaluate(`(async () => {
    const app = layoutFixture;
    const list = document.getElementById('sm-ledger-list');
    const modal = document.getElementById('sm-ledger-modal');
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const card = (id) => list.querySelector('[data-ledger-wo-id="sample-' + id + '"]');
    const disclosure = (label, root = card('accepted')) =>
      [...root.querySelectorAll('summary')].find((node) => node.textContent === label)?.parentElement;
    const toggle = (label, root) => {
      const details = disclosure(label, root);
      details.open = !details.open; details.dispatchEvent(new Event('toggle'));
    };
    const newline = String.fromCharCode(10);
    const commit = 'abcdef012345'.repeat(22);
    const evidence = [
      '# 本轮复核', '', '**已核对交付范围**，以下是合成记录。', '',
      '- 可读的清单项', '- 第二项', '',
      '| 检查项目 | 复核结果 | 缺少材料 | 引用链接 | 本次说明 | 同步情况 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| 触屏操作 | 通过 | 无 | [示例报告](https://example.invalid/report) | ' + commit + ' | 待发布 |',
      '', '![示意图](https://evidence-image.invalid/tracker.png)',
      '[本机文件](./evidence.md) [危险地址](<javascript:alert%281%29>) [伪装站点](https://safe.invalid@wrong.invalid)',
      '<iframe src="https://evidence-frame.invalid"></iframe><img src=x onerror=alert(1)>',
      '', '### 后续记录', '这是额外的长说明，用于核对展开和刷新。'.repeat(28),
      '', '末行包含字面量 ' + String.fromCharCode(92) + 'n 和尾随空格  ',
    ].join(newline).replace('本轮复核' + newline, '本轮复核' + String.fromCharCode(13) + newline);
    const base = { roomId: 'acceptance-fixture', ownerKind: 'super_master', createdAt: '2026-12-10T00:00:00Z' };
    const acceptedAt = '2026-12-14T03:00:00Z';
    const orders = [
      { ...base, title: '当前版本已验收，等待发布', workOrderId: 'sample-accepted', status: 'completed',
        bucket: 'completed_digest', verificationStatus: 'verified', verificationRunId: 'synthetic-approved',
        verifiedAt: acceptedAt, updatedAt: acceptedAt,
        headSha: commit, verificationEvidence: evidence, summary: '## 交付说明' + newline + '**只返回摘要**',
        acceptanceCriteria: ['检查触屏和键盘交互', { text: '至少覆盖 **两种主题**' }],
        releaseStatus: { merged: { status: 'confirmed', prNumber: 123, sha: commit }, deployed: { status: 'pending' },
          hostUpdated: { status: 'not_applicable' } },
        verificationHistory: [
          { verdict: 'rejected', evidence: '第一次只收到截图，未确认键盘行为。', at: '2026-12-12T03:00:00Z', attempt: 1 },
          { verdict: 'rejected', evidence: '第二次没有提交完整的说明。 '.repeat(60).slice(0, 600),
            at: '2026-12-13T03:00:00Z', attempt: 2 },
          { verdict: 'verified', evidence: evidence.slice(0, 600), at: acceptedAt, attempt: 2, verificationRunId: 'synthetic-approved' },
        ] },
      { ...base, title: '验收说明只返回片段', workOrderId: 'sample-incomplete', status: 'completed', bucket: 'completed_digest',
        verificationStatus: 'rejected', verificationEvidence: '提交的说明不完整。' + newline + '[已截断]' },
      { ...base, title: '当前结果无法确认', workOrderId: 'sample-unknown', status: 'unmapped_internal_state', bucket: 'completed_digest',
        verificationEvidence: 'PASS / 已上线', verificationHistory: [{ verdict: 'verified', evidence: '旧版本通过。' }] },
      { ...base, title: '执行完成但没有验收', workOrderId: 'sample-delivered', status: 'done', bucket: 'completed_digest' },
      { ...base, title: '系统排查状态', workOrderId: 'sample-triage', status: 'failed', bucket: 'in_flight',
        triageState: 'needs_lead_triage', triageReason: '验收节点暂不可用。' },
      { ...base, title: '两次验收没能核实', workOrderId: 'sample-human', status: 'completed', bucket: 'needs_decision',
        verificationStatus: 'escalated', verificationAttempts: 2, verificationEvidence: '两轮提交的说明都缺最后一项。' },
    ];
    let reads = 0;
    const restore = app.setSuperMasterTestHooks({ api: async (path, options) => {
      check(path.startsWith('/api/super-master/work-orders?limit=100') && !options?.method, 'refresh uses the existing read request only');
      reads++;
      return { workOrders: orders, offset: 0, total: orders.length, hasMore: false };
    } });
    const clip = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const exec = Object.getOwnPropertyDescriptor(document, 'execCommand');
    let copied = '', denyCopy = false, legacyCopyAttempts = 0;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => {
      if (denyCopy) throw new DOMException('Denied by fixture', 'NotAllowedError');
      copied = text;
    } } });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => { legacyCopyAttempts++; return true; } });
    app.smPanelState.activeWorkOrders = orders;
    await app.openSuperMasterLedgerModal('sample-human');
    reads = 0;
    check(document.getElementById('inbox-tab-needs_decision').getAttribute('aria-selected') === 'true', 'real ledger opens needs decision');
    toggle('查看详情', card('human'));
    check(card('human').querySelector('.inbox-brief').textContent.includes('两轮提交的说明都缺最后一项')
      && card('human').querySelector('[data-decision-action="write_direction"]'), 'two non-passes are not feature failures; human action remains');
    toggle('查看详情', card('human'));
    document.getElementById('inbox-tab-in_flight').click();
    toggle('查看详情', card('triage'));
    check(card('triage').querySelector('.inbox-brief').textContent.includes('验收节点暂不可用')
      && !card('triage').querySelector('[data-decision-action]'), 'triage takes its reason from the record and does not request approval');
    toggle('查看详情', card('triage'));
    document.getElementById('inbox-tab-completed_digest').click();
    app.smPanelState.activeWorkOrders = [...orders, ...Array.from({ length: 223 }, (_, index) => ({ ...orders[0], workOrderId: 'synthetic-' + index }))];
    app.decisionInboxModal.render(app.globalInboxSource);
    check(list.querySelectorAll('.inbox-card').length === 227 && !list.querySelector('.inbox-markdown, .inbox-review, pre'),
      'hundreds of folded cards never parse or mount heavy material');
    app.smPanelState.activeWorkOrders = orders;
    app.decisionInboxModal.render(app.globalInboxSource);
    for (const [id, result] of [['unknown', '当前结论未确认'], ['delivered', '执行已结束，未确认验收通过'],
      ['incomplete', '暂未通过验收，不等于功能失败']]) {
      toggle('查看详情', card(id));
      check(card(id).querySelector('.inbox-brief').textContent.includes(result), 'structured current status wins over history and prose: ' + id);
      if (id === 'incomplete') check(card(id).textContent.includes('来源标明已截断'), 'known truncation is disclosed');
      toggle('查看详情', card(id));
    }
    window.acceptanceFixture = {
      app, check, card, disclosure, modal, list, evidence,
      get reads() { return reads; }, get copied() { return copied; },
      get legacyCopyAttempts() { return legacyCopyAttempts; }, denyClipboard() { denyCopy = true; },
      appendReview() {
        const order = orders[0];
        const at = '2026-12-14T04:00:00Z', run = 'synthetic-newer', text = '新一轮核对通过。';
        orders[0] = { ...order, verifiedAt: at, updatedAt: at, verificationRunId: run, verificationEvidence: text,
          verificationHistory: [...order.verificationHistory, { verdict: 'verified', evidence: text, at, verificationRunId: run }] };
      },
      clear() {
        restore(); if (clip) Object.defineProperty(navigator, 'clipboard', clip); else delete navigator.clipboard;
        if (exec) Object.defineProperty(document, 'execCommand', exec); else delete document.execCommand;
        app.smPanelState.activeWorkOrders = []; app.smPanelState.delegatedWorkOrders = [];
        app.decisionInboxModal.close();
        app.decisionInboxModal.forget(app.globalInboxSource);
        document.documentElement.dataset.theme = 'business'; delete window.acceptanceFixture;
      },
    };
  })()`);
  try {
    const open = `${fixture} .inbox-details > summary`;
    await activate(open, viewport > 768 ? 'Enter' : '');
    await evaluate(`(() => {
      const { check, card, disclosure, reads } = acceptanceFixture;
      const accepted = card('accepted');
      const top = disclosure('查看详情');
      check(top.open && accepted.querySelector('.inbox-brief').textContent.includes('发布环节待部署。')
        && accepted.querySelector('[data-release-stage="merged"]').textContent === '合并：已合并', 'first screen separates acceptance from release');
      const sections = [...top.querySelectorAll('.inbox-review summary')];
      check(accepted.querySelector('.inbox-review-result').textContent.includes('最近一轮 · 验收通过')
        && sections.length === 2 && sections[0].textContent.includes(new Date('2026-12-13T03:00:00Z').toLocaleString('zh-CN'))
        && sections[1].textContent.includes(new Date('2026-12-12T03:00:00Z').toLocaleString('zh-CN'))
        && sections.every((node) => !node.parentElement.open) && !accepted.querySelector('pre')
        && top.innerText.includes('只返回摘要') && reads === 0,
        'latest review and delivery summary visible on first open; older rounds still lazy: ' + JSON.stringify({
          summaries: sections.map((node) => [node.textContent, node.parentElement.open]),
          result: accepted.querySelector('.inbox-review-result').textContent,
          heavyContent: Boolean(accepted.querySelector('pre, .inbox-markdown')), reads,
        }));
    })()`);
    await evaluate(`(() => {
      const { check, card } = acceptanceFixture;
      const latest = card('accepted').querySelector('.inbox-latest-review');
      const body = latest.querySelector('.inbox-markdown');
      check(body?.getClientRects().length && body.querySelector('h1') && body.querySelector('strong') && body.querySelector('li') && body.querySelector('table')
        && body.querySelector('a')?.textContent === '示例报告', 'common Markdown renders in the latest evidence: ' + JSON.stringify({
          body: body && [...body.children].map((node) => node.tagName), link: body?.querySelector('a')?.textContent,
        }));
      check(!body.querySelector('img, iframe, script, .inline-file-link') && body.querySelectorAll('a').length === 1
        && !performance.getEntriesByType('resource').some(({ name }) => name.includes('evidence-image.invalid')
          || name.includes('evidence-frame.invalid')), 'untrusted text is inert and nothing external loads');
      const prior = card('accepted').querySelector('.inbox-review details');
      prior.open = true; prior.dispatchEvent(new Event('toggle'));
      check(prior.textContent.includes('已达到留存长度') && prior.textContent.includes('第二次没有提交完整的说明'),
        'older rounds show a scoped preview without changing the present verdict');
    })()`);
    const source = `${fixture} .inbox-details > details:last-child > summary`;
    await activate(source);
    await activate(`${fixture} button[aria-label="复制留存验收说明"]`, viewport > 768 ? 'Enter' : '');
    const metrics = await evaluate(`(async () => {
      const { app, check, card, disclosure, evidence, list } = acceptanceFixture;
      const source = disclosure('原始完整记录（含复制）');
      check(source.open && source.querySelector('pre').textContent === evidence && acceptanceFixture.copied === evidence,
        'raw display and clipboard retain exact returned CRLF, escaped newline and trailing spaces');
      check(acceptanceFixture.reads === 0, 'disclosing, formatting and copying did not request anything');
      const focused = card('accepted').querySelector('.inbox-latest-review .md-table-wrap');
      focused.focus(); list.scrollTop += 45;
      const scroll = list.scrollTop;
      const table = card('accepted').querySelector('.md-table-wrap');
      table.scrollLeft = 85;
      const tableScroll = table.scrollLeft;
      check(innerWidth > 768 || tableScroll > 0, 'narrow fixture exercises a nonzero horizontal offset');
      document.getElementById('sm-ledger-refresh-btn').click();
      await app.smPanelState.loadPromise;
      check(acceptanceFixture.reads === 1 && disclosure('查看详情').open
        && disclosure('原始完整记录（含复制）').open && document.activeElement === card('accepted').querySelector('.inbox-latest-review .md-table-wrap')
        && list.scrollTop === scroll && card('accepted').querySelector('.md-table-wrap').scrollLeft === tableScroll,
        'real ledger Refresh preserves disclosures, focus, vertical scrolling and the horizontal table offset');
      const metrics = [];
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = theme;
        const accepted = card('accepted');
        const table = accepted.querySelector('.md-table-wrap');
        metrics.push({
          theme,
          pageFits: document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth,
          cardFits: [list, accepted, ...accepted.querySelectorAll('details, .inbox-markdown, pre')]
            .every((node) => !node.clientWidth || node.scrollWidth <= node.clientWidth + 1),
          tableLocal: table.clientWidth <= accepted.clientWidth && table.tabIndex === 0
            && (innerWidth > 768 || table.scrollWidth > table.clientWidth),
          noInnerVerticalScroll: accepted.querySelector('pre').scrollHeight === accepted.querySelector('pre').clientHeight,
          targets: [...accepted.querySelectorAll('summary, button')].every((node) => !node.getClientRects().length
            || node.getBoundingClientRect().height >= 36),
        });
      }
      document.documentElement.dataset.theme = 'business';
      list.scrollTop = 0;
      return metrics;
    })()`);
    for (const row of metrics) {
      assert.ok(row.pageFits && row.cardFits && row.tableLocal && row.noInnerVerticalScroll && row.targets,
        `expanded details ${viewport}px: ${JSON.stringify(row)}`);
    }
    await capture(`acceptance-details-${viewport}`);
    await evaluate(`(async () => {
      const { app, check, card, disclosure } = acceptanceFixture;
      acceptanceFixture.denyClipboard();
      const raw = disclosure('原始完整记录（含复制）');
      raw.querySelector('button[aria-label="复制留存验收说明"]').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      check(raw.textContent.includes('复制失败，请选中文本手动复制') && !acceptanceFixture.legacyCopyAttempts,
        'strict source copy never reports success via the normalizing legacy path');
      const old = card('accepted').querySelector('.inbox-review details[open] > summary');
      const key = old.dataset.inboxFocus;
      old.focus();
      acceptanceFixture.appendReview();
      document.getElementById('sm-ledger-refresh-btn').click();
      await app.smPanelState.loadPromise;
      const moved = [...card('accepted').querySelectorAll('summary')].find((node) => node.dataset.inboxFocus === key);
      check(moved && moved === document.activeElement && moved.parentElement.open
        && card('accepted').querySelector('.inbox-latest-review').innerText.includes('新一轮核对通过') && acceptanceFixture.reads === 2,
        'a newer verdict does not steal focus or expanded state from the previous round');
    })()`);
  } finally {
    await evaluate('acceptanceFixture.clear()');
  }
}
