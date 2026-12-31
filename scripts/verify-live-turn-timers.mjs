import assert from 'node:assert/strict';

let progressFixtureRun = 0;

export async function verifyLiveTurnProgress(evaluate, viewport) {
  const failures = await evaluate(`(async () => {
    const { state, renderMessages, renderSessions, dispatchTurn, handleHubEvent, upsertSessionStream, loadMessages } = layoutFixture;
    const failures = [];
    const restore = Object.fromEntries(['member', 'activeSessionId', 'autoScrollPinned', 'loadingSession',
      'pendingApproval', 'pendingQuestion', 'syncingSessionState', 'streamingTurnId', 'streamingText',
      'streamingTool', 'streamingTools', 'streamingToolTotalCount', 'messagePaging', 'sessions',
      'messages', 'sessionStreams', 'roomStreams', 'roomActiveTab', 'pendingReplyPollUntil', 'pendingReplyTo',
      'roomsCollapsed', 'machinesSectionCollapsed', 'gameRoomsCollapsed',
    ].map((key) => [key, state[key]]));
    for (const adapter of ['copilot-cli', 'dsh']) {
      for (const mode of ['single', 'super-master', 'room']) {
        const room = mode === 'room';
        const sessionId = [adapter, mode, ${viewport}, ${++progressFixtureRun}].join('-');
        const turnId = sessionId + '-a';
        const otherTurn = sessionId + '-b';
        const root = room ? sessionId + '-prompt' : turnId;
        const now = Date.now();
        const at = (offset) => new Date(now + offset).toISOString();
        const prompt = { messageId: 'root', role: 'user', turnId: root, createdAt: at(-5000), content: 'Synthetic prompt' };
        const orphan = { messageId: 'unlinked-final', role: 'assistant', turnId: sessionId + '-not-visible',
          replyToTurnId: sessionId + '-missing-prompt', content: 'Unlinked historical reply.', createdAt: at(-1500) };
        const check = (condition, message) => { if (!condition) failures.push(adapter + '/' + mode + ': ' + message); };
        const event = (type, payload, id = turnId, offset = 0) => handleHubEvent({
          type, sessionId, turnId: id, hostId: 'host-0', ts: at(offset),
          payload: { ...(room ? { participantId: id === otherTurn ? 'agent-b' : 'host-0' } : {}), ...payload },
        });
        const history = (messages) => event('session.history', { messages }, '');
        const row = (id = turnId) => document.querySelector(room
          ? '[data-live-room-stream-turn-id="' + id + '"]' : '[data-live-single-stream]');
        const bubbles = (text) => [...document.querySelectorAll('.msg-bubble')].filter((item) => item.textContent === text);
        const bubble = (text) => bubbles(text).at(-1);
        const messageRow = (id) => document.querySelector('[data-message-id="' + id + '"]');
        const copyTurn = (id) => messageRow(id)?.querySelector('[aria-label="复制本轮对话"]');
        const duration = (el) => el?.closest('.msg-row')?.querySelector('.turn-duration-meta')?.textContent;
        const status = (id) => row(id)?.querySelector('[role="status"]')?.textContent || '';
        const roomBadgeIs = (status) => Boolean(document.querySelector('.room-list .tree-session-row .session-status-badge.state-' + status));
        const before = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        const settle = async () => {
          while (state.liveStreamRenderTimer !== null) await new Promise((resolve) => requestAnimationFrame(resolve));
        };
        Object.assign(state, {
          member: null, activeSessionId: sessionId, autoScrollPinned: false, loadingSession: false,
          roomsCollapsed: !room, machinesSectionCollapsed: room, gameRoomsCollapsed: true,
          pendingApproval: null, pendingQuestion: null, pendingReplyTo: null, syncingSessionState: false,
          sessionStreams: new Map(), roomStreams: new Map(), roomActiveTab: 'discussion', pendingReplyPollUntil: 0,
          streamingTurnId: null, streamingText: '', streamingTool: '', streamingTools: [],
          messagePaging: { viewingOlder: false, hasMore: false },
          sessions: [{ sessionId, kind: room ? 'room' : 'direct', hostId: 'host-0',
            isSuperMaster: mode === 'super-master', leadHostId: 'host-0',
            participants: ['host-0', 'agent-b'], participantConfigs: {
              'host-0': { hostId: 'host-0', displayName: 'agent-a' },
              'agent-b': { hostId: 'host-0', displayName: 'agent-b' },
            } }],
          messages: [],
        });
        const fetch = window.fetch;
        const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        let copied = '';
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });
        let roomSnapshot;
        let loadedHistory = [prompt, orphan];
        const messageRequests = [];
        const ackTurn = sessionId + '-acked';
        const ackRoot = room ? sessionId + '-ack-prompt' : ackTurn;
        window.fetch = async (url, options) => {
          if (url === '/api/sessions/' + sessionId + '/queue') return {
            ok: true, json: async () => ({ sessionId, queueVersion: Date.now(), queuedTurns: [] }),
          };
          if (url === '/api/sessions/' + sessionId + '/turns' && options?.method === 'POST') {
            const text = 'Progress before acknowledgement';
            event('turn.delta', { delta: text, textEpoch: 0, textEnd: text.length }, ackTurn, 5);
            return { ok: true, json: async () => ({
              turnId: ackRoot, message: { role: 'user', messageId: 'ack-prompt', turnId: ackRoot,
                content: 'Acknowledged prompt', createdAt: at(4) },
              ...(room ? { turns: [{ turnId: ackTurn, replyToTurnId: ackRoot, hostId: 'host-0', participantId: 'host-0' }] } : {}),
            }) };
          }
          if (!url.startsWith('/api/sessions/' + sessionId + '/messages?limit=60')) throw new Error('Unexpected request: ' + url);
          messageRequests.push(url);
          return { ok: true, json: async () => ({ messages: structuredClone(loadedHistory), ...(roomSnapshot ? { session: roomSnapshot } : {}) }) };
        };
        try {
          await loadMessages(sessionId);
          check(bubble(orphan.content) && !duration(bubble(orphan.content)) && !copyTurn(orphan.messageId) && !copyTurn(prompt.messageId),
            'initial history does not give a different turn the visible prompt, duration, or copy bundle');
          if (mode === 'single') {
            const revision = 'a'.repeat(64);
            const local = { role: 'assistant', messageId: 'native-only', content: 'Native-only transcript',
              createdAt: at(-7000) };
            event('session.history', { messages: [local], historyRevision: revision }, '');
            await loadMessages(sessionId, { isPoll: true });
            check(messageRequests.at(-1).endsWith('&knownHistoryRevision=' + revision) && bubble(local.content),
              'poll acknowledges loaded native history without removing the native-only message');
            await loadMessages(sessionId);
            check(!messageRequests.at(-1).includes('knownHistoryRevision'), 'explicit refresh can always request native replay');
          }
          loadedHistory = [];
          if (room) {
            for (const [id, participant, displayName] of [[turnId, 'host-0', 'agent-a'], [otherTurn, 'agent-b', 'agent-b']]) {
              event('room.handoff', { nextTurnId: id, replyToTurnId: root, toHostId: 'host-0',
                toParticipantId: participant, toDisplayName: displayName, toAdapterType: adapter, sameHostShared: true }, id);
            }
          } else {
            upsertSessionStream(sessionId, () => ({ turnId, awaiting: true, text: '', tools: [] }));
            renderMessages();
          }
          check(status().includes('等待宿主机') && !row()?.querySelector('.turn-elapsed'), 'waiting for host is not running');
          event('turn.tool', { queued: true, label: 'Waiting in queue' });
          await settle();
          check(status() === '排队中' && !row()?.querySelector('.turn-elapsed'), 'queued turn does not start a timer');
          const first = { messageId: 'progress-1', role: 'assistant', content: 'Checked the first sample.', createdAt: at(-3000),
            ...(room ? { turnId, replyToTurnId: root, senderId: 'host-0' } : {}) };
          const second = { ...first, messageId: 'progress-2', content: 'Checking the second sample.',
            createdAt: at(-2000), durationMs: 3700 };
          const oldTurn = sessionId + '-old';
          const oldPrompt = { messageId: 'old-prompt', role: 'user', turnId: oldTurn,
            content: 'Previous prompt' + '\\n\\nEarlier context.'.repeat(65), createdAt: at(-11000) };
          const oldSteer = { messageId: 'old-steer', role: 'user', turnId: oldTurn + '-steer',
            content: 'Previous steering note', createdAt: at(-8000) };
          const old = { messageId: 'old-reply', role: 'assistant', turnId: oldTurn,
            content: first.content, createdAt: at(-6000),
            ...(room ? { replyToTurnId: oldTurn } : { steeredTurnIds: [oldSteer.turnId] }) };
          const finishedPeer = { messageId: 'peer-final', role: 'assistant', turnId: sessionId + '-peer-finished',
            replyToTurnId: root, senderId: 'agent-b', content: 'Finished an independent reply.', createdAt: at(-3500), durationMs: 1600 };
          state.messages.unshift(oldPrompt, old);
          if (!room) state.messages.push(oldSteer);
          if (room) state.messages.push(finishedPeer);
          history([old, first]);
          event('turn.state', { active: true, startedAt: now - 4000, traceStartedAt: now - 4000, text: '', textEpoch: 0, textEnd: 0 });
          const firstChunk = second.content.slice(0, 9);
          event('turn.delta', { delta: firstChunk, textEpoch: 0, textEnd: firstChunk.length });
          await settle();
          const liveCopy = row()?.querySelector('.msg-action-copy');
          const list = document.getElementById('messages');
          liveCopy?.focus({ preventScroll: true });
          list.scrollTop = 90;
          const readerOffset = list.scrollTop;
          event('turn.delta', { delta: second.content.slice(firstChunk.length), textEpoch: 0, textEnd: second.content.length });
          await settle();
          copied = '';
          liveCopy?.click();
          check(copied === second.content && liveCopy === row()?.querySelector('.msg-action-copy')
            && !row()?.querySelector('.msg-action-reply'),
            'the same live copy control reads the latest displayed text without offering a transient quote');
          check(readerOffset > 0 && list.scrollTop === readerOffset && document.activeElement === liveCopy,
            'incremental text retains the live action focus and the reader scroll offset');
          history([old, first, second]);
          check(bubbles(second.content).length === 1, 'replayed streaming text is shown once');
          event('turn.delta', { delta: '', textEpoch: 1, textEnd: 0 });
          for (const [ordinal, revision, status, label] of [[1, 1, 'running', 'read'], [2, 2, 'running', 'read'],
            [1, 3, 'success', 'read complete (one still running)']]) {
            event('turn.tool', { traceRevision: revision, totalCount: Math.min(revision, 2), traceIncomplete: false,
              label, step: { ordinal, revision, status, label: 'read' } });
          }
          await settle();
          const runaway = [
            { code: 'doom_loop_action_error_nudge', label: '重复工具循环提醒：尝试不同方法', severity: 'warning' },
            { code: 'tool_call_cap_wrapup', label: '运行预算上限：请输出结论', severity: 'warning' },
            { code: 'doom_loop_periodic_cycle_abort', label: '重复工具循环熔断：已中止本轮', severity: 'error' },
          ];
          const alertEvent = (alert) => event('turn.tool', { label: alert.label, runawayAlert: alert, traceRevision: 3, totalCount: 2 });
          if (!room) state.activeSessionId = '';
          alertEvent(runaway[0]);
          if (!room) {
            state.activeSessionId = sessionId;
            renderMessages();
          }
          const checkAlert = (alert) => {
            const currentRow = row();
            const banners = [...(currentRow?.querySelectorAll('.live-runaway-alert:not([hidden])') || [])];
            check(banners.length === 1 && banners[0].textContent === alert.label, 'only the latest accepted runaway alert is displayed');
            check([...currentRow.querySelectorAll('.live-progress-note')].every((note) =>
              !runaway.some(({ label }) => note.textContent === label)), 'runaway alerts never become timeline notes');
            check(document.documentElement.scrollWidth <= innerWidth, 'runaway banner does not overflow');
          };
          await settle();
          checkAlert(runaway[0]);
          for (const alert of runaway.slice(1)) {
            alertEvent(alert);
            await settle();
            checkAlert(alert);
          }
          event('turn.state', { active: true, traceRevision: 3, totalCount: 2,
            tool: runaway[1].label, runawayAlert: runaway[1] });
          await settle();
          checkAlert(runaway[2]);
          check(!row()?.querySelector('.live-progress-current')?.textContent.includes(runaway[1].label),
            'stale wrap-up replay does not reappear as current progress');
          const live = row();
          check(before(messageRow(first.messageId), live) && before(messageRow(second.messageId), live)
            && before(live?.querySelector('[data-text-epoch="0"]'), live?.querySelector('.live-process-card')),
            'native progress messages keep their place and streamed narration remains before its tools');
          check(bubbles(first.content).length === 2, 'identical text in old history is not collapsed into this turn');
          const progressBubbles = () => [first, second].map((msg) => messageRow(msg.messageId)?.querySelector('.msg-bubble'));
          check(progressBubbles().every((el) => el && !duration(el)), 'live progress replies have no static turn duration');
          check(progressBubbles().every((el) => {
            const actions = el?.closest('.msg-row')?.querySelector('.msg-actions');
            const copy = actions?.querySelector('.msg-action-copy');
            const reply = actions?.querySelector('.msg-action-reply');
            return copy && reply && before(copy, reply);
          }), 'progress replies retain copy before quote actions');
          messageRow(second.messageId)?.querySelector('.msg-action-reply')?.click();
          check(state.pendingReplyTo?.messageId === second.messageId, 'history quote targets its stable message without sending');
          document.querySelector('.reply-quote-close')?.click();
          copied = '';
          if (innerWidth <= 768) {
            messageRow(prompt.messageId)?.querySelector('.msg-action-more')?.click();
            const bundleAction = [...document.querySelectorAll('.msg-action-sheet-item')]
              .find((button) => button.querySelector('.msg-action-sheet-item-title')?.textContent === '复制本轮对话');
            bundleAction?.click();
          } else copyTurn(prompt.messageId)?.click();
          check(copied.includes(prompt.content) && copied.includes(first.content) && copied.includes(second.content)
            && !copied.includes(orphan.content) && (!room || copied.includes(finishedPeer.content)),
            'copy turn includes only owned displayed replies and keeps room participants');
          check(duration(bubbles(first.content)[0]) === '5s', 'historical fallback measures from the owning prompt, not a steer');
          if (room) check(duration(bubble(finishedPeer.content)) === '1s', 'an independently finished participant retains its measured duration');
          check(status().includes('进行中') && status().includes('1 项运行中') && !status().includes('complete'),
            'one of two same-name calls is still running; observed: ' + status());
          const latestStepEl = live?.querySelector('[data-live-latest-step]');
          check(Boolean(latestStepEl && !latestStepEl.hidden && latestStepEl.textContent.includes('read')),
            'live status inlines the latest execution step; observed: ' + (latestStepEl?.textContent || ''));
          const trace = live?.querySelector('details.activity-trace');
          check(trace && live.querySelectorAll('details.activity-trace').length === 1
            && live?.querySelectorAll('.turn-elapsed.is-live').length === 1, 'one trace and one live timer');
          check(!room || (row(otherTurn)?.textContent.includes('agent-b') && live?.querySelector('.msg-lead-badge')
            && live?.querySelector('.msg-same-host-badge')), 'same-host room participants retain their identity and badges');
          check(document.documentElement.scrollWidth <= innerWidth, 'no horizontal overflow');
          if (!trace) continue;

          trace.open = true;
          trace.querySelector('summary').focus({ preventScroll: true });
          const stale = { active: true, startedAt: now - 4000, traceRevision: 2, totalCount: 2,
            tools: [{ ordinal: 1, revision: 1, status: 'running', label: 'read' }],
            text: second.content, textEpoch: 0, textEnd: second.content.length };
          event('turn.state', stale, turnId, -10);
          await settle();
          check(!row().querySelector('[data-live-stream-bubble]') && status().includes('1 项运行中'),
            'delayed snapshot cannot restore a previous text epoch or completed step');
          event('turn.state', { active: false }, room ? '' : turnId, -10);
          check(row() === live, 'an older idle snapshot cannot close this turn');
          history([{ messageId: 'later', role: 'user', turnId: 'later-question', content: 'Later question', createdAt: at(1) }]);
          check(room ? before(row(), bubble('Later question')) : before(bubble('Later question'), row()),
            'room streams stay threaded; direct streams stay at the bottom');
          check(trace.open && document.activeElement === trace.querySelector('summary'), 'history replay retains open trace and focus');
          if (!room) {
            event('turn.tool', { queued: true }, 'later-question');
            event('turn.tool', { label: 'Steering', steeredTurnId: 'later-question', traceRevision: 3, totalCount: 2 });
            await settle();
            check(before(bubble('Later question'), row()) && row() === live && trace.open
              && document.activeElement === trace.querySelector('summary'), 'explicit steer preserves the live row and disclosure');
          } else {
            event('turn.delta', { delta: 'Other participant reply', textEpoch: 0, textEnd: 23 }, otherTurn);
            await settle();
            check(roomBadgeIs('active'), 'online room shows a running badge before its idle snapshot');
            roomSnapshot = { ...state.sessions[0], busy: false, activeTurnCount: 0, turnRoots: { [turnId]: root, [otherTurn]: root } };
            await new Promise((resolve) => setTimeout(resolve, 5));
            await loadMessages(sessionId, { isPoll: true });
            check(status().includes('待同步') && !row().querySelector('[data-turn-started-at]'),
              'new room idle snapshot suspends the timer without inventing a terminal result');
            check(Boolean(document.querySelector('.room-list .tree-session-row.state-idle:not(:has(.session-status-badge))')),
              'unsynced streams return the room row to idle with no visible status badge');
            roomSnapshot = undefined;
            event('turn.state', { ...stale, text: '', textEpoch: 1, textEnd: 0 }, turnId, 2);
            event('turn.delta', { delta: '', textEpoch: 1, textEnd: 0 }, otherTurn, 2);
            await settle();
            check(roomBadgeIs('active') && status().includes('1 项运行中') && status(otherTurn).includes('进行中'),
              'realtime restores the room badge and both participant streams');
            event('turn.approval_request', { approvalId: 'synthetic-approval' }, otherTurn);
            await settle();
            check(status(otherTurn) === '等待审批' && status().includes('1 项运行中'), 'approval is participant-scoped');
          }
          const observed = room ? state.roomStreams.get(turnId) : state.sessionStreams.get(sessionId);
          if (room) state.roomStreams.delete(turnId);
          else {
            state.sessionStreams.delete(sessionId);
            state.streamingTurnId = null;
          }
          event('turn.state', { ...stale, text: '', textEpoch: 1, textEnd: 0,
            tools: observed.tools, traceRevision: 3 });
          await settle();
          check(status().includes('1 项运行中') && row().querySelector('[data-turn-started-at]')?.dataset.turnStartedAt === String(now - 4000)
            && (room ? before(messageRow(second.messageId), row()) : before(bubble('Later question'), row())),
          'reconstructed stream recovers the clock, trace, and last known anchor');
          const terminal = { role: 'assistant', messageId: 'final', turnId, content: 'Synthetic final answer',
            createdAt: at(10), toolCallCount: 2, durationMs: 8100,
            ...(room ? { replyToTurnId: root, senderId: 'host-0' } : { steeredTurnIds: ['later-question'] }) };
          event('session.message', { message: terminal });
          if (room) {
            event('turn.done', { traceRevision: 3, totalCount: 2, traceIncomplete: false });
            await loadMessages(sessionId, { isPoll: true });
          }
          event('turn.delta', { delta: 'Late text' });
          event('turn.state', stale);
          await settle();
          check(!row() && bubbles(terminal.content).length === 1
            && document.querySelectorAll('[data-completed-trace-turn-id="' + turnId + '"]').length === 1,
          'terminal answer and trace appear once, and late events do not resurrect the live row');
          history([first, second]);
          check(duration(bubble(terminal.content)) === '8s'
            && progressBubbles().every((el) => el && !duration(el)),
          'only the terminal reply displays elapsed time after history replay');
          if (room) {
            check(status(otherTurn) === '等待审批', 'completing one participant does not complete another');
            event('turn.error', { message: 'Synthetic failure' }, otherTurn);
            check(!row(otherTurn) && document.getElementById('messages').textContent.includes('Synthetic failure'),
              'scoped failure removes the second timer and displays the actual failure');
          }
          loadedHistory = state.messages.filter((message) => !message._nativeHistory);
          state.messages = [];
          renderMessages();
          await loadMessages(sessionId);
          history([first, second]);
          check(!row() && bubbles(terminal.content).length === 1 && duration(bubble(terminal.content)) === '8s'
            && bubbles(second.content).length === 1 && !duration(bubble(second.content))
            && bubble(orphan.content) && !duration(bubble(orphan.content)),
            'reloading persisted history and replaying progress preserves scoped outcomes and durations');
          loadedHistory = [];
          if (mode === 'single' && adapter === 'dsh') {
            const mirrorId = 'app_hub-' + 'a'.repeat(32);
            for (let i = 0; i < 2; i++) {
              const text = 'Native desktop reply ' + i;
              event('turn.delta', { delta: text }, mirrorId, 20 + i * 3);
              await settle();
              check(row()?.querySelector('[data-live-stream-bubble]')?.textContent === text, 'reused desktop stream ID starts another preview');
              event('session.message', { message: { role: 'assistant', messageId: 'native-' + i,
                content: text, createdAt: at(21 + i * 3) } }, '', 21 + i * 3);
              check(!row() && bubbles(text).length === 1, 'mirrored reply ends its preview without retiring the desktop session');
              event('turn.state', { active: false }, '', 22 + i * 3);
            }
          }
          await dispatchTurn({ prompt: 'Acknowledged prompt' });
          await settle();
          check(row(ackTurn)?.querySelector('[data-live-stream-bubble]')?.textContent === 'Progress before acknowledgement'
            && status(ackTurn).includes('进行中') && before(bubble('Acknowledged prompt'), row(ackTurn)),
          'late send acknowledgement adds ownership without resetting streamed progress');
        } finally {
          await settle();
          window.fetch = fetch;
          if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
          else delete navigator.clipboard;
        }
      }
    }
    Object.assign(state, restore);
    renderSessions();
    renderMessages();
    return failures;
  })()`);
  assert.deepEqual(failures, [], `Live progress regression at ${viewport}px`);
  console.log(`[verify-web-mobile] Live progress ${viewport}px: both adapters, all three chat modes.`);
}

async function withIntervalClock(run) {
  const { setInterval, clearInterval } = window;
  const dateNow = Date.now;
  let now = dateNow(), nextId = 0;
  const intervals = new Map();
  try {
    Date.now = () => now;
    window.setInterval = (callback, period) => {
      const id = --nextId;
      const cadence = Math.max(1, Number(period) || 0);
      intervals.set(id, { callback, cadence, due: now + cadence });
      return id;
    };
    window.clearInterval = (id) => {
      if (id < 0) intervals.delete(id);
      else clearInterval.call(window, id);
    };
    return await run((ms) => {
      const end = now + ms;
      let ticks = 0;
      for (;;) {
        const next = [...intervals.values()].sort((a, b) => a.due - b.due)[0];
        if (!next || next.due > end) break;
        now = next.due;
        next.due += next.cadence;
        next.callback();
        ticks++;
      }
      now = end;
      return ticks;
    });
  } finally {
    Date.now = dateNow;
    window.setInterval = setInterval;
    window.clearInterval = clearInterval;
  }
}

// Runs against the real application in the existing isolated Chromium fixture.
export async function verifyLiveTurnTimers(evaluate) {
  const started = performance.now();
  for (const adapter of ['dsh', 'copilot-cli']) {
    for (const mode of ['single', 'super-master', 'room']) {
      const realClock = adapter === 'copilot-cli' && mode === 'single';
      const exercise = `async (advance) => {
        const { state, renderMessages, handleHubEvent, upsertSessionStream, loadMessages,
          updateLiveSingleStreamRowInPlace, updateLiveRoomStreamRowInPlace } = layoutFixture;
        const check = (condition, message) => { if (!condition) throw new Error(message); };
        const settleRender = async () => {
          const deadline = performance.now() + 1000;
          do {
            check(performance.now() < deadline, 'Stream render must settle');
            await new Promise((resolve) => requestAnimationFrame(resolve));
          } while (state.liveStreamRenderTimer !== null);
        };
        const mode = ${JSON.stringify(mode)};
        const adapter = ${JSON.stringify(adapter)};
        const room = mode === 'room';
        const sessionId = 'timer-' + mode + '-' + adapter;
        const turnId = sessionId + '-turn';
        state.sessionStreams.clear();
        state.roomStreams.clear();
        state.streamingTurnId = null;
        state.streamingText = '';
        state.streamingTool = '';
        state.streamingTools = [];
        state.pendingApproval = null;
        state.loadingSession = false;
        state.syncingSessionState = false;
        state.member = null;
        state.activeSessionId = sessionId;
        state.autoScrollPinned = true;
        state.sessions = [{
          sessionId, hostId: 'host-0', kind: room ? 'room' : 'direct',
          isSuperMaster: mode === 'super-master', participants: [], busy: true,
        }];
        state.messages = [{ role: 'user', turnId: 'prompt', content: 'Timer regression' }];
        window.fetch = async (url) => {
          if (url === '/api/sessions/' + sessionId + '/queue') return {
            ok: true, json: async () => ({ sessionId, queueVersion: Date.now(),
              queuedTurns: [], editLock: null, queueCollapsed: false }),
          };
          check(url === '/api/sessions/' + sessionId + '/messages?limit=60', 'Unexpected fixture network request: ' + url);
          return { ok: true, json: async () => ({ messages: state.messages.slice() }) };
        };
        const startedAt = Date.now() - 5000;
        if (room) {
          state.roomStreams.set(turnId, {
            sessionId, hostId: 'host-0', adapterType: adapter, startedAt,
            text: '', tool: 'Thinking', queued: true,
          });
        } else {
          upsertSessionStream(sessionId, () => ({ turnId, startedAt, traceStartedAt: startedAt, text: '', tools: ['Thinking'] }));
        }
        renderMessages();
        const row = document.querySelector(room ? '[data-live-room-stream-turn-id]' : '[data-live-single-stream]');
        check(row, 'Live row must render');
        if (room) {
          check(!row.querySelector('.turn-elapsed.is-live'), 'Queued room turn must not tick');
          check(layoutFixture.liveTurnTimerInterval === null, 'Queued-only rows must stop the ticker');
        }
        handleHubEvent({
          type: 'turn.tool', sessionId, turnId, hostId: 'host-0',
          payload: { label: 'Executing', queued: false, ...(!room ? {
            traceRevision: 1, totalCount: 1,
            step: { ordinal: 1, revision: 1, label: 'read', status: 'running' },
          } : {}) },
        });
        await settleRender();
        check(row === document.querySelector(room ? '[data-live-room-stream-turn-id]' : '[data-live-single-stream]'),
          'Stage change must use the in-place row');
        const timer = row.querySelector('.turn-elapsed.is-live');
        check(timer && row.querySelectorAll('.turn-elapsed.is-live').length === 1, 'Exactly one live timer per row');
        check(timer.dataset.turnStartedAt === String(startedAt), 'Stage transition must preserve the turn start');
        check(timer.parentElement.matches('[data-live-stream-status]'), 'Status must own the timer in all modes');
        check(!row.querySelector('[role="status"] .turn-elapsed.is-live'), 'Timer ticks must not change the live announcement');
        timer.remove();
        if (room) updateLiveRoomStreamRowInPlace(turnId);
        else updateLiveSingleStreamRowInPlace();
        check(row.querySelectorAll('[data-live-stream-status] .turn-elapsed.is-live').length === 1, 'In-place update restores a missing timer');
        const liveTimer = row.querySelector('.turn-elapsed.is-live');
        const before = liveTimer.textContent;
        const interval = layoutFixture.liveTurnTimerInterval;
        check(interval !== null, 'A live row must start the ticker');
        // No events, rendering, polling, or manual refresh during this wait.
        await advance(2100);
        const after = liveTimer.textContent;
        check(before !== after, 'Live elapsed text must advance without new events');
        check(row.querySelectorAll('.turn-elapsed.is-live').length === 1, 'Ticking must not duplicate timers');
        if (!room) {
          handleHubEvent({ type: 'turn.state', sessionId, turnId,
            payload: { active: true, startedAt: Date.now(), tools: ['Thinking', 'Next stage'] } });
          check(state.sessionStreams.get(sessionId).startedAt === startedAt, 'State sync must not reset start');
        }
        await loadMessages(sessionId, { isPoll: true });
        check(document.querySelector('.turn-elapsed.is-live')?.dataset.turnStartedAt === String(startedAt),
          'Polling must preserve start');
        const visibleTimer = document.querySelector('.turn-elapsed.is-live');
        visibleTimer.textContent = 'stale';
        document.dispatchEvent(new Event('visibilitychange'));
        check(visibleTimer.textContent !== 'stale', 'Visible resume must immediately refresh');
        check(layoutFixture.liveTurnTimerInterval === interval, 'Refreshes must reuse the single interval');
        if (room) {
          state.roomStreams.get(turnId).queued = true;
          updateLiveRoomStreamRowInPlace(turnId);
          check(!document.querySelector('.turn-elapsed.is-live'), 'Queued update must remove timer');
          check(layoutFixture.liveTurnTimerInterval === null, 'Queued update must stop ticker');
          state.roomStreams.get(turnId).queued = false;
          updateLiveRoomStreamRowInPlace(turnId);
        }
        const detached = document.querySelector('.turn-elapsed.is-live');
        const finalText = detached.textContent;
        handleHubEvent({ type: 'turn.done', sessionId, turnId, hostId: 'host-0', payload: {} });
        check(!document.querySelector('[data-turn-started-at]'), 'Done must immediately remove timer nodes');
        check(layoutFixture.liveTurnTimerInterval === null, 'Done must immediately clear interval');
        const ticks = await advance(1100);
        // turn.state can leave a batched render queued past turn.done.
        await settleRender();
        check(ticks === undefined || ticks === 0, 'Done must unregister the interval callback');
        check(layoutFixture.liveTurnTimerInterval === null, 'Done must leave the ticker stopped');
        check(detached.textContent === finalText, 'Finished timer must stop ticking');
        return { before, after };
      }`;
      const evidence = await evaluate(realClock
        ? `(${exercise})((ms) => new Promise((resolve) => setTimeout(resolve, ms)))`
        : `(${withIntervalClock})(${exercise})`);
      const seconds = (text) => text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
      assert.ok(seconds(evidence.after) - seconds(evidence.before) >= 2,
        `${adapter}/${mode}: elapsed time must advance by >= 2 seconds in a 2.1s event-free wait.`);
      console.log(`[verify-web-mobile] Live timer ${adapter}/${mode}: ${evidence.before} -> ${evidence.after}, unique node, stable start, done cleanup verified.`);
    }
    await evaluate(`(() => {
      const { state, renderMessages, handleHubEvent, upsertSessionStream } = layoutFixture;
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      const sessionId = state.activeSessionId;
      state.sessions = [{ sessionId, hostId: 'host-0' }];
      const oldStart = Date.now() - 60000;
      upsertSessionStream(sessionId, () => ({ turnId: 'old', startedAt: oldStart, tools: [] }));
      upsertSessionStream(sessionId, (stream) => ({ ...stream, turnId: 'new' }));
      check(state.sessionStreams.get(sessionId).startedAt > oldStart, 'A new turn needs a fresh start');
      renderMessages();
      check(layoutFixture.liveTurnTimerInterval !== null, 'New turn must restart ticker');
      handleHubEvent({ type: 'turn.state', sessionId, payload: { active: false } });
      check(layoutFixture.liveTurnTimerInterval === null, 'Inactive snapshot must stop ticker without syncing');
      check(!document.querySelector('[data-turn-started-at]'), 'Inactive snapshot must remove timer');
      for (const loading of [false, true]) {
        state.activeSessionId = sessionId;
        upsertSessionStream(sessionId, () => ({ turnId: 'switch', tools: [] }));
        renderMessages();
        check(layoutFixture.liveTurnTimerInterval !== null, 'Live session must restart ticker');
        state.activeSessionId = 'empty-session';
        state.streamingTurnId = null;
        state.messages = [];
        state.loadingSession = loading;
        renderMessages();
        check(layoutFixture.liveTurnTimerInterval === null, 'Empty/loading session switch must stop ticker');
        check(!document.querySelector('[data-turn-started-at]'), 'Session switch must remove timer');
      }
    })()`);
    console.log('[verify-web-mobile] Live timer lifecycle: new turn, inactive snapshot, empty/loading session switches verified.');
  }
  console.log(`[verify-web-mobile] Live timer checks completed in ${(performance.now() - started).toFixed(0)}ms.`);
}
