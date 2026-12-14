import assert from 'node:assert/strict';

export async function verifySuperMasterCollaboration(evaluate, viewport, { capture, pressEnter, tapSummary, setTimezone }) {
  await setTimezone('Asia/Shanghai');
  const saved = await evaluate(`(() => {
    const { state, smPanelState, renderMessages, setSuperMasterTestHooks } = layoutFixture;
    window.collaborationFixtureState = {
      sessions: state.sessions, activeSessionId: state.activeSessionId, messages: state.messages, roomWorkOrders: state.roomWorkOrders,
      autoScrollPinned: state.autoScrollPinned, messagePaging: state.messagePaging,
      expandedMessageDetails: state.expandedMessageDetails,
    };
    window.collaborationFixtureLedger = {
      activeWorkOrders: smPanelState.activeWorkOrders, delegatedWorkOrders: smPanelState.delegatedWorkOrders,
      pendingVerifications: smPanelState.pendingVerifications, ledgerFilter: smPanelState.ledgerFilter,
      error: smPanelState.error, loadPromise: smPanelState.loadPromise,
    };
    window.collaborationFixtureRequests = 0;
    window.restoreCollaborationFixture = setSuperMasterTestHooks({ api: async () => {
      window.collaborationFixtureRequests++;
      throw new Error('Collaboration rendering must not request anything');
    } });
    const sessionId = 'sm-collaboration-probe';
    const batch = (runId, status, result) => ({ role: 'system', sessionId, turnId: 'turn',
      messageId: 'smrun_' + runId, superMasterRun: { runId, status, createdAt: '2026-01-01T00:00:00Z',
        results: [{ hostId: 'same-node', ...result }] } });
    const first = batch('first', 'partial', { status: 'timeout', error: 'Super Master overall query deadline exceeded.',
      checkedAt: '2026-01-01T00:01:00Z' });
    first.seq = 3;
    first.superMasterRun.unavailableSources = first.superMasterRun.results;
    delete first.superMasterRun.results;
    const second = batch('second', 'completed', { status: 'ok', answer: 'Second batch reply [source](https://example.com/source)',
      checkedAt: '2026-01-01T00:00:00Z' });
    second.seq = 4;
    second.superMasterRun.relatedWorkOrders = [{ roomId: 'group', targetSessionId: 'execution' }];
    first.superMasterRun.relatedWorkOrders = second.superMasterRun.relatedWorkOrders;
    const linked = { workOrderId: 'linked', roomId: 'group', targetSessionId: 'execution', title: 'Linked task',
      status: 'completed', verificationStatus: 'pending_verification', bucket: 'in_flight' };
    smPanelState.activeWorkOrders = [linked, { ...linked, workOrderId: 'other', targetSessionId: 'unrelated' }];
    state.roomWorkOrders = new Map();
    state.sessions = [{ sessionId, hostId: 'host-0', isSuperMaster: true }];
    state.activeSessionId = sessionId;
    state.autoScrollPinned = false;
    state.expandedMessageDetails = new Map();
    state.messagePaging = { hasMore: false, viewingOlder: false };
    state.messages = [first, second];
    renderMessages();
    return innerWidth;
  })()`);
  assert.equal(saved, viewport);
  try {
    const initial = await evaluate(`(() => {
      const card = document.querySelector('.sm-collab-card');
      return { summaries: document.querySelectorAll('.sm-collab-summary').length, open: card.open,
        legacyErrors: (card.textContent.match(/Super Master overall query deadline exceeded\\./g) || []).length,
        timeoutReasons: card.querySelectorAll('.sm-source-empty.is-err').length,
        unknown: card.textContent.includes('执行状态未知'),
        offline: card.textContent.includes('离线'),
        linked: [...card.querySelectorAll('[data-collab-work-order]')].map((el) => el.dataset.collabWorkOrder),
        localTimes: card.querySelector('.sm-collab-batch-label').textContent.includes('08:00')
          && card.querySelector('.sm-source-time').textContent.includes('08:01') };
    })()`);
    console.log(`[collaboration ${viewport}px] ${JSON.stringify(initial)}`);
    assert.deepEqual(initial, { summaries: 1, open: true, legacyErrors: 0, timeoutReasons: 1,
      unknown: true, offline: false, linked: ['linked'], localTimes: true });
    assert.equal(await evaluate(`(() => {
      const card = document.querySelector('.sm-collab-card');
      return card.textContent.includes('执行：已完成') && card.textContent.includes('验收：待验收')
        && card.querySelectorAll('.sm-jump-btn[data-session-target="execution"]').length === 1;
    })()`), true);
    await evaluate(`document.querySelector('.sm-collab-summary').focus()`);
    await pressEnter();
    const collapsed = await evaluate(`(() => {
      const card = document.querySelector('.sm-collab-card');
      const summary = card.querySelector('summary');
      const stat = [...summary.querySelectorAll('.sm-collab-stat')];
      const css = getComputedStyle(summary, '::before');
      return { cards: document.querySelectorAll('.sm-collab-card').length, open: card.open,
        stats: stat.map((item) => item.textContent), warning: Boolean(summary.querySelector('.is-warn')),
        nowrap: stat.every((item) => getComputedStyle(item).whiteSpace === 'nowrap'),
        arrow: css.borderLeftWidth === '6px' && css.transform === 'none',
        fits: card.scrollWidth <= card.clientWidth + 1 };
    })()`);
    assert.deepEqual(collapsed, { cards: 1, open: false, stats: ['协作记录', '2 批', '1 回执', '1 未回执'],
      warning: true, nowrap: true, arrow: true, fits: true });
    await capture(`collaboration-${viewport}-collapsed`);
    await evaluate(`document.querySelector('.sm-collab-summary').focus()`);
    if (viewport <= 390) await tapSummary();
    else await pressEnter();
    const expanded = await evaluate(`(() => {
      const card = document.querySelector('.sm-collab-card');
      return { open: card.open, arrow: getComputedStyle(card.querySelector('summary'), '::before').transform !== 'none',
        fits: card.scrollWidth <= card.clientWidth + 1,
        batches: card.querySelectorAll('.sm-collab-body').length,
        timeout: card.querySelector('.sm-source-empty')?.textContent.includes('等待查询回执已超时'),
        answer: card.querySelector('.sm-source-quote')?.textContent.includes('Second batch reply'),
        counts: card.querySelector('.sm-collab-counts').textContent,
        jumps: card.querySelectorAll('.sm-jump-btn[data-session-target]').length };
    })()`);
    assert.deepEqual(expanded, { open: true, arrow: true, fits: true, batches: 2, timeout: true, answer: true,
      counts: '2 次来源核查 · 1 个已识别独立来源', jumps: 2 });
    await capture(`collaboration-${viewport}-expanded`);
    const updated = await evaluate(`(async () => {
      const app = layoutFixture;
      const { state, handleHubEvent } = app;
      const card = document.querySelector('.sm-collab-card');
      const summary = card.querySelector('summary');
      const link = card.querySelector('[data-run-id="second"] a[href]');
      const secondBatch = card.querySelectorAll('.sm-collab-body')[1];
      const [first, second] = state.messages;
      const history = structuredClone(state.messages);
      const run = { ...first.superMasterRun, status: 'completed', unavailableSources: [],
        results: [{ hostId: 'same-node', status: 'ok', answer: 'Late reply', checkedAt: '2026-01-01T00:01:30Z' }] };
      const emit = (run) => handleHubEvent({ type: 'super_master.run', sessionId: state.activeSessionId, payload: { run } });
      link.focus();
      emit(run); emit(run); emit(first.superMasterRun);
      handleHubEvent({ type: 'session.history', sessionId: state.activeSessionId, payload: { messages: history } });
      const late = card.open && document.activeElement === link && link.isConnected
        && card.querySelectorAll('.sm-collab-body')[1] === secondBatch && card.textContent.includes('Late reply')
        && summary.querySelector('.is-ok') && state.messages.length === 2;
      const answerLink = secondBatch.querySelector('a[href]');
      answerLink.focus();
      emit({ ...second.superMasterRun, completedAt: '2026-01-01T00:01:00Z',
        results: [...second.superMasterRun.results, { hostId: 'other-node', status: 'ok', answer: 'Another node' }] });
      const answerFocus = document.activeElement.matches('.sm-source-quote a[href]')
        && document.activeElement.getAttribute('href') === answerLink.getAttribute('href');
      const tail = Array.from({ length: 20 }, (_, i) => ({
        role: 'assistant', messageId: 'tail-' + i, seq: 5 + i, content: 'Later message ' + i,
      }));
      state.messages.push(...tail);
      state.messagePaging.hasMore = true;
      state.messagePaging.nextBeforeCursor = first.messageId;
      app.renderMessages();
      const pane = document.getElementById('messages');
      summary.focus({ preventScroll: true });
      pane.scrollTop += summary.getBoundingClientRect().top - pane.getBoundingClientRect().top + 5;
      const summaryOffset = () => summary.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      const before = summaryOffset();
      const restore = app.setSuperMasterTestHooks({ api: async () => ({ messages: [
        { messageId: 'other-turn', role: 'user', turnId: 'previous', seq: 1, content: 'Earlier message' },
        { ...second, seq: 2, messageId: 'smrun_earlier', superMasterRun: { ...second.superMasterRun, runId: 'earlier' } },
        first,
      ] }) });
      try {
        const currentSecondBatch = card.querySelector('[data-run-id="second"]');
        await app.loadEarlierMessages();
        const page = { open: card.open, same: card === document.querySelector('.sm-collab-card'),
          focus: document.activeElement === summary, batches: card.querySelectorAll('.sm-collab-body').length,
          sameBatch: currentSecondBatch === card.querySelector('[data-run-id="second"]'),
          anchored: before < 0 && before >= -6 && Math.abs(summaryOffset() - before) <= 1,
          fresh: card.textContent.includes('Late reply'), messages: state.messages.length - tail.length };
        const lastLink = card.querySelector('[data-run-id="second"] a[href]');
        lastLink.focus();
        state.messagePaging.viewingOlder = false;
        handleHubEvent({ type: 'session.history', sessionId: state.activeSessionId, payload: { messages: [
          ...state.messages, { messageId: 'barrier', seq: 3.5, role: 'assistant', turnId: 'turn', content: 'Between batches' },
        ] } });
        const split = document.querySelectorAll('.sm-collab-card');
        const splitFocus = split.length === 2 && split[1].open
          && document.activeElement === split[1].querySelector('a[href]');
        if (split[0].open) split[0].querySelector('summary').click();
        split[1].querySelector('summary').focus();
        state.messages = state.messages.filter((message) => message.messageId !== 'barrier');
        app.renderMessages();
        const merged = document.querySelector('.sm-collab-card');
        return { late: Boolean(late), answerFocus, page, split: splitFocus,
          merged: merged === card && merged.open && document.activeElement === summary };
      } finally {
        restore();
      }
    })()`);
    assert.deepEqual(updated, { late: true, answerFocus: true, page: { open: true, same: true, focus: true, batches: 3, sameBatch: true, anchored: true, fresh: true, messages: 4 },
      split: true, merged: true });
    assert.equal(await evaluate(`(() => {
      const card = document.querySelector('.sm-collab-card');
      card.querySelector('summary').click();
      return card.open;
    })()`), false);
    assert.equal(await evaluate(`(() => {
      const { state, smPanelState, renderMessages, buildSuperMasterRunCard, handleHubEvent } = layoutFixture;
      const success = { runId: 'success', status: 'completed', results: [{ status: 'ok', answer: 'Returned' }] };
      const empty = { status: 'completed', checkedCount: 0, okCount: 0, results: [] };
      const statuses = buildSuperMasterRunCard([{ status: 'partial', results: [
        { status: 'failed', error: 'Super Master synchronous wait deadline exceeded.' },
        { status: 'failed', failureReason: 'timeout' },
        { status: 'offline' }, { status: 'forbidden' }, { status: 'mcp_unavailable' }, { status: 'failed' },
        { status: 'timeout', executionState: 'confirmed_stopped', stages: { reply: 'storage_deadline' } },
        { status: 'pending', executionState: 'still_running' },
      ] }]).textContent;
      if (buildSuperMasterRunCard([success]).firstElementChild.open) throw new Error('Successful run should start collapsed');
      if (buildSuperMasterRunCard([empty]).textContent.includes('全部已回执')) throw new Error('Empty run must not claim success');
      if (!/离线/.test(statuses) || !/无权限/.test(statuses) || !/MCP 不可用/.test(statuses) || !/执行失败/.test(statuses)
          || (statuses.match(/等待查询回执已超时/g) || []).length !== 3 || /deadline exceeded|storage_deadline/.test(statuses)
          || !statuses.includes('执行状态：已确认停止') || !statuses.includes('执行状态：已报告启动，未确认停止')) {
        throw new Error('Failure types must be distinct and legacy and structured deadline reasons localized once each');
      }
      const [first, second] = state.messages.filter((msg) => msg.superMasterRun).slice(-2);
      const pending = { runId: 'pending', status: 'running', results: [{ status: 'pending', hostId: 'same-node' }],
        relatedWorkOrders: [{ roomId: 'different-room', targetSessionId: 'execution' }] };
      state.messages = [{ ...first, superMasterRun: success }, { ...second, turnId: 'next-turn', superMasterRun: pending }];
      renderMessages();
      const pendingCard = document.querySelectorAll('.sm-collab-card')[1];
      if (pendingCard.open) throw new Error('Pending run should start collapsed');
      const emitTimeout = (checkedAt) => handleHubEvent({ type: 'super_master.run', sessionId: state.activeSessionId,
        payload: { run: { ...pending, status: 'partial', results: [{ status: 'timeout', hostId: 'same-node', checkedAt }] } } });
      emitTimeout('2026-01-01T00:01:00Z');
      if (!pendingCard.open) throw new Error('A new exception should open automatically');
      pendingCard.querySelector('summary').click();
      emitTimeout('2026-01-01T00:02:00Z');
      if (pendingCard.open) throw new Error('An update should respect manual collapse');
      const orders = smPanelState.activeWorkOrders;
      smPanelState.activeWorkOrders = [...orders, { ...orders[0], workOrderId: 'ambiguous' }];
      try {
        const ambiguous = buildSuperMasterRunCard([{ ...success, relatedWorkOrders: [
          { roomId: 'group', targetSessionId: 'execution' }, { roomId: 'group' },
        ] }]);
        if (ambiguous.querySelector('[data-collab-work-order]')) throw new Error('Ambiguous or partial keys must not link');
      } finally {
        smPanelState.activeWorkOrders = orders;
      }
      return !document.querySelector('[data-collab-work-order]') && document.querySelectorAll('.sm-collab-card').length === 2
        && window.collaborationFixtureRequests === 0;
    })()`), true);
    const navigation = await evaluate(`(async () => {
      const { state, smPanelState, renderMessages, setSuperMasterTestHooks } = layoutFixture;
      const [linked, unrelated] = smPanelState.activeWorkOrders;
      const run = { runId: 'navigation', status: 'partial', relatedWorkOrders: [
        { roomId: linked.roomId, targetSessionId: linked.targetSessionId },
      ], results: [{ status: 'timeout' }] };
      state.messages.push({ role: 'system', messageId: 'navigation', turnId: 'navigation', superMasterRun: run });
      renderMessages();
      const button = document.querySelector('[data-collab-work-order="linked"]');
      const requests = [];
      const restore = setSuperMasterTestHooks({ api: async (route) => {
        requests.push(route);
        return { workOrders: [{ ...linked, verificationStatus: 'verified', bucket: 'completed_digest' }, unrelated ],
          offset: 0, total: 2, hasMore: false };
      } });
      try {
        button.focus();
        button.click();
        await smPanelState.loadPromise;
        await new Promise(requestAnimationFrame);
        const ledger = document.getElementById('sm-ledger-modal');
        const focusedOrder = ledger.querySelector('.is-focus-highlight')?.dataset.ledgerWoId;
        const linkFocus = document.activeElement.dataset.collabWorkOrder === 'linked';
        layoutFixture.renderSuperMasterLedgerList('other');
        return { requests, open: !ledger.classList.contains('hidden'), focusedOrder, linkFocus,
          unrelatedStillInLedger: Boolean(ledger.querySelector('[data-ledger-wo-id="other"]')),
          liveAcceptance: document.querySelector('.sm-collab-order')?.textContent.includes('验收：已验收') };
      } finally {
        document.getElementById('sm-ledger-close').click();
        restore();
      }
    })()`);
    assert.deepEqual(navigation, { requests: ['/api/super-master/work-orders?limit=100&offset=0&status=all'],
      open: true, focusedOrder: 'linked', linkFocus: true, unrelatedStillInLedger: true, liveAcceptance: true });
  } finally {
    await evaluate(`(() => {
      Object.assign(layoutFixture.state, window.collaborationFixtureState);
      Object.assign(layoutFixture.smPanelState, window.collaborationFixtureLedger);
      window.restoreCollaborationFixture();
      delete window.collaborationFixtureState;
      layoutFixture.renderMessages();
    })()`);
    await setTimezone('');
  }
}

export async function verifyMcpSourceFailureUi(evaluate, viewport) {
  await evaluate(`(() => {
    const app = layoutFixture;
    const { activeSessionId, selectedHostId } = app.state;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const failed = { hostId: 'other-host', displayName: 'Failed host', status: 'mcp_unavailable',
      failureReason: 'mcp_inventory_unknown', error: 'sign-in required', checkedAt: '2026-01-01T00:00:00Z' };
    const run = { runId: 'mixed', requiredMcp: 'synthetic-service', okCount: 1, unavailableCount: 1,
      unavailableSources: [failed], results: [
        { hostId: 'host-0', status: 'ok', answer: 'First answer retained' }, failed,
      ] };
    const pending = { hostId: 'other-host', displayName: 'Failed host', status: 'pending' };
    const nextRun = { runId: 'next', requiredMcp: 'synthetic-service', status: 'running',
      unavailableSources: [pending], results: [pending] };
    const mountCard = () => {
      const row = app.buildSuperMasterRunCard([run, nextRun]);
      document.getElementById('messages').appendChild(row);
      row.querySelector('details').open = true;
      return row;
    };
    app.state.selectedHostId = 'host-0';
    let row;
    try {
      row = mountCard();
      check(row.querySelector('.sm-source-quote').textContent.includes('First answer retained'), 'success receipt preserved');
      check(row.textContent.includes('Failed host') && row.textContent.includes('synthetic-service')
        && row.textContent.includes('MCP 不可用') && !/sign-in required|未登录/.test(row.textContent),
        'missing inventory renders no claim that login is required');
      const hint = row.querySelector('.sm-source-diagnosis button');
      check(row.querySelectorAll('button').length === 1 && hint.offsetHeight >= 36, 'only a touch-sized local action');
      check(row.querySelectorAll('.sm-collab-batch-label').length === 2
        && row.querySelectorAll('.sm-source-diagnosis').length === 1
        && row.textContent.includes('正在等待节点回执'), 'pending source in another batch has no failure action');
      check(row.scrollWidth <= row.clientWidth + 1, 'MCP source card fits viewport');
      hint.click(); hint.click();
      check(hint.getAttribute('aria-expanded') === 'true', 'repeat clicks only toggle local guidance');
      hint.click();
      check(hint.getAttribute('aria-expanded') === 'false' && row.querySelector('.sm-pill.is-warn'), 'ignore leaves receipt failed');
      const oldBatch = hint.closest('.sm-collab-body');
      row.remove(); row = mountCard();
      const replacement = row.querySelector('.sm-source-diagnosis button');
      check(replacement.getAttribute('aria-expanded') === 'false',
        'identical receipt preserves local dismissal across renders');
      check(app.findSuperMasterBatchFocus(oldBatch, replacement.closest('.sm-collab-body'), hint) === replacement,
        'focus returns only to the same receipt');
      failed.checkedAt = '2026-01-01T00:00:01Z';
      failed.status = 'timeout';
      failed.failureReason = 'timeout';
      row.remove(); row = mountCard();
      const newer = row.querySelector('.sm-source-diagnosis button');
      check(newer.getAttribute('aria-expanded') === 'true',
        'new receipt does not inherit dismissal');
      check(!app.findSuperMasterBatchFocus(oldBatch, newer.closest('.sm-collab-body'), hint),
        'new receipt does not inherit focus');
      check(app.state.activeSessionId === activeSessionId && app.state.selectedHostId === 'host-0',
        'local hint never selects or manages the current host');
    } finally {
      row?.remove();
      app.state.selectedHostId = selectedHostId;
    }
  })()`);
  console.log(`[verify-super-master-ui] ${viewport}px: mixed MCP receipts, scoped local dismissal and containment verified.`);
}

export async function verifySuperMasterUi(evaluate, viewport) {
  const result = await evaluate(`(async () => {
    const app = layoutFixture;
    const { state } = app;
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const saved = { sessions: state.sessions, activeSessionId: state.activeSessionId, messages: state.messages,
      queuedTurns: state.queuedTurns, sessionStreams: state.sessionStreams, selectedHostId: state.selectedHostId,
      streamingTurnId: state.streamingTurnId, sendingTurn: state.sendingTurn, selectedModel: state.selectedModel,
      messagePaging: state.messagePaging, autoScrollPinned: state.autoScrollPinned };
    const modal = document.getElementById('sm-policy-modal');
    const button = document.getElementById('sm-rollover-btn');
    const input = document.getElementById('prompt-input');
    const old = { sessionId: 'sm-ui-old', isSuperMaster: true, hostId: 'host-0', title: 'Super Master',
      updatedAt: new Date().toISOString() };
    const archived = { ...old, archivedAt: new Date().toISOString(), nextSessionId: 'sm-ui-new' };
    const next = { ...old, sessionId: 'sm-ui-new', previousSessionId: old.sessionId, hostId: 'host-1',
      superMasterRetiredTurns: [{ hostId: 'host-0', turnId: 'ui-auto-turn' }] };
    const compacted = { ...old, runnerEpoch: 2 };
    const compactMessage = { messageId: 'compact-ui', role: 'system', content: 'Compacted in place',
      compactMeta: { runnerEpoch: 2 } };
    let mode = 'busy', release, releaseSelection, calls = 0, selected = '', preview = '', turnEntered = false, selectionEntered = false;
    const pageRequests = [];
    let historyBarrier = null;
    let tail = 240;
    const restore = app.setSuperMasterTestHooks({
      api: async (path, options) => {
        if (path === '/api/super-master/policy') return {};
        if (path.startsWith('/api/sessions/sm-ui-old/messages?')) {
          const query = new URL(path, location.origin).searchParams;
          check(query.get('limit') === '60', 'history always requests a bounded 60-message page');
          const end = query.has('before') ? Number(query.get('before').slice(1)) - 1 : tail;
          pageRequests.push(path);
          const messages = Array.from({ length: 60 }, (_, i) => ({ messageId: 'm' + (end - 59 + i),
            seq: end - 59 + i, role: i % 2 ? 'assistant' : 'user', content: ('History ' + (end - 59 + i) + '\\n').repeat(8) }));
          if (historyBarrier) await historyBarrier;
          return { session: compacted, messages, hasMore: end > 60, nextBeforeCursor: messages[0].messageId, totalCount: tail };
        }
        if (path === '/api/super-master/session/compact') {
          calls++;
          check(JSON.parse(options.body).sessionId === old.sessionId, 'rollover submits exact active session');
          if (mode === 'busy') throw new Error('Current turn is still active');
          if (mode === 'defer') await new Promise((resolve) => { release = resolve; });
          return { session: compacted, previousSession: old, notice: 'Context compacted', message: compactMessage };
        }
        if (path.endsWith('/turns')) {
          turnEntered = true;
          if (mode === 'auto-defer') await new Promise((resolve) => { release = resolve; });
          return {
          turnId: 'ui-auto-turn', session: next, previousSession: archived,
          message: { messageId: 'ui-auto-user', sessionId: next.sessionId, role: 'user', content: 'Automatic phase instruction' },
          systemMessages: [{ messageId: 'ui-notice', role: 'system', content: 'Failover notice' }],
          };
        }
        throw new Error('Unexpected request: ' + path);
      },
      selectSession: async (id) => {
        app.saveDraft(state.activeSessionId, input.value);
        selected = id; state.activeSessionId = id; state.messages = [];
        app.restoreDraft(id, { replace: true });
        if (mode === 'auto-defer' && id === next.sessionId) {
          selectionEntered = true;
          await new Promise((resolve) => { releaseSelection = resolve; });
        }
      },
      showTurnRailPreview: (_title, text) => { preview = text; },
    });
    try {
      state.sessions = [old]; state.activeSessionId = old.sessionId; state.messages = [];
      state.queuedTurns = [{ id: 'keep', sessionId: old.sessionId, prompt: 'Preserve queued instruction' }];
      state.sessionStreams = new Map(); state.streamingTurnId = null; state.sendingTurn = false;
      state.selectedModel = '';
      input.value = 'Preserve draft through rollover';
      await app.openSuperMasterPolicyModal();
      await app.rolloverSuperMasterSession();
      check(state.activeSessionId === old.sessionId && !button.disabled, 'busy rollover keeps current session and re-enables button');
      check(document.getElementById('sm-policy-error').textContent.includes('still active'), 'busy failure is explicit');
      mode = 'defer';
      const pending = app.rolloverSuperMasterSession();
      await Promise.resolve();
      check(button.disabled, 'manual rollover disables duplicate submissions');
      button.click();
      check(calls === 2, 'double-click never submits a second rollover');
      release(); await pending;
      check(selected === '' && state.activeSessionId === old.sessionId && preview === 'Context compacted',
        'compaction never selects another session or reconnects its subscription');
      check(input.value.includes('Preserve draft'), 'manual compaction preserves composer draft');
      check(state.queuedTurns[0].sessionId === old.sessionId, 'queue remains attached to the permanent session');
      check(!state.sessions.find((s) => s.sessionId === old.sessionId).archivedAt, 'current history is never archived');
      check(document.querySelector('.context-compact-divider')?.textContent === 'Compacted in place', 'compaction divider rendered in the same stream');
      state.sessions.push({ ...archived, sessionId: 'sm-ui-history' });
      await app.openSuperMasterPolicyModal();
      const history = document.getElementById('sm-history-select');
      check([...history.options].some((option) => option.value === 'sm-ui-history'), 'legacy archive remains reachable in settings');
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = theme;
        const box = modal.querySelector('.modal-card').getBoundingClientRect();
        check(box.left >= 0 && box.right <= innerWidth, 'settings modal fits viewport');
        check(button.getBoundingClientRect().height >= 32, 'rollover touch target');
        check(![modal.querySelector('.sm-modal-body'), button, history].some((node) => node.scrollWidth > node.clientWidth + 1),
          'no rollover/settings horizontal overflow: ' + theme);
      }
      modal.classList.add('hidden');
      state.messages = [];
      state.queuedTurns = [];
      state.messagePaging = { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false };
      state.autoScrollPinned = true;
      await app.loadMessages(old.sessionId);
      check(state.messages.length === 60 && state.messages[0].messageId === 'm181',
        'opens only the latest 60 messages: ' + JSON.stringify({ count: state.messages.length, first: state.messages[0]?.messageId, active: state.activeSessionId, requests: pageRequests }));
      const scroller = document.getElementById('messages');
      scroller.scrollTop = 300;
      const anchor = [...scroller.children].find((row) => row.dataset.renderKey?.includes(':message:')
        && row.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top);
      const anchorKey = anchor.dataset.renderKey, anchorTop = anchor.getBoundingClientRect().top;
      await app.loadEarlierMessages();
      const restored = [...scroller.children].find((row) => row.dataset.renderKey === anchorKey);
      check(Math.abs(restored.getBoundingClientRect().top - anchorTop) <= 1, 'prepending history preserves the visible scroll anchor');
      check(state.messages.length === 120 && state.messages[0].messageId === 'm121', 'older page is prepended without duplicates');
      await app.loadEarlierMessages(); await app.loadEarlierMessages();
      check(state.messages.length === 180 && state.messagePaging.hasNewer, 'history rendering stays bounded at 180 messages');
      check(!state.messagePaging.hasMore && document.querySelector('[data-message-page="latest"]'), 'bounded history exposes return-to-latest navigation');
      document.querySelector('[data-message-page="latest"]').click();
      for (let i = 0; state.messages.length !== 60 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      check(state.messages[0]?.messageId === 'm181', 'return-to-latest restores the current tail');
      check(pageRequests.some((path) => path.includes('before=m181')), 'older-page cursor is exclusive and exact');
      const retained = document.querySelector('[data-render-key="' + old.sessionId + ':message:m181"]');
      app.handleHubEvent({ type: 'session.message', sessionId: old.sessionId, hostId: old.hostId,
        payload: { message: { messageId: 'live-tail', seq: 241, role: 'user', content: 'New live message' } } });
      check(state.messages.at(-1).messageId === 'live-tail', 'realtime appends to the live tail');
      check(document.querySelector('[data-render-key="' + old.sessionId + ':message:m181"]') === retained,
        'appending a new page or realtime message retains existing DOM rows');
      tail = 480;
      await app.loadMessages(old.sessionId, { isPoll: true });
      check(state.messages.length === 180 && state.messages[0].messageId === 'm301'
        && state.messages.at(-1).messageId === 'm480', 'a long reconnect opens a bounded contiguous latest window');
      check(state.messages.every((message, index) => !index || message.seq === state.messages[index - 1].seq + 1),
        'no gaps or duplicates after reconnecting beyond one page');
      await app.loadEarlierMessages();
      const historicalIds = state.messages.map((message) => message.messageId).join(',');
      state.messagePaging.hasNewer = false;
      app.renderMessages();
      check(!document.querySelector('[data-message-page="latest"]'), 'fixture starts without a newer-message control');
      tail = 540;
      await app.loadMessages(old.sessionId, { isPoll: true });
      check(state.messages.map((message) => message.messageId).join(',') === historicalIds,
        'polling never splices a disconnected latest page into an older window');
      check(document.querySelector('[data-message-page="latest"]'), 'polling renders return-to-latest even when visible messages are unchanged');
      app.handleHubEvent({ type: 'session.history', sessionId: old.sessionId,
        payload: { messages: [{ messageId: 'native-new', role: 'assistant', content: 'New native history' }] } });
      check(state.messages.map((message) => message.messageId).join(',') === historicalIds && state.messagePaging.hasNewer,
        'native history respects the bounded older window');
      state.sessionStreams.clear(); state.streamingTurnId = null;
      app.handleHubEvent({ type: 'turn.delta', sessionId: old.sessionId, hostId: old.hostId, turnId: 'obsolete-epoch',
        payload: { participantId: 'sm_epoch_1', delta: 'Obsolete epoch output' } });
      check(!state.sessionStreams.has(old.sessionId), 'late prior-epoch realtime cannot revive a retired context');
      state.messagePaging.viewingOlder = false;
      state.messages = [
        { messageId: 'hub-1', seq: 1, role: 'user', content: 'Repeated instruction' },
        { messageId: 'hub-2', seq: 2, role: 'user', content: 'Repeated instruction' },
        { messageId: 'hub-3', seq: 3, role: 'assistant', content: 'Native reply' },
      ];
      app.handleHubEvent({ type: 'session.history', sessionId: old.sessionId,
        payload: { messages: [
          { messageId: 'native-1', role: 'user', content: 'Repeated instruction' },
          { messageId: 'native-2', role: 'user', content: 'Repeated instruction' },
          { messageId: 'native-3', role: 'assistant', content: 'Native reply' },
        ] } });
      check(state.messages.map((message) => message.messageId).join(',') === 'hub-1,hub-2,hub-3',
        'native aliases reconcile one-to-one without duplicating or collapsing canonical durable messages');
      const originalQueueRequest = app.serverQueue.request;
      const queueReleases = new Map();
      let releaseHistory;
      historyBarrier = new Promise((resolve) => { releaseHistory = resolve; });
      app.serverQueue.request = (id) => new Promise((resolve) => queueReleases.set(id, resolve));
      try {
        state.activeSessionId = 'sm-ui-obsolete';
        state.messagePaging = {};
        const obsoleteLoad = app.loadMessages('sm-ui-obsolete');
        state.activeSessionId = old.sessionId;
        state.messages = [];
        state.messagePaging = {};
        const activePaging = state.messagePaging;
        const requestsBefore = pageRequests.length;
        const currentLoad = app.loadMessages(old.sessionId);
        queueReleases.get(old.sessionId)();
        for (let i = 0; pageRequests.length === requestsBefore && i < 10; i++) await Promise.resolve();
        check(pageRequests.length > requestsBefore, 'current history starts before the old queue refresh resolves');
        queueReleases.get('sm-ui-obsolete')();
        await obsoleteLoad;
        releaseHistory();
        await currentLoad;
        check(activePaging.requestId === 1 && state.messages.length === 60
          && state.messages[0].messageId === 'm481', 'old-session queue refresh cannot invalidate current history');
      } finally {
        releaseHistory();
        historyBarrier = null;
        app.serverQueue.request = originalQueueRequest;
      }
      await app.openSuperMasterPolicyModal();
      history.value = 'sm-ui-history'; history.dispatchEvent(new Event('change'));
      check(selected === 'sm-ui-history', 'history selector opens the legacy archived session');
      state.sessions = [old]; state.activeSessionId = old.sessionId; state.messages = [];
      state.queuedTurns = []; input.value = '';
      mode = 'auto-defer';
      const sending = app.dispatchTurn({ prompt: 'Automatic phase instruction' });
      for (let i = 0; !turnEntered && i < 10; i++) await Promise.resolve();
      check(turnEntered, 'turn submission is pending');
      input.value = 'New instruction typed while sending';
      release();
      for (let i = 0; !selectionEntered && i < 10; i++) await Promise.resolve();
      check(selectionEntered, 'successor loading remains pending');
      check(input.value === 'New instruction typed while sending', 'transferred draft is ready before successor loading');
      input.value = 'Newer instruction typed while successor loads';
      releaseSelection(); await sending;
      check(state.activeSessionId === next.sessionId, 'automatic rollover follows the returned session');
      check(input.value === 'Newer instruction typed while successor loads', 'automatic rollover never overwrites newer input after selection');
      input.value = ''; app.restoreDraft(next.sessionId, { replace: true });
      check(input.value === 'Newer instruction typed while successor loads', 'new phase draft survives reload');
      check(state.messages.some((m) => m.messageId === 'ui-auto-user'), 'automatic rollover keeps persisted user instruction');
      check(state.messages.some((m) => m.messageId === 'ui-notice'), 'failover notice is shown in chat');
      check(state.sessionStreams.get(next.sessionId)?.turnId === 'ui-auto-turn', 'stream belongs to the new session');
      check(!state.sessionStreams.has(old.sessionId), 'retired stream is removed');
      app.handleHubEvent({ type: 'turn.delta', sessionId: next.sessionId, hostId: 'host-0',
        turnId: 'ui-auto-turn', payload: { delta: 'Obsolete response' } });
      check(!state.sessionStreams.get(next.sessionId).text.includes('Obsolete'), 'old host attempt is fenced');
      app.handleHubEvent({ type: 'turn.delta', sessionId: next.sessionId, hostId: 'host-1',
        turnId: 'ui-auto-turn', payload: { delta: 'Replacement host progress' } });
      check(state.sessionStreams.get(next.sessionId).text.includes('Replacement host progress'),
        'replacement host streams even when it shares the retired attempt turn ID');
      app.renderSessions();
      check(document.querySelectorAll('.sm-entry-btn').length === 1, 'one primary Super Master entry');
      return { calls, width: innerWidth };
    } finally {
      restore(); Object.assign(state, saved);
      modal.classList.add('hidden');
      input.value = '';
      document.documentElement.dataset.theme = 'business';
      app.renderSessions(); app.renderMessages(); app.renderStreamingControls();
    }
  })()`);
  assert.equal(result.calls, 2);
  assert.equal(result.width, viewport);
  console.log(`[verify-web-mobile] Super Master ${viewport}px: in-place compaction, duplicate/busy guards, draft/queue preservation, legacy-server compatibility, failover and 3-theme containment verified.`);
}
