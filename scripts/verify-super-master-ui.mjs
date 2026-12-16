import assert from 'node:assert/strict';

let nativeReplayQueueVersion = 0;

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
        legacyErrors: card.textContent.split('Super Master overall query deadline exceeded.').length - 1,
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
        const keys = [...split].map((details) => details.dataset.collapseKey);
        if (!keys.every(Boolean) || new Set(keys).size !== keys.length) throw new Error('Split cards must have distinct disclosure keys');
        const splitFocus = split.length === 2 && split[1].open
          && document.activeElement === split[1].querySelector('a[href]');
        if (split[0].open) split[0].querySelector('summary').click();
        split[1].querySelector('summary').focus();
        state.messages = state.messages.filter((message) => message.messageId !== 'barrier');
        app.renderMessages();
        const merged = document.querySelector('.sm-collab-card');
        return { late: Boolean(late), answerFocus, page, split: splitFocus,
          merged: merged === card && merged.dataset.collapseKey === keys[0] && merged.open && document.activeElement === summary };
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
    const rework = await evaluate(`(() => {
      const { state, smPanelState, buildSuperMasterRunCard } = layoutFixture;
      const timedOut = [
        ['confirmed_stopped', '执行状态：已确认停止'],
        ['still_running', '执行状态：已报告启动，未确认停止'],
        ['unknown', '执行状态未知'],
      ].map(([executionState, expected]) => {
        const card = buildSuperMasterRunCard([{ requiredMcp: 'synthetic-service', status: 'partial',
          results: [{ status: 'timeout', executionState, error: 'Super Master overall query deadline exceeded.' }] }]);
        const diagnosis = card.querySelector('.sm-source-diagnosis').textContent;
        return diagnosis.split('等待查询回执已超时。').length === 2 && !/停止|deadline|离线/.test(diagnosis)
          && diagnosis.includes('不会改动宿主或重新发送消息') && card.textContent.includes(expected);
      });
      const [linked, unrelated] = smPanelState.activeWorkOrders;
      const sessions = state.sessions;
      const roomOrders = state.roomWorkOrders;
      const secondary = { sessionId: 'secondary', workOrderId: linked.workOrderId, workOrderRoomId: linked.roomId };
      const resolve = (targetSessionId) => Array.from(buildSuperMasterRunCard([{ status: 'partial',
        relatedWorkOrders: [{ roomId: linked.roomId, targetSessionId }],
      }]).querySelectorAll('[data-collab-work-order]'), (button) => button.dataset.collabWorkOrder);
      try {
        state.sessions = [...sessions, secondary, { ...secondary, sessionId: 'wrong-room', workOrderRoomId: 'another-room' },
          { sessionId: 'verifier', targetWorkOrderId: linked.workOrderId, targetWorkOrderRoomId: linked.roomId },
          { ...secondary, sessionId: 'recovered-session', workOrderId: 'recovered' }];
        const cachedSession = resolve('secondary');
        state.roomWorkOrders = new Map([[linked.roomId, [
          { ...linked, nodes: { node: { execSessionId: 'room-only' } } },
          { ...linked, workOrderId: 'recovered', targetSessionId: 'recovered-session', recoveredFromSession: true },
        ]]]);
        const roomNode = resolve('room-only');
        const duplicateSnapshot = resolve(linked.targetSessionId);
        const untrusted = ['wrong-room', 'verifier', 'recovered-session'].flatMap(resolve);
        smPanelState.activeWorkOrders = [linked, { ...unrelated, targetSessionId: 'secondary' }];
        return { timedOut, cachedSession, roomNode, duplicateSnapshot, untrusted, conflictingEvidence: resolve('secondary') };
      } finally {
        state.sessions = sessions;
        state.roomWorkOrders = roomOrders;
        smPanelState.activeWorkOrders = [linked, unrelated];
      }
    })()`);
    const refreshedBinding = await evaluate(`(async () => {
      const { state, smPanelState, refreshSessionsStatus, renderMessages, setSuperMasterTestHooks } = layoutFixture;
      const order = smPanelState.activeWorkOrders[0];
      const target = { sessionId: 'refreshed-execution', workOrderId: order.workOrderId, workOrderRoomId: order.roomId };
      const sessions = state.sessions;
      const run = { runId: 'binding', status: 'partial',
        relatedWorkOrders: [{ roomId: order.roomId, targetSessionId: target.sessionId }] };
      state.messages.push({ role: 'system', messageId: 'binding', turnId: 'binding', superMasterRun: run });
      renderMessages();
      const card = document.querySelector('[data-run-id="binding"]').closest('details');
      const hasLink = () => Boolean(card.querySelector('[data-collab-work-order="linked"]'));
      const before = hasLink();
      const requests = [];
      const restore = setSuperMasterTestHooks({ api: async (route) => {
        requests.push(route);
        return { sessions: requests.length === 1 ? [...sessions, target] : sessions };
      } });
      try {
        await refreshSessionsStatus();
        const after = hasLink();
        await refreshSessionsStatus();
        return { before, after, removed: !hasLink(), requests };
      } finally {
        restore();
        state.sessions = sessions;
      }
    })()`);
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
      let respond;
      const restore = setSuperMasterTestHooks({ api: (route) => {
        requests.push(route);
        return new Promise((resolve) => {
          respond = () => resolve({ workOrders: [{ ...linked, verificationStatus: 'verified', bucket: 'completed_digest' }, unrelated ],
            offset: 0, total: 2, hasMore: false });
        });
      } });
      try {
        button.focus();
        button.click();
        const ledger = document.getElementById('sm-ledger-modal');
        const initialFocus = ledger.contains(document.activeElement);
        const tab = ledger.querySelector('[role="tab"][aria-selected="true"]');
        tab.focus();
        respond();
        await smPanelState.loadPromise;
        await new Promise(requestAnimationFrame);
        const focusedOrder = ledger.querySelector('.is-focus-highlight')?.dataset.ledgerWoId;
        const settledFocus = ledger.contains(document.activeElement);
        const preservedTab = document.activeElement.id === tab.id && !tab.isConnected;
        layoutFixture.renderSuperMasterLedgerList('other');
        const open = !ledger.classList.contains('hidden');
        document.getElementById('sm-ledger-close').click();
        return { requests, open, focusedOrder, initialFocus, settledFocus, preservedTab, closed: ledger.classList.contains('hidden'),
          restoredFocus: document.activeElement.matches('[data-collab-work-order="linked"]') && !button.isConnected,
          unrelatedStillInLedger: Boolean(ledger.querySelector('[data-ledger-wo-id="other"]')),
          liveAcceptance: document.querySelector('.sm-collab-order')?.textContent.includes('验收：已验收') };
      } finally {
        document.getElementById('sm-ledger-close').click();
        restore();
      }
    })()`);
    assert.deepEqual({ rework, refreshedBinding, navigation }, {
      rework: { timedOut: [true, true, true], cachedSession: ['linked'], roomNode: ['linked'],
        duplicateSnapshot: ['linked'], untrusted: [], conflictingEvidence: [] },
      refreshedBinding: { before: false, after: true, removed: true, requests: ['/api/sessions', '/api/sessions'] },
      navigation: { requests: ['/api/super-master/work-orders?limit=100&offset=0&status=all'],
        open: true, focusedOrder: 'linked', initialFocus: true, settledFocus: true, preservedTab: true, closed: true,
        restoredFocus: true, unrelatedStillInLedger: true, liveAcceptance: true },
    });
  } finally {
    await evaluate(`(() => {
      Object.assign(layoutFixture.state, window.collaborationFixtureState);
      Object.assign(layoutFixture.smPanelState, window.collaborationFixtureLedger);
      window.restoreCollaborationFixture();
      delete window.collaborationFixtureState;
      layoutFixture.renderSessions();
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
    const compactButton = document.getElementById('sm-compact-btn');
    const resetBtn = document.getElementById('sm-reset-btn');
    const resetConfirm = document.getElementById('sm-reset-confirm');
    const resetConfirmBtn = document.getElementById('sm-reset-confirm-btn');
    const resetCarryCheckbox = document.getElementById('sm-reset-carry-checkbox');
    const resetCarryLabel = document.getElementById('sm-reset-carry-label-text');
    const input = document.getElementById('prompt-input');
    const old = { sessionId: 'sm-ui-old', isSuperMaster: true, hostId: 'host-0', title: 'Super Master',
      updatedAt: new Date().toISOString() };
    const archived = { ...old, archivedAt: new Date().toISOString(), nextSessionId: 'sm-ui-new' };
    const next = { ...old, sessionId: 'sm-ui-new', previousSessionId: old.sessionId, hostId: 'host-1',
      superMasterRetiredTurns: [{ hostId: 'host-0', turnId: 'ui-auto-turn' }] };
    const resetNext = { ...old, sessionId: 'sm-ui-reset', previousSessionId: old.sessionId, runnerEpoch: 1 };
    const resetArchived = { ...old, archivedAt: new Date().toISOString(), nextSessionId: resetNext.sessionId };
    let steerSession;
    const compacted = { ...old, runnerEpoch: 2 };
    const compactMessage = { messageId: 'compact-ui', role: 'system', content: 'Compacted in place',
      compactMeta: { runnerEpoch: 2 } };
    let mode = 'busy', release, releaseSelection, calls = 0, resetCalls = 0, selected = '', preview = '', turnEntered = false, selectionEntered = false;
    const pageRequests = [];
    let historyBarrier = null;
    let releaseSessionList;
    let tail = 240;
    let persistedSteerKey;
    let steerRequests = 0;
    let truncateSteerResponse = false;
    const restore = app.setSuperMasterTestHooks({
      api: async (path, options, originalApi) => {
        if (path === '/api/super-master/policy') return {};
        if (path === '/api/sessions') {
          const sessions = state.sessions.map((session) => session.sessionId === old.sessionId ? compacted : session);
          await new Promise((resolve) => { releaseSessionList = resolve; });
          return { sessions };
        }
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
          check(JSON.parse(options.body).sessionId === old.sessionId, 'compaction submits exact active session');
          if (mode === 'busy') throw new Error('Current turn is still active');
          if (mode === 'defer') await new Promise((resolve) => { release = resolve; });
          return { session: compacted, previousSession: old, notice: 'Context compacted', message: compactMessage };
        }
        if (path === '/api/super-master/session/rollover') {
          calls++;
          check(JSON.parse(options.body).sessionId === old.sessionId, 'rollover submits exact active session');
          await new Promise((resolve) => { release = resolve; });
          return { session: next, previousSession: { ...archived, runnerEpoch: compacted.runnerEpoch }, notice: 'New phase opened' };
        }
        if (path === '/api/super-master/session/reset') {
          resetCalls++;
          const body = JSON.parse(options.body);
          check(body.sessionId === old.sessionId && body.carryQueue === true, 'reset submits exact session and carryQueue default');
          return {
            session: resetNext,
            previousSession: resetArchived,
            carriedQueueCount: 2,
            notice: '已重置并交接自旧会话，已自动迁移 2 条待发送消息继续执行',
            queue: {
              sessionId: resetNext.sessionId,
              queueVersion: ${++nativeReplayQueueVersion},
              queuedTurns: [
                { id: 'q_r1', prompt: 'Migrated item 1' },
                { id: 'q_r2', prompt: 'Migrated item 2' },
              ],
              queuePaused: null,
              queueError: '',
            },
          };
        }
        if (path.endsWith('/turns')) {
          if (mode === 'queued-steer') {
            steerRequests++;
            const body = JSON.parse(options.body);
            check(body.deliveryMode === 'steer', 'steer uses the ordinary turn endpoint');
            check(body.clientItemId, 'steer carries an idempotency key');
            if (!persistedSteerKey) {
              persistedSteerKey = body.clientItemId;
              if (truncateSteerResponse) {
                const fetchBefore = window.fetch;
                window.fetch = async () => new Response(new ReadableStream({
                  start(controller) { controller.error(new Error('Connection lost after HTTP 202 headers')); },
                }), { status: 202 });
                try { return await originalApi(path, options); }
                finally { window.fetch = fetchBefore; }
              }
              throw new Error('Connection lost after the queue write');
            }
            check(body.clientItemId === persistedSteerKey, 'retry uses the original committed queue identity');
            const snapshot = { sessionId: steerSession.sessionId, queueVersion: 1, queuedTurns: [
              { id: 'existing', prompt: 'Earlier queued instruction' },
              { id: 'steered', prompt: 'Queue behind the earlier instruction' },
            ] };
            app.serverQueue.accept(snapshot);
            return { ...snapshot, queued: true };
          }
          turnEntered = true;
          if (mode === 'auto-defer') await new Promise((resolve) => { release = resolve; });
          return {
          turnId: 'ui-auto-turn', session: next, previousSession: archived,
          notice: '旧阶段已达到 200 条消息上限，已自动归档并开启新阶段。',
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
      await app.rolloverSuperMasterSession({ compact: true });
      check(state.activeSessionId === old.sessionId && !compactButton.disabled, 'busy compaction keeps current session and re-enables button');
      check(document.getElementById('sm-policy-error').textContent.includes('still active'), 'busy failure is explicit');
      mode = 'defer';
      const pending = app.rolloverSuperMasterSession({ compact: true });
      await Promise.resolve();
      check(button.disabled && compactButton.disabled, 'pending compaction disables both phase actions');
      compactButton.click();
      check(calls === 2, 'double-click never submits a second compaction');
      release(); await pending;
      check(selected === '' && state.activeSessionId === old.sessionId && preview === 'Context compacted',
        'compaction never selects another session or reconnects its subscription');
      check(input.value.includes('Preserve draft'), 'manual compaction preserves composer draft');
      check(state.queuedTurns[0].sessionId === old.sessionId, 'queue remains attached to the permanent session');
      check(!state.sessions.find((s) => s.sessionId === old.sessionId).archivedAt, 'current history is never archived');
      check(document.querySelector('.context-compact-divider .context-compact-text')?.textContent === 'Compacted in place', 'compaction divider rendered in the same stream');
      state.sessions.push(
        { ...archived, sessionId: 'sm-ui-history', archivedAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z' },
        { ...archived, sessionId: 'sm-ui-recent-b', archivedAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z' },
        { ...archived, sessionId: 'sm-ui-recent-a', archivedAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z' },
      );
      await app.openSuperMasterPolicyModal();
      const history = document.getElementById('sm-history-select');
      check([...history.options].map((option) => option.value).join(',') === ',sm-ui-recent-a,sm-ui-recent-b,sm-ui-history',
        'legacy archive order is stable, newest by archive date even after old phases receive updates');
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = theme;
        const box = modal.querySelector('.modal-card').getBoundingClientRect();
        check(box.left >= 0 && box.right <= innerWidth, 'settings modal fits viewport');
        check([button, compactButton].every((node) => node.getBoundingClientRect().height >= 32), 'phase action touch targets');
        check(![modal.querySelector('.sm-modal-body'), button, compactButton, history].some((node) => node.scrollWidth > node.clientWidth + 1),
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
      app.handleHubEvent({ type: 'turn.error', sessionId: old.sessionId, hostId: old.hostId, turnId: 'native-rejected',
        payload: { participantId: 'sm_epoch_2', message: 'A checkpoint is needed', failurePhase: 'native_context',
          zeroSideEffect: true, turnTelemetry: { turnProfile: 'super_master_interactive' } } });
      check(!state.messages.some((message) => message.turnId === 'native-rejected'), 'recovering native context has no error bubble');
      app.handleHubEvent({ type: 'turn.error', sessionId: old.sessionId, hostId: old.hostId, turnId: 'hidden-wake-rejected',
        payload: { participantId: 'sm_epoch_2', message: 'Hidden wake requires a checkpoint',
          failurePhase: 'native_context', zeroSideEffect: true } });
      check(!state.messages.some((message) => message.turnId === 'hidden-wake-rejected')
        && !document.querySelector('#messages').textContent.includes('Hidden wake requires a checkpoint'),
        'hidden wake without interactive telemetry waits silently for the durable recovery outcome');
      app.handleHubEvent({ type: 'session.message', sessionId: old.sessionId, payload: { message: {
        messageId: 'native-wake-terminal', turnId: 'native-wake-exhausted', role: 'system', status: 'failed',
        failurePhase: 'native_context', zeroSideEffect: true,
        content: '后台跟进未能恢复上下文，本轮未执行。请在重点跟进中查看处置状态。',
        recoveryMeta: { canResume: false },
      } } });
      check(document.querySelector('.system-event-strip')?.textContent.includes('后台跟进未能恢复上下文')
        && !document.querySelector('#messages [data-queue-recover="resume_interrupted"]'),
        'persisted followup exhaustion is localized and does not offer a human replay');
      const staleStatus = app.refreshSessionsStatus();
      app.handleHubEvent({ type: 'session.queue.updated', sessionId: old.sessionId, payload: {
        sessionId: old.sessionId, queueVersion: ${++nativeReplayQueueVersion}, queuedTurns: [],
        activeRunner: { hostId: old.hostId, runnerEpoch: 3 },
      } });
      releaseSessionList();
      await staleStatus;
      check(state.sessions.find((session) => session.sessionId === old.sessionId)?.runnerEpoch === 3,
        'late session status cannot roll back the accepted runner');
      const staleList = app.loadSessions('', { skipAutoSelect: true });
      releaseSessionList();
      await staleList;
      check(state.sessions.find((session) => session.sessionId === old.sessionId)?.activeRunner?.runnerEpoch === 3,
        'session-list reload preserves the newest binding');
      await app.loadMessages(old.sessionId, { isPoll: true });
      app.handleHubEvent({ type: 'turn.delta', sessionId: old.sessionId, hostId: old.hostId, turnId: 'native-rejected',
        payload: { participantId: 'sm_epoch_2', delta: 'Obsolete epoch output' } });
      check(!state.sessionStreams.has(old.sessionId), 'stale history cannot reopen the rejected runner epoch');
      app.handleHubEvent({ type: 'turn.delta', sessionId: old.sessionId, hostId: old.hostId, turnId: 'native-replay',
        payload: { participantId: 'sm_epoch_3', delta: 'Replayed response' } });
      check(state.sessionStreams.get(old.sessionId)?.turnId === 'native-replay', 'the replay streams on the accepted runner epoch');
      state.sessionStreams.clear(); state.streamingTurnId = null;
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
      state.activeSessionId = old.sessionId;
      input.value = 'Carry the manual phase draft';
      app.saveDraft(next.sessionId, '');
      await app.openSuperMasterPolicyModal();
      button.click();
      button.click();
      check(calls === 3 && button.disabled, 'manual phase action submits once');
      release();
      for (let i = 0; button.disabled && i < 10; i++) await Promise.resolve();
      check(selected === next.sessionId && preview === 'New phase opened', 'manual phase action selects the successor');
      check(input.value === 'Carry the manual phase draft', 'manual phase action preserves the draft');
      const staleArchiveList = app.loadSessions('', { skipAutoSelect: true });
      releaseSessionList(); await staleArchiveList;
      await app.openSuperMasterPolicyModal();
      check([...history.options].some((option) => option.value === old.sessionId), 'stale refresh does not hide the new archive');
      modal.classList.add('hidden');
      app.saveDraft(next.sessionId, '');
      mode = 'queued-steer';
      const savedAlert = window.alert;
      const originalAppend = app.serverQueue.append;
      try {
        window.alert = () => {};
        app.serverQueue.append = (...args) => {
          check(args[2], 'restored steer must not use a new queue append');
          return originalAppend(...args);
        };
        for (const stillStreaming of [true, false]) {
          steerSession = { ...old, sessionId: 'sm-ui-steer-' + Math.random().toString(36).slice(2) };
          state.sessions = [steerSession]; state.activeSessionId = steerSession.sessionId; state.messages = [];
          state.queuedTurns = []; input.value = '';
          state.sessionStreams.set(steerSession.sessionId, { turnId: 'running', text: 'Current answer', tool: 'Investigating', tools: [] });
          state.streamingTurnId = 'running';
          truncateSteerResponse = !stillStreaming;
          persistedSteerKey = undefined;
          steerRequests = 0;
          await app.dispatchTurn({ prompt: 'Queue behind the earlier instruction', deliveryMode: 'steer' });
          check(input.value === 'Queue behind the earlier instruction', 'lost queue response restores the draft');
          if (!stillStreaming) {
            state.sessionStreams.delete(steerSession.sessionId);
            state.streamingTurnId = null;
          }
          document.getElementById('composer-form').dispatchEvent(new Event('submit', { cancelable: true }));
          for (let i = 0; state.sendingTurn && i < 10; i++) await Promise.resolve();
          check(steerRequests === 2 && state.queuedTurns.map((item) => item.id).join(',') === 'existing,steered',
            'Send retries the original steer in FIFO, even after the active turn ends');
          check(state.messages.length === 0 && (!stillStreaming || state.sessionStreams.get(steerSession.sessionId)?.tool === 'Investigating'),
            'queue acceptance does not fabricate a user message or injected steer progress');
        }
      } finally {
        window.alert = savedAlert;
        app.serverQueue.append = originalAppend;
      }
      state.sessionStreams.clear(); state.streamingTurnId = null; state.queuedTurns = [];
      state.sessions = [old]; state.activeSessionId = old.sessionId;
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
      check(preview.includes('200 条消息上限') && preview.includes('自动归档'), 'automatic rollover shows the server reason');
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
      // Verify Force Reset & Handover confirmation UI, 3-theme containment, queue migration, and draft preservation.
      state.sessions = [old]; state.activeSessionId = old.sessionId; state.messages = [];
      state.queuedTurns = [
        { id: 'q_r1', sessionId: old.sessionId, prompt: 'Migrated item 1' },
        { id: 'q_r2', sessionId: old.sessionId, prompt: 'Migrated item 2' },
      ];
      input.value = 'Draft surviving force reset';
      await app.openSuperMasterPolicyModal();
      check(resetConfirm.classList.contains('hidden') && !resetBtn.disabled, 'reset confirmation starts hidden');
      resetBtn.click();
      check(!resetConfirm.classList.contains('hidden'), 'clicking reset opens inline confirmation');
      check(resetCarryCheckbox.checked === true, 'carryQueue defaults to checked');
      check(resetCarryLabel.textContent.includes('2 条'), 'confirmation shows live queued count');
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = theme;
        const box = modal.querySelector('.modal-card').getBoundingClientRect();
        check(box.left >= 0 && box.right <= innerWidth, 'reset confirm modal fits viewport: ' + theme);
        check(resetBtn.getBoundingClientRect().height >= 32 && resetConfirmBtn.getBoundingClientRect().height >= 32, 'reset touch targets');
        check(![modal.querySelector('.sm-modal-body'), resetConfirm, resetBtn, resetConfirmBtn].some((node) => node.scrollWidth > node.clientWidth + 1),
          'no reset confirm horizontal overflow: ' + theme);
      }
      await app.resetSuperMasterSession();
      check(resetCalls === 1 && state.activeSessionId === resetNext.sessionId, 'reset switches to fresh handover session');
      check(modal.classList.contains('hidden'), 'reset closes settings modal');
      check(input.value === 'Draft surviving force reset', 'reset preserves composer draft');
      check(state.queuedTurns.filter((item) => item.sessionId === resetNext.sessionId).length === 2, 'reset migrates queued items to new session');
      check(state.sessions.some((s) => s.sessionId === old.sessionId && s.archivedAt), 'reset archives old session');
      check(preview.includes('已自动迁移 2 条待发送消息'), 'reset surfaces handover notice');
      // Monotonic serverQueue.accept must reject older out-of-order queue snapshots on the new session.
      check(app.serverQueue.accept({ sessionId: resetNext.sessionId, queueVersion: 0, queuedTurns: [] }, resetNext.sessionId) === false,
        'stale out-of-order queue snapshot cannot overwrite accepted reset queue');
      check(state.queuedTurns.filter((item) => item.sessionId === resetNext.sessionId).length === 2,
        'migrated queue remains intact after stale snapshot rejection');
      return { calls, resetCalls, width: innerWidth };
    } finally {
      restore(); Object.assign(state, saved);
      modal.classList.add('hidden');
      resetConfirm.classList.add('hidden');
      input.value = '';
      document.documentElement.dataset.theme = 'business';
      app.renderSessions(); app.renderMessages(); app.renderStreamingControls();
    }
  })()`);
  assert.equal(result.calls, 3);
  assert.equal(result.resetCalls, 1);
  assert.equal(result.width, viewport);
  console.log(`[verify-web-mobile] Super Master ${viewport}px: phase rollover, in-place compaction, queue and draft preservation, failover and 3-theme containment verified.`);
}
