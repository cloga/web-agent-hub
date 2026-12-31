import assert from 'node:assert/strict';

let nativeReplayQueueVersion = 0;

export async function verifySuperMasterWorkOrderLinks(evaluate, viewport) {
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
        relatedWorkOrders: [], results: [{ hostId: 'same-node', ...result }] } });
    const first = batch('first', 'partial', { status: 'timeout',
      checkedAt: '2026-01-01T00:01:00Z' });
    first.seq = 3;
    first.content = 'Stored receipt summary';
    const second = batch('second', 'completed', { status: 'ok', answer: 'Source reply',
      checkedAt: '2026-01-01T00:00:00Z' });
    second.seq = 4;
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
    const visible = await evaluate(`(() => {
      const { state, handleHubEvent } = layoutFixture;
      const pane = document.getElementById('messages');
      const [first, second] = state.messages;
      if (pane.childElementCount !== 0) throw new Error('Empty link arrays must not leave receipt rows');
      handleHubEvent({ type: 'super_master.run', sessionId: state.activeSessionId, payload: {
        run: { ...second.superMasterRun, relatedWorkOrders: [{ roomId: 'group', targetSessionId: 'execution' }] },
      } });
      const row = pane.querySelector('.sm-order-links');
      const button = row.querySelector('[data-ledger-target="linked"]');
      const key = row.dataset.renderKey;
      button.focus({ preventScroll: true });
      handleHubEvent({ type: 'session.history', sessionId: state.activeSessionId,
        payload: { messages: structuredClone([first, { ...second, superMasterRun: {
          ...second.superMasterRun, completedAt: '2026-01-01T00:02:00Z',
        } }]) } });
      return pane.childElementCount === 1 && row === pane.firstElementChild && key && row.dataset.renderKey === key
        && row.scrollWidth <= row.clientWidth + 1 && document.activeElement === button
        && row.querySelectorAll('[data-session-target]').length === 2
        && !pane.querySelector('details, .sm-collab-card, .sm-collab-body')
        && !/协作记录|Stored receipt summary|Source reply/.test(pane.textContent)
        && window.collaborationFixtureRequests === 0;
    })()`);
    assert.equal(visible, true, `${viewport}px: only actionable work-order navigation occupies a row after receipt replay`);
    const rework = await evaluate(`(() => {
      const { state, smPanelState, buildSuperMasterOrders } = layoutFixture;
      const [linked, unrelated] = smPanelState.activeWorkOrders;
      const sessions = state.sessions;
      const roomOrders = state.roomWorkOrders;
      const secondary = { sessionId: 'secondary', workOrderId: linked.workOrderId, workOrderRoomId: linked.roomId };
      const resolve = (targetSessionId) => Array.from(buildSuperMasterOrders([{ roomId: linked.roomId, targetSessionId }])
        .querySelectorAll('[data-ledger-target]'), (button) => button.dataset.ledgerTarget);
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
        return { cachedSession, roomNode, duplicateSnapshot, untrusted, conflictingEvidence: resolve('secondary') };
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
      const row = document.querySelector('[data-session-target="refreshed-execution"]').closest('.sm-order-links');
      const hasLink = () => Boolean(row.querySelector('[data-ledger-target="linked"]'));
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
      const button = document.querySelector('[data-render-key$=":linked-orders:navigation"] [data-ledger-target="linked"]');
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
          restoredFocus: document.activeElement.matches('[data-ledger-target="linked"]') && !button.isConnected,
          unrelatedStillInLedger: Boolean(ledger.querySelector('[data-ledger-wo-id="other"]')),
          liveAcceptance: document.querySelector('.sm-order-link')?.textContent.includes('验收：已验收') };
      } finally {
        document.getElementById('sm-ledger-close').click();
        restore();
      }
    })()`);
    assert.deepEqual({ rework, refreshedBinding, navigation }, {
      rework: { cachedSession: ['linked'], roomNode: ['linked'],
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
  }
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
    const next = { ...old, sessionId: 'sm-ui-new', previousSessionId: old.sessionId };
    const moved = { ...old, hostId: 'host-1', superMasterRetiredTurns: [{ hostId: 'host-0', turnId: 'ui-failover-turn' }] };
    const resetNext = { ...old, sessionId: 'sm-ui-reset', previousSessionId: old.sessionId, runnerEpoch: 1 };
    const resetArchived = { ...old, archivedAt: new Date().toISOString(), nextSessionId: resetNext.sessionId };
    let steerSession;
    const compacted = { ...old, runnerEpoch: 2 };
    const compactMessage = { messageId: 'compact-ui', role: 'system', content: '已临时重建执行会话，历史消息与队列完整保留',
      compactMeta: { runnerEpoch: 2 } };
    let mode = 'busy', release, calls = 0, resetCalls = 0, selected = '', preview = '', turnEntered = false;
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
        if (path === '/api/super-master/session/rollover') {
          calls++;
          check(JSON.parse(options.body).sessionId === old.sessionId, 'rollover submits exact active session');
          if (mode === 'busy') throw new Error('Current turn is still active');
          if (mode === 'native-busy') throw Object.assign(new Error('当前还有执行中或待处理的指令，请处理后再开启新阶段。'),
            { status: 409, code: 'SUPER_MASTER_TURN_ACTIVE' });
          if (mode === 'native-network') throw new TypeError('Failed to fetch');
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
          if (mode === 'send-defer') await new Promise((resolve) => { release = resolve; });
          return {
            turnId: 'ui-failover-turn', session: moved,
            message: { messageId: 'ui-failover-user', sessionId: old.sessionId, role: 'user', content: 'Stay in this phase' },
            systemMessages: [{ messageId: 'ui-notice', role: 'system', content: 'Failover notice' }],
          };
        }
        throw new Error('Unexpected request: ' + path);
      },
      selectSession: async (id) => {
        app.saveDraft(state.activeSessionId, input.value);
        selected = id; state.activeSessionId = id; state.messages = [];
        app.restoreDraft(id, { replace: true });
      },
      showTurnRailPreview: (title, text, duration, options) => {
        preview = text;
        if (options?.tone === 'error') app.showTurnRailPreview(title, text, duration, options);
      },
    });
    try {
      state.sessions = [old]; state.activeSessionId = old.sessionId; state.messages = [];
      state.queuedTurns = [{ id: 'keep', sessionId: old.sessionId, prompt: 'Preserve queued instruction' }];
      state.sessionStreams = new Map(); state.streamingTurnId = null; state.sendingTurn = false;
      state.selectedModel = '';
      input.value = 'Preserve draft through rollover';
      await app.openSuperMasterPolicyModal();
      check(!compactButton, 'settings never offer in-place compaction');
      await app.rolloverSuperMasterSession();
      check(state.activeSessionId === old.sessionId && !button.disabled, 'busy rollover keeps current session and re-enables button');
      check(document.getElementById('sm-policy-error').textContent.includes('still active'), 'busy failure is explicit');
      state.sessions = [compacted];
      state.messages = [compactMessage];
      app.renderMessages({ forceScroll: true });
      check(state.activeSessionId === old.sessionId && input.value.includes('Preserve draft')
        && state.queuedTurns[0].sessionId === old.sessionId, 'checkpoint never switches phase, discards draft, or moves queue');
      check(document.querySelector('.context-compact-divider')?.textContent.includes('已临时重建执行会话'),
        'checkpoint divider is rendered without compaction copy');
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
        const box = modal.getBoundingClientRect();
        check(box.left >= 0 && box.right <= innerWidth, 'settings modal fits viewport');
        check([button, resetBtn].every((node) => node.getBoundingClientRect().height >= 32), 'phase action touch targets');
        check(![modal.querySelector('.sm-modal-body'), button, resetBtn, history].some((node) => node.scrollWidth > node.clientWidth + 1),
          'no rollover/settings horizontal overflow: ' + theme);
      }
      app.closeSuperMasterPolicyModal();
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
      app.closeSuperMasterPolicyModal();
      input.value = 'Carry the manual phase draft';
      app.saveDraft(next.sessionId, '');
      const rolloverAction = () => document.querySelector('[data-action="inline-sm-rollover"]');
      const nativeMessage = (seq) => ({ messageId: 'native-' + seq, seq, role: 'system', sessionId: old.sessionId,
        content: 'Copilot 已原生压缩上下文 ×2 · 120,000 → 38,000 tokens',
        compactMeta: { reason: 'native_sdk_compaction', native: true, count: 2, runnerEpoch: 2 } });
      state.messages = [{ ...compactMessage, seq: 1 }, nativeMessage(2)];
      app.renderMessages({ forceScroll: true });
      check(!rolloverAction(), 'routine successful native compaction divider does not duplicate inline rollover action');
      state.messages.push({ ...nativeMessage(3), content: 'Copilot 原生压缩未成功，Hub 会在需要时接管上下文切换',
        compactMeta: { reason: 'native_sdk_compaction', native: true, failed: true, failedCount: 1 } });
      app.renderMessages({ forceScroll: true });
      const nativeDividers = document.querySelectorAll('.context-native-compact-divider');
      check(nativeDividers.length === 2 && !nativeDividers[0].querySelector('button')
        && nativeDividers[1].contains(rolloverAction()), 'failed native compaction divider surfaces recovery rollover action');
      check(nativeDividers[1].classList.contains('context-native-compact-failed')
        && nativeDividers[1].textContent.includes('Copilot 原生压缩未成功'), 'failure is a distinct native outcome');
      const nativeBox = nativeDividers[1].getBoundingClientRect();
      check(nativeBox.left >= 0 && nativeBox.right <= innerWidth && rolloverAction().getBoundingClientRect().height >= 34,
        'native divider fits the viewport and has a usable touch target');
      check(getComputedStyle(nativeDividers[1]).borderTopStyle === 'dashed', 'native divider is distinct from a checkpoint');
      state.messagePaging.hasNewer = true;
      app.renderMessages({ forceScroll: true });
      check(!rolloverAction(), 'an older message window never offers rollover on an old divider');
      state.messagePaging.hasNewer = false;
      const oldIndex = state.sessions.findIndex((session) => session.sessionId === old.sessionId);
      const currentOld = state.sessions[oldIndex];
      state.sessions[oldIndex] = { ...currentOld, archivedAt: archived.archivedAt };
      app.renderMessages({ forceScroll: true });
      check(!rolloverAction(), 'archived phase has no rollover action');
      state.sessions[oldIndex] = currentOld;
      app.renderMessages({ forceScroll: true });
      for (const [failure, expected] of [['native-busy', '还有执行中或待处理'], ['native-network', '网络连接异常']]) {
        mode = failure;
        rolloverAction().click();
        await Promise.resolve();
        const toast = document.getElementById('turn-rail-preview');
        check(toast.classList.contains('is-error') && !toast.classList.contains('hidden') && toast.textContent.includes(expected)
          && toast.getBoundingClientRect().width > 0 && modal.classList.contains('hidden'), failure + ' is visible in the conversation');
        check(!rolloverAction().disabled && rolloverAction().textContent === '开启新阶段', 'failure restores the action for retry');
      }
      mode = 'native-success';
      rolloverAction().click();
      rolloverAction().click();
      check(calls === 4 && rolloverAction().disabled && rolloverAction().textContent === '正在开启…',
        'inline rollover has a visible pending state and submits once');
      state.messages.push({ ...nativeMessage(4), content: 'Copilot 原生压缩未成功，Hub 会在需要时接管上下文切换',
        compactMeta: { reason: 'native_sdk_compaction', native: true, failed: true, failedCount: 2 } });
      app.renderMessages({ forceScroll: true });
      rolloverAction().click();
      check(calls === 4 && rolloverAction().disabled, 'a streaming rerender cannot re-enable the pending action');
      release();
      for (let i = 0; button.disabled && i < 10; i++) await Promise.resolve();
      check(selected === next.sessionId && preview === 'New phase opened', 'inline phase action selects the successor');
      check(input.value === 'Carry the manual phase draft', 'inline phase action preserves the draft');
      const staleArchiveList = app.loadSessions('', { skipAutoSelect: true });
      releaseSessionList(); await staleArchiveList;
      await app.openSuperMasterPolicyModal();
      check([...history.options].some((option) => option.value === old.sessionId), 'stale refresh does not hide the new archive');
      app.closeSuperMasterPolicyModal();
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
      state.sessions = [old]; state.activeSessionId = old.sessionId; state.messages = [];
      mode = 'send-defer';
      const sending = app.dispatchTurn({ prompt: 'Stay in this phase' });
      for (let i = 0; !turnEntered && i < 10; i++) await Promise.resolve();
      check(turnEntered, 'turn submission is pending');
      input.value = 'New instruction typed while sending';
      release(); await sending;
      check(state.activeSessionId === old.sessionId && state.selectedHostId === moved.hostId, 'failover keeps the current phase');
      check(input.value === 'New instruction typed while sending', 'in-place failover never overwrites newer input');
      input.value = ''; app.restoreDraft(old.sessionId, { replace: true });
      check(input.value === 'New instruction typed while sending', 'same-phase draft survives reload');
      check(state.messages.some((m) => m.messageId === 'ui-failover-user'), 'failover retains the persisted user instruction');
      check(state.messages.some((m) => m.messageId === 'ui-notice'), 'failover notice is shown in chat');
      check(state.sessionStreams.get(old.sessionId)?.turnId === 'ui-failover-turn', 'stream belongs to the current session');
      app.handleHubEvent({ type: 'turn.delta', sessionId: old.sessionId, hostId: 'host-0',
        turnId: 'ui-failover-turn', payload: { delta: 'Obsolete response' } });
      check(!state.sessionStreams.get(old.sessionId).text.includes('Obsolete'), 'old host attempt is fenced');
      app.handleHubEvent({ type: 'turn.delta', sessionId: old.sessionId, hostId: 'host-1',
        turnId: 'ui-failover-turn', payload: { delta: 'Replacement host progress' } });
      check(state.sessionStreams.get(old.sessionId).text.includes('Replacement host progress'),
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
      check(resetCarryLabel.textContent.includes('2'), 'confirmation shows live queued count');
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = theme;
        const box = modal.getBoundingClientRect();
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
      state.sessions = [old, next]; state.activeSessionId = old.sessionId; state.messages = [];
      state.sendingTurn = false;
      input.value = 'Draft surviving an automatic phase';
      app.saveDraft(next.sessionId, '');
      app.handleHubEvent({ type: 'session.phase.changed', sessionId: old.sessionId, payload: {
        previousSessionId: old.sessionId, sessionId: next.sessionId, automatic: true, reason: 'native_checkpoint_recovery',
      } });
      check(state.activeSessionId === next.sessionId && input.value === 'Draft surviving an automatic phase',
        'automatic phase event switches only the active conversation and keeps its draft');
      state.messages = [{ messageId: 'auto-phase-ui', role: 'system', content: 'Hub 已自动开启新阶段',
        resetMeta: { previousSessionId: old.sessionId, automatic: true, reason: 'native_checkpoint_recovery' } }];
      app.renderMessages({ forceScroll: true });
      check(document.querySelector('.context-automatic-phase-divider')?.textContent.includes('Hub 已自动开启新阶段'),
        'automatic phase is not rendered as a native compaction or checkpoint');
      return { calls, resetCalls, width: innerWidth };
    } finally {
      restore(); Object.assign(state, saved);
      app.closeSuperMasterPolicyModal();
      resetConfirm.classList.add('hidden');
      input.value = '';
      document.documentElement.dataset.theme = 'business';
      app.renderSessions(); app.renderMessages(); app.renderStreamingControls();
    }
  })()`);
  assert.equal(result.calls, 4);
  assert.equal(result.resetCalls, 1);
  assert.equal(result.width, viewport);
  console.log(`[verify-web-mobile] Super Master ${viewport}px: native compaction rollover, visible errors, in-place checkpoints, queue and draft preservation, failover and 3-theme containment verified.`);
}
