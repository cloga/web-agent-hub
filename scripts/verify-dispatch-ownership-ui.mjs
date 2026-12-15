import assert from 'node:assert/strict';

export async function verifyDispatchOwnershipUi(evaluate, viewport) {
  const count = await evaluate(`(() => {
    const { state, renderMessages, handleHubEvent, smPanelState } = layoutFixture;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const previous = {
      sessionId: state.activeSessionId, messages: state.messages, sessions: state.sessions,
      theme: document.documentElement.dataset.theme, adapter: state.hosts[0].adapterType,
      activeWorkOrders: smPanelState.activeWorkOrders, pendingReplyTo: state.pendingReplyTo,
      delegatedWorkOrders: smPanelState.delegatedWorkOrders,
    };
    const sessionId = 'dispatch-ownership-room';
    const cases = [
      [{ status: 'failed', verificationStatus: 'verifying' }, '系统自动验收中 · 无需介入'],
      [{ status: 'failed', verificationStatus: 'rejected' }, '已打回自动返工 · 无需介入'],
      [{ status: 'failed', verificationStatus: 'escalated', supersededByWorkOrderId: 'new' }, '已由新单接管 · 无需介入'],
      [{ status: 'running' }, '系统自动推进中'],
      [{ status: 'queued' }, '系统自动推进中'],
      [{ status: 'completed', verificationStatus: 'verified' }, '系统已验收闭环'],
      [{ status: 'blocked', verificationStatus: 'escalated', pendingHumanApproval: true,
        humanResolvedAt: '2026-12-12T00:00:00Z' }, '已归档'],
      [{ status: 'failed', verificationStatus: 'pending_delivery' }, '待系统自动验收接管'],
      [{ status: 'blocked', verificationStatus: '' }, '待系统自动验收接管'],
      [{ status: 'failed', verificationStatus: 'escalated' }, '需你介入 · 已入待你拍板'],
      [{ status: 'completed', verificationStatus: 'verified', pendingHumanApproval: true }, '需你介入 · 已入待你拍板'],
      [{ status: 'completed' }, ''],
      [{ status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1, bucket: 'needs_decision' }, '需你介入 · 已入待你拍板'],
      [{ status: 'failed', verificationStatus: 'escalated', bucket: 'completed_digest' }, '已归档'],
      [{ status: 'failed', verificationStatus: 'escalated', bucket: 'completed_digest', autoArchivedReason: 'superseded' }, '已由新单接管 · 无需介入'],
      [{ status: 'failed', verificationStatus: 'escalated', bucket: 'completed_digest', humanResolvedAt: 'resolved' }, '已归档'],
      [{ status: 'running', verificationStatus: 'escalated', bucket: 'in_flight' }, '系统自动推进中'],
    ];
    const separate = (messages) => messages.flatMap((message, index) => index
      ? [{ role: 'assistant', messageId: 'separator-' + index, content: 'Between notices' }, message]
      : [message]);
    let checks = 0;
    state.sessions = [...previous.sessions, { sessionId, kind: 'room', participants: [] }];
    state.activeSessionId = sessionId;
    try {
      document.querySelectorAll('.modal-backdrop').forEach((el) => el.classList.add('hidden'));
      document.querySelector('.sidebar').classList.remove('open');
      for (const adapter of ['dsh', 'copilot-cli']) {
        state.hosts[0].adapterType = adapter;
        state.roomWorkOrders.delete(sessionId);
        state.messages = separate(cases.map(([fields], index) => ({
          role: 'system', messageId: 'ownership-' + index,
          dispatchMeta: { workOrderId: 'ownership-' + index,
            kind: index % 2 ? 'work_order_summary' : 'work_order',
            title: '<script>unsafe</script> ' + 'Long task title without separators'.repeat(8),
            status: fields.status, ...(index % 2 ? { summary: fields } : fields) },
        })));
        for (const theme of ['tech', 'business', 'playful']) {
          document.documentElement.dataset.theme = theme;
          renderMessages();
          for (let index = 0; index < cases.length; index++) {
            const row = document.querySelector('[data-work-order-id="ownership-' + index + '"]');
            const badge = row?.querySelector('.dispatch-ownership-pill');
            check(badge && badge.textContent === cases[index][1], 'initial badge ' + index);
            check(badge.previousElementSibling.matches('.wo-status-pill'), 'ownership follows existing status');
            check(badge.classList.contains('hidden') === !cases[index][1], 'unknown handling hidden');
            check(badge.classList.contains('is-human') === cases[index][1].includes('需你介入'), 'warning only for human decisions');
            for (const el of [row, row.querySelector('.dispatch-notice-card'), badge.parentElement, badge]) {
              if (!el.getClientRects().length) continue;
              check(el.scrollWidth <= el.clientWidth + 1, 'no horizontal overflow: ' + el.className);
              const box = el.getBoundingClientRect();
              check(box.left >= 0 && box.right <= innerWidth, 'notice fits viewport');
            }
            check(!row.querySelector('script'), 'metadata remains text');
            const card = row.querySelector('.dispatch-notice-card');
            check(!row.closest('details') && card.firstElementChild.matches('.dispatch-notice-text')
              && getComputedStyle(card).borderTopLeftRadius !== '999px'
              && Math.abs(card.clientWidth - row.clientWidth) <= 2, 'standalone notice is compact and full width');
            const quote = row.querySelector('[aria-label="引用该派单"]');
            check(quote && quote.parentElement.classList.contains('dispatch-notice-actions'), 'quote next to jump');
            check(row.dataset.messageId === 'ownership-' + index, 'notice message anchor');
            check(quote.getBoundingClientRect().height >= 30, 'quote touch target');
            quote.click();
            check(state.pendingReplyTo?.messageId === row.dataset.messageId, 'click selects quote without sending');
            check(state.pendingReplyTo.senderName === '派单', 'dispatch sender label');
            check(state.pendingReplyTo.snippet.includes('ownership-' + index), 'quote retains work order ID');
            check(document.activeElement.id === 'prompt-input', 'quote focuses composer');
            document.querySelector('.reply-quote-main').click();
            check(row.classList.contains('is-jump-highlight'), 'quote banner locates and highlights notice');
            checks++;
          }
          const system = getComputedStyle(document.querySelector('[data-work-order-id="ownership-0"] .dispatch-ownership-pill'));
          const human = getComputedStyle(document.querySelector('[data-work-order-id="ownership-9"] .dispatch-ownership-pill'));
          check(system.color !== human.color && system.backgroundColor !== human.backgroundColor
            && Number(human.fontWeight) > Number(system.fontWeight), 'human warning differs in every theme');
          check(document.documentElement.scrollWidth <= innerWidth, 'no page overflow');
        }
        const row = document.querySelector('[data-work-order-id="ownership-0"]');
        const card = row.querySelector('.dispatch-notice-card');
        const badge = row.querySelector('.dispatch-ownership-pill');
        const states = [
          [{ status: 'failed', verificationStatus: 'escalated' }, '需你介入 · 已入待你拍板', true],
          [{ status: 'running', verificationStatus: 'pending_delivery', pendingHumanApproval: false }, '系统自动推进中', false],
          [{ status: 'blocked', verificationStatus: 'escalated', humanResolvedAt: 'resolved' }, '已归档', false],
          [{ status: 'blocked', verificationStatus: 'escalated', humanResolvedAt: null, supersededByWorkOrderId: 'next' }, '已由新单接管 · 无需介入', false],
          [{ status: 'completed', verificationStatus: '', humanResolvedAt: null, supersededByWorkOrderId: '' }, '', false],
        ];
        states.forEach(([fields, label, human], index) => {
          const workOrder = { workOrderId: 'ownership-0', title: 'Updated dispatch',
            ...fields, updatedAt: '2026-12-12T00:00:0' + (index + 1) + 'Z' };
          handleHubEvent({ type: 'room.work_order', sessionId, payload: { workOrder } });
          check(row.querySelector('.dispatch-notice-card') === card
            && row.querySelector('.dispatch-ownership-pill') === badge, 'realtime updates existing DOM');
          check(badge.textContent === label && badge.classList.contains('is-human') === human, 'realtime ownership/clear');
          check(badge.classList.contains('hidden') === !label, 'realtime clears stale ownership');
          check(row.querySelector('.wo-status-pill').classList.contains('is-' + fields.status), 'existing status still updates');
          row.querySelector('[aria-label="引用该派单"]').click();
          check(state.pendingReplyTo.snippet.startsWith('[' + row.querySelector('.wo-status-pill').textContent + ']'),
            'quote click reads realtime status');
          checks++;
        });
        state.messages = separate([
          { role: 'system', messageId: 'meta-notice', workOrderMeta: {
            workOrderId: 'meta-order', title: 'Legacy work order', status: 'blocked', targetHostIds: ['executor'] } },
          { role: 'system', messageId: 'session-notice', dispatchMeta: {
            sessionId: 'execution', hostId: 'executor', workspaceTitle: 'Workspace' } },
          { role: 'system', dispatchMeta: { sessionId: 'execution', hostId: 'executor' } },
        ]);
        renderMessages();
        for (const id of ['meta-notice', 'session-notice']) {
          const row = document.querySelector('.dispatch-notice-row[data-message-id="' + id + '"]');
          const actions = row.querySelector('.dispatch-notice-actions');
          check(actions.children.length === 2, 'both notice variants retain jump and quote');
          const jumpBox = actions.firstElementChild.getBoundingClientRect();
          const quoteBox = actions.lastElementChild.getBoundingClientRect();
          check(jumpBox.top === quoteBox.top && jumpBox.right <= quoteBox.left, 'actions stay side by side');
          check(row.scrollWidth <= row.clientWidth + 1 && quoteBox.right <= innerWidth, 'variant fits viewport');
          actions.lastElementChild.click();
          check(state.pendingReplyTo.messageId === id, 'variant quotes correct message');
          document.querySelector('.reply-quote-main').click();
          check(row.classList.contains('is-jump-highlight'), 'variant highlight');
          checks++;
        }
        check(document.querySelectorAll('[aria-label="引用该派单"]').length === 2, 'unanchored notice has no broken quote action');
        checks++;
        state.roomWorkOrders.delete(sessionId);
      }
      const first = { role: 'system', messageId: 'group-first', workOrderMeta: {
        workOrderId: 'group-first', title: 'First dispatch', status: 'running' } };
      const second = { role: 'system', messageId: 'group-second', dispatchMeta: {
        workOrderId: 'group-second', title: 'Second dispatch', status: 'blocked' } };
      const third = { role: 'system', messageId: 'group-third', dispatchMeta: {
        workOrderId: 'group-third', title: 'Third dispatch', status: 'failed', verificationStatus: 'escalated' } };
      const run = { runId: 'group-check', status: 'completed', checkedCount: 2, okCount: 2,
        results: [{ hostId: 'missing', status: 'ok', answer: '未查到：缺工具，无法核查。' },
          { hostId: 'found', status: 'ok', answer: '已核实。' }],
        relatedWorkOrders: [{ roomId: 'fixture-group' }] };
      const reply = { role: 'assistant', messageId: 'group-reply', content: 'Between activity groups' };
      const last = { ...first, messageId: 'group-last', workOrderMeta: { ...first.workOrderMeta, workOrderId: 'group-last' } };
      const receipt = { role: 'system', messageId: 'smrun_group-check', superMasterRun: run };
      for (const theme of ['tech', 'business', 'playful']) {
        state.messages = [first, receipt, second, third, reply, last];
        document.documentElement.dataset.theme = theme;
        renderMessages();
        const group = document.querySelector('.sm-collab-card');
        const summary = group?.querySelector('summary');
        check(group && !group.open && /协查 1 批.*派单 3 条/.test(summary.textContent), 'mixed group starts collapsed');
        check(group.parentElement.nextElementSibling?.dataset.messageId === 'group-reply'
          && !document.querySelector('[data-message-id="group-last"]').closest('details'), 'a reply stays between activities');
        check(['需你介入', '阻塞', '失败', '未查全'].every((label) => summary.textContent.includes(label)),
          'collapsed header exposes every actionable state');
        check(group.clientHeight <= summary.offsetHeight + 1, 'collapsed contents occupy no timeline space');
        summary.click();
        const rows = [...group.querySelectorAll('.dispatch-notice-row, .sm-collab-body')];
        check(rows.map((row) => row.dataset.messageId || row.dataset.runId).join(',') ===
          'group-first,group-check,group-second,group-third', 'expansion preserves timeline order');
        const missing = group.querySelector('[data-host-id="missing"]');
        check(missing.querySelector('.sm-pill.is-warn') && missing.textContent.includes('缺工具')
          && !summary.textContent.includes('全部已回执'), 'negative receipt remains readable, not green');
        check(group.querySelector('[data-host-id="found"] .sm-pill.is-ok'), 'positive receipt stays green');
        for (const el of [group, summary, ...rows]) {
          const box = el.getBoundingClientRect();
          check(box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1, 'group fits ' + theme);
        }
        rows[2].querySelector('[aria-label="引用该派单"]').click();
        group.open = false;
        document.querySelector('.reply-quote-main').click();
        check(group.open && rows[2].classList.contains('is-jump-highlight')
          && state.pendingReplyTo.messageId === 'group-second', 'quote jump opens and highlights the correct dispatch');
        const focus = group.querySelector('.sm-jump-btn');
        focus.focus();
        handleHubEvent({ type: 'room.work_order', sessionId, payload: { workOrder: {
          workOrderId: 'group-first', status: 'failed', verificationStatus: 'escalated', updatedAt: new Date().toISOString(),
        } } });
        check(document.activeElement === focus && /需你介入[^·]*2/.test(summary.textContent),
          'realtime ownership refresh updates the visible count without moving focus');
        handleHubEvent({ type: 'super_master.run', sessionId, payload: { run: {
          ...run, completedAt: new Date().toISOString(), checkedCount: 3,
          results: [...run.results, { hostId: 'failure', status: 'forbidden' }],
        } } });
        const currentFocus = group.querySelector('.sm-jump-btn');
        check(group.open && document.activeElement === currentFocus && rows[2].isConnected
          && rows[2].classList.contains('is-jump-highlight')
          && summary.textContent.includes('核查异常'), 'late receipt preserves focus and dispatch while exposing the new error');
        state.roomWorkOrders.delete(sessionId);
        group.open = false;
        checks++;
      }
    } finally {
      state.roomWorkOrders.delete(sessionId);
      state.activeSessionId = previous.sessionId;
      state.messages = previous.messages;
      state.pendingReplyTo = previous.pendingReplyTo;
      state.sessions = previous.sessions;
      state.hosts[0].adapterType = previous.adapter;
      smPanelState.activeWorkOrders = previous.activeWorkOrders;
      smPanelState.delegatedWorkOrders = previous.delegatedWorkOrders;
      document.documentElement.dataset.theme = previous.theme || 'tech';
      renderMessages();
    }
    return checks;
  })()`);
  assert.equal(count, 121, `${viewport}px: standalone and grouped dispatches, ownership, realtime and quote jumps`);
  console.log(`[verify-dispatch-ownership-ui] ${viewport}px: standalone/mixed notices, exposed warnings, quote jumps, realtime focus and three-theme containment passed.`);
}
