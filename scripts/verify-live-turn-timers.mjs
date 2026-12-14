import assert from 'node:assert/strict';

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
          upsertSessionStream(sessionId, () => ({ turnId, startedAt, text: '', tools: ['Thinking'] }));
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
        if (!room) {
          check(timer.parentElement.matches('details.activity-trace > summary'), 'Trace must own the transferred timer');
          check(!row.querySelector('[data-live-stream-status] .turn-elapsed.is-live'), 'Status must relinquish its timer');
          // Repair a missing trace timer through the existingTrace path.
          timer.remove();
          updateLiveSingleStreamRowInPlace();
          check(row.querySelectorAll('summary .turn-elapsed.is-live').length === 1, 'Existing trace must restore its timer');
        }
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
