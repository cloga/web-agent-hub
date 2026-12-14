import assert from 'node:assert/strict';

export async function verifyExperienceUi(evaluate, viewport) {
  const results = await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const { state, renderHostUpdateBanner, handleHubEvent, renderMessages, upsertSessionStream,
      updateLiveSingleStreamRowInPlace, loadMessages } = layoutFixture;
    const banner = document.getElementById('host-update-banner');
    const guide = document.getElementById('host-update-guide-btn');
    const refreshBar = document.getElementById('frontend-update-banner');
    const previousTheme = document.documentElement.getAttribute('data-theme');
    const previousMember = state.member;
    const previousFetch = window.fetch;
    const results = [];
    const checkTraceWidth = (trace) => {
      const row = trace.closest('.msg-row');
      const list = trace.querySelector('.activity-trace-list');
      const rowBounds = row.getBoundingClientRect();
      for (const element of [trace, list]) {
        const bounds = element.getBoundingClientRect();
        check(Math.abs(bounds.left - rowBounds.left) < 1
          && Math.abs(bounds.right - rowBounds.right) < 1, 'trace and scrollport fill the message column');
        check(element.scrollWidth <= element.clientWidth + 1, 'full-width trace has no horizontal overflow');
      }
    };
    document.querySelectorAll('.modal-backdrop').forEach((el) => el.classList.add('hidden'));
    document.querySelector('.sidebar').classList.remove('open');
    state.gameRoom.active = false;
    state.member = { role: 'owner' };
    state.activeSessionId = 'host-0-web';
    state.messages = [];
    state.sessionStreams.clear();
    state.completedExecutionTraces.clear();
    state.retiredTraceTurns.clear();
    const observedAt = Date.parse('2026-12-12T02:15:09Z');
    const row = (ordinal, label, at = observedAt) => ({ ordinal, revision: ordinal, label, at });
    const progress = (step) => ({ label: step.label, traceRevision: step.revision, totalCount: step.ordinal, step });
    for (const adapterType of ['dsh', 'copilot-cli']) {
      const traceTurn = 'trace-test-' + adapterType;
      const pollTurn = 'poll-first-' + adapterType;
      state.hosts[0].adapterType = adapterType;
      state.sessionStreams.clear();
      upsertSessionStream(state.activeSessionId, () => ({
        turnId: 'sending', tool: 'Waiting for host', tools: [],
      }));
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: 'sending',
        payload: progress(row(1, 'First actual tool')) });
      check(state.streamingToolTotalCount === 1 && state.streamingTools.length === 1, 'waiting status is not a step');
      for (let i = 0; i < 95; i++) handleHubEvent({
        type: 'turn.tool', sessionId: state.activeSessionId, turnId: traceTurn,
        payload: progress(row(i + 1, 'Tool ' + i + ' ' + 'long-path/'.repeat(20))),
      });
      check(state.streamingTools.length === 80 && state.streamingToolTotalCount === 95, '80 retained / 95 cumulative');
      check(state.streamingTools[0].at === observedAt, 'evidenced timestamp recorded');
      state.sessionStreams.delete(state.activeSessionId);
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: traceTurn, traceRevision: 96, totalCount: 95,
        tools: state.streamingTools.slice(-8).map((item, idx) => (idx === 0 ? { ...item, revision: 96, status: 'success', at: null } : item)),
      } });
      check(state.streamingTools.length === 80, 'reload and short reconnect retain persisted history');
      check(state.streamingTools[0].at === observedAt && state.streamingTools.at(-1).at === observedAt
        && state.streamingTools.at(-8).at === observedAt && state.streamingTools.at(-8).status === 'success',
        'identified snapshot preserves observed timestamps across untimed newer revisions');
      renderMessages();
      const trace = document.querySelector('details.activity-trace');
      check(trace && trace.querySelectorAll('li').length === 80, 'all retained steps rendered');
      check(trace.title.includes('95') && trace.querySelector('summary').textContent.includes('95'), 'server count in summary and title');
      trace.open = true;
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: traceTurn,
        payload: progress(row(96, 'Final step')) });
      updateLiveSingleStreamRowInPlace();
      check(trace.title.includes('96') && trace.querySelector('summary').textContent.includes('96'), 'in-place cumulative count');
      const list = trace.querySelector('ol');
      check(list.firstElementChild.value === 96 && list.lastElementChild.value === 17, 'reverse absolute window numbering');
      check(list.firstElementChild.querySelector('.trace-step-text').textContent === 'Final step', 'latest text first');
      list.scrollTo({ top: list.scrollHeight, behavior: 'instant' });
      const scrolled = list.scrollTop;
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: traceTurn, traceRevision: 999, totalCount: 999,
        tools: Array.from({ length: 80 }, (_, i) => row(i + 920, 'long-path/'.repeat(20))),
      } });
      updateLiveSingleStreamRowInPlace();
      check(list.firstElementChild.value === 999 && list.lastElementChild.value === 920, 'snapshot keeps absolute ordinals');
      check(scrolled > 0 && list.scrollTop === scrolled, 'changed trace preserves the reader scroll position');
      for (const theme of ['tech', 'business', 'playful']) {
        document.documentElement.setAttribute('data-theme', theme);
        const host = { ...state.hosts[0], updateAvailable: true, recommendedVersion: '0.2.53',
          controlPlane: { autoUpdateEnabled: true }, updateStatus: { managed: true, lastError: '' } };
        renderHostUpdateBanner(host);
        check(banner.classList.contains('is-auto-update'), 'healthy auto update is quiet');
        check(guide.textContent === '空闲自动升 v0.2.53', 'compact label');
        check(banner.getBoundingClientRect().height <= 39, 'single-line compact banner');
        check(getComputedStyle(document.getElementById('host-update-remote-btn')).display === 'none', 'no large auto-update button');
        check(getComputedStyle(document.getElementById('host-update-dismiss-btn')).display === 'none', 'no second auto-update action');
        guide.click();
        check(!document.getElementById('host-update-modal').classList.contains('hidden'), 'capsule opens details');
        document.getElementById('host-update-modal-close').click();
        refreshBar.classList.remove('hidden');
        const traceStyle = getComputedStyle(list);
        checkTraceWidth(trace);
        check(traceStyle.listStyleType === 'none' && traceStyle.paddingLeft === '0px'
          && traceStyle.marginLeft === '0px', 'no outside markers or marker indentation');
        const numberRights = [];
        for (const item of list.children) {
          const number = item.querySelector('.trace-step-num');
          const time = item.querySelector('.trace-step-time');
          const text = item.querySelector('.trace-step-text');
          check(number && time && text && item.children.length === 3
            && item.children[0] === number && item.children[1] === time && item.children[2] === text,
            'explicit number, time, text order');
          const n = number.getBoundingClientRect();
          const stamp = time.getBoundingClientRect();
          const t = text.getBoundingClientRect();
          const bounds = list.getBoundingClientRect();
          const numberStyle = getComputedStyle(number);
          const textStyle = getComputedStyle(text);
          check(getComputedStyle(item).display === 'flex' && numberStyle.flexShrink === '0', 'nonshrinking flex numbers');
          check(numberStyle.fontVariantNumeric === 'tabular-nums' && numberStyle.textAlign === 'right'
            && numberStyle.whiteSpace === 'nowrap', 'aligned tabular numbers');
          check(number.scrollWidth <= number.clientWidth && n.left >= bounds.left - 0.1
            && n.right <= bounds.right + 0.1, 'complete three-digit number inside scrollport');
          const timeStyle = getComputedStyle(time);
          check(/^\\d{2}:\\d{2}:\\d{2}$/.test(time.textContent) && timeStyle.fontVariantNumeric === 'tabular-nums'
            && timeStyle.whiteSpace === 'nowrap' && timeStyle.flexShrink === '0'
            && Number(timeStyle.opacity) === 0.72, 'compact nonshrinking tabular local timestamp');
          check(time.scrollWidth <= time.clientWidth && stamp.height < 20, 'timestamp stays on one unclipped line');
          check(Math.abs(stamp.left - n.right - 8) < 0.1 && Math.abs(t.left - stamp.right - 8) < 0.1
            && textStyle.minWidth === '0px'
            && textStyle.overflowWrap === 'anywhere', 'separate wrapping text column');
          check(!text.textContent.includes('[object Object]'), 'labels never coerce objects');
          check(text.scrollWidth <= text.clientWidth + 1, 'long text stays inside its column');
          numberRights.push(n.right);
        }
        check(Math.max(...numberRights) - Math.min(...numberRights) < 0.1, 'number column right edges align');
        check(getComputedStyle(list.firstElementChild).color !== getComputedStyle(list.lastElementChild).color,
          'latest live step has stronger contrast');
        check(list.clientHeight <= 280 && list.scrollHeight > list.clientHeight, 'long trace scrolls internally');
        check(traceStyle.overflowY === 'auto' && traceStyle.scrollBehavior === 'smooth', 'bounded smooth scroll');
        for (const el of [banner, refreshBar, trace, list]) {
          check(el.scrollWidth <= el.clientWidth + 1, 'no horizontal overflow: ' + el.className);
        }
        check(document.documentElement.scrollWidth <= innerWidth, 'no page overflow');
        results.push({ viewport: innerWidth, theme, adapterType, retained: 80, total: 999 });
        refreshBar.classList.add('hidden');
        host.controlPlane.autoUpdateEnabled = false;
        renderHostUpdateBanner(host);
        check(!banner.classList.contains('is-auto-update'), 'manual update remains explicit');
        check(!document.getElementById('host-update-remote-btn').classList.contains('hidden'), 'manual update action remains');
        check(document.getElementById('host-update-text').textContent.includes(adapterType === 'dsh' ? 'DSH 插件 可更新' : 'Copilot Worker 可更新'), 'mixed-language spacing');
        host.controlPlane.autoUpdateEnabled = true;
        host.updateStatus.lastError = 'Update failed';
        renderHostUpdateBanner(host);
        check(!banner.classList.contains('is-auto-update') && banner.textContent.includes('Update failed'), 'failed auto update is explicit');
      }
      renderMessages();
      check(document.querySelector('.activity-trace-list li').value === 999, 'full rerender keeps newest first');
      window.fetch = async (url) => {
        check(url === '/api/sessions/' + state.activeSessionId + '/messages?limit=60', 'only mocked completion history request');
        const messages = state.messages.slice();
        return { ok: true, json: async () => ({ messages }) };
      };
      state.messages = [{ role: 'user', turnId: traceTurn, content: 'Trace regression' },
        { role: 'assistant', turnId: traceTurn, content: 'Completed answer', toolCallCount: 999 }];
      handleHubEvent({ type: 'turn.done', sessionId: state.activeSessionId, turnId: traceTurn, payload: {
        traceRevision: 999, totalCount: 999, traceIncomplete: false,
      } });
      await loadMessages(state.activeSessionId, { isPoll: true });
      const completed = document.querySelector('[data-completed-trace-turn-id] details');
      check(completed && !completed.querySelector('.is-live'), 'completion retains observed trace without running timer');
      completed.open = true;
      renderMessages();
      const completedList = document.querySelector('[data-completed-trace-turn-id] ol');
      check(completedList.firstElementChild.value === 999 && completedList.lastElementChild.value === 920,
        'completed rerender preserves descending absolute numbers');
      check(completedList.closest('details').open, 'completed expansion survives rerender');
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: traceTurn,
        payload: progress(row(999, 'Replayed tool')) });
      check(!state.sessionStreams.has(state.activeSessionId), 'late progress cannot reopen the completed turn');
      state.messages = [];
      state.completedExecutionTraces.clear();
      upsertSessionStream(state.activeSessionId, () => ({ turnId: 'one-step', text: '', tools: ['First'], totalCount: 1 }));
      renderMessages();
      check(!document.querySelector('.activity-trace'), 'one-step status has no redundant trace');
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: 'one-step', traceRevision: 2, totalCount: 2, tools: [row(1, 'First', null), row(2, 'Second')],
      } });
      updateLiveSingleStreamRowInPlace();
      const newList = document.querySelector('.activity-trace-list');
      newList.closest('details').open = true;
      checkTraceWidth(newList.closest('details'));
      check(newList.firstElementChild.value === 2 && newList.lastElementChild.value === 1,
        'in-place trace creation uses same descending explicit columns');
      check(newList.lastElementChild.querySelector('.trace-step-time').textContent === '--:--:--',
        'mixed history reserves a placeholder without inventing timestamps');
      for (const total of [12, 100, 999]) {
        upsertSessionStream(state.activeSessionId, (stream) => ({ ...stream,
          traceRevision: undefined, tools: Array.from({ length: Math.min(total, 80) }, (_, i) => 'LongPath/'.repeat(40) + i),
          totalCount: total }));
        updateLiveSingleStreamRowInPlace();
        for (const theme of ['tech', 'business', 'playful']) {
          document.documentElement.setAttribute('data-theme', theme);
          const numbers = [...newList.querySelectorAll('.trace-step-num')];
          const right = numbers[0].getBoundingClientRect().right;
          check(numbers[0].textContent === total + '.', 'boundary latest number');
          check(numbers.every((number) => number.scrollWidth <= number.clientWidth
            && Math.abs(number.getBoundingClientRect().right - right) < 0.1), 'one/two/three-digit numbers fully aligned');
          check(newList.scrollWidth <= newList.clientWidth + 1, 'boundary trace has no horizontal overflow');
          check(!newList.querySelector('.trace-step-time'), 'legacy-only traces have no time column');
        }
      }
      state.messages = [{ role: 'user', turnId: pollTurn, content: 'Polling completion regression' },
        { role: 'assistant', turnId: pollTurn, content: 'Polled final answer' }];
      upsertSessionStream(state.activeSessionId, () => ({ turnId: pollTurn, totalCount: 12,
        tools: Array.from({ length: 12 }, (_, i) => 'Step ' + (i + 1)) }));
      renderMessages();
      await loadMessages(state.activeSessionId, { isPoll: true });
      check(!state.streamingTurnId, 'polling recognizes completion before done event');
      let polledList = document.querySelector('[data-completed-trace-turn-id="' + pollTurn + '"] ol');
      check(polledList && polledList.firstElementChild.value === 12 && polledList.lastElementChild.value === 1,
        'poll-first completion retains descending trace');
      handleHubEvent({ type: 'turn.done', sessionId: state.activeSessionId, turnId: pollTurn, payload: {} });
      await loadMessages(state.activeSessionId, { isPoll: true });
      polledList = document.querySelector('[data-completed-trace-turn-id="' + pollTurn + '"] ol');
      check(polledList && polledList.firstElementChild.querySelector('.trace-step-text').textContent === 'Step 12',
        'late done event does not remove completed trace');
      check(document.querySelector('[data-turn-id="' + pollTurn + '"].assistant').nextElementSibling
        === polledList.closest('.msg-row'), 'completed trace follows its owning final answer');
      state.messages = [];
      state.completedExecutionTraces.clear();
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: 'new-turn', tools: ['New turn first tool'], totalCount: 1, text: 'New answer',
      } });
      check(state.streamingToolTotalCount === 1 && state.streamingTools.length === 1, 'new turn resets cumulative state');
      renderMessages();
      const previous = state.sessionStreams.get(state.activeSessionId);
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: 'new-turn', tools: ['New turn first tool'], totalCount: 1, text: 'New answer',
      } });
      check(state.sessionStreams.get(state.activeSessionId) === previous, 'identical snapshot preserves identity');
    }
    for (let i = 0; i < 90; i++) handleHubEvent({
      type: 'turn.tool', sessionId: 'background-trace', turnId: 'background-turn', payload: progress(row(i + 1, 'Step ' + i)),
    });
    const background = state.sessionStreams.get('background-trace');
    check(background.tools.length === 80 && background.totalCount === 90, 'background trace parity');
    for (const [step, expected] of [[row(91, 'Evidenced time', 2000), 2000], [row(92, 'No clock', null), null]]) {
      const payload = progress(step);
      handleHubEvent({ type: 'turn.tool', sessionId: 'background-trace', turnId: 'background-turn', ts: 3000, payload });
      check(state.sessionStreams.get('background-trace').tools.at(-1).at === expected,
        'background does not infer tool timing from transport');
    }
    handleHubEvent({ type: 'turn.state', sessionId: 'background-trace', payload: {
      active: true, turnId: 'new-background-turn', tools: ['New background tool'], totalCount: 1,
    } });
    check(state.sessionStreams.get('background-trace').totalCount === 1
      && state.sessionStreams.get('background-trace').tools.length === 1, 'background new turn resets trace');
    state.sessionStreams.delete('background-trace');

    // Super Master & Group Chat (Room) timestamp preservation across live -> reconnect -> late updates
    const previousSessions = state.sessions.slice();
    const smSid = 'sm-trace-time';
    const roomSid = 'room-trace-time';
    const tSm1 = Date.parse('2026-12-14T08:10:01Z');
    const tRoomDsh = Date.parse('2026-12-14T08:11:01Z');
    const tRoomCopilot = Date.parse('2026-12-14T08:12:02Z');
    state.sessions = [
      ...previousSessions,
      { sessionId: smSid, title: 'Super Master', isSuperMaster: true, hostId: state.hosts[0].hostId, runnerEpoch: 1 },
      { sessionId: roomSid, title: 'Trace Room', kind: 'room', participants: ['p-dsh', 'p-copilot'],
        participantInfos: [
          { participantId: 'p-dsh', hostId: state.hosts[0].hostId, displayName: 'DSH Node', adapterType: 'dsh' },
          { participantId: 'p-copilot', hostId: state.hosts[0].hostId, displayName: 'Copilot Node', adapterType: 'copilot-cli' },
        ] },
    ];
    state.activeSessionId = smSid;
    for (const adapterType of ['dsh', 'copilot-cli']) {
      state.hosts[0].adapterType = adapterType;
      const turnId = 'sm-turn-' + adapterType;
      const at = adapterType === 'dsh' ? tSm1 : new Date(tSm1).toISOString();
      state.messages = [{ role: 'user', turnId, content: 'SM trace check' }];
      handleHubEvent({ type: 'turn.tool', sessionId: smSid, turnId, hostId: state.hosts[0].hostId,
        payload: { label: 'read', traceRevision: 1, totalCount: 1, step: { ordinal: 1, revision: 1, label: 'read', status: 'running', at } } });
      state.sessionStreams.delete(smSid);
      handleHubEvent({ type: 'turn.state', sessionId: smSid, hostId: state.hosts[0].hostId, payload: {
        active: true, turnId, traceRevision: 3, totalCount: 2,
        tools: [
          { ordinal: 1, revision: 2, label: 'read', status: 'success', at: null },
          { ordinal: 2, revision: 3, label: 'read', status: 'running', at: null },
        ],
      } });
      const smStream = state.sessionStreams.get(smSid);
      check(smStream && smStream.tools[0].at === tSm1 && smStream.tools[1].at === null,
        'Super Master reconnect preserves known time and never borrows across same-named ordinals: ' + adapterType);
      renderMessages();
      const smTrace = document.querySelector('details.activity-trace');
      check(smTrace, 'Super Master renders trace: ' + adapterType);
      smTrace.open = true;
      checkTraceWidth(smTrace);
      const smTimes = [...smTrace.querySelectorAll('.trace-step-time')].map((el) => el.textContent);
      check(smTimes.length === 2 && smTimes[0] === '--:--:--' && /^\\d{2}:\\d{2}:\\d{2}$/.test(smTimes[1]),
        'Super Master renders real time for known step and placeholder for unknown step: ' + adapterType);
      state.sessionStreams.delete(smSid);
    }

    state.activeSessionId = roomSid;
    state.messages = [{ role: 'user', turnId: 'room-root', content: 'Room trace check' }];
    state.roomStreams.clear();
    handleHubEvent({ type: 'turn.tool', sessionId: roomSid, turnId: 'room-t-dsh', hostId: state.hosts[0].hostId,
      payload: { participantId: 'p-dsh', replyToTurnId: 'room-root', label: 'read', traceRevision: 1, totalCount: 1,
        step: { ordinal: 1, revision: 1, label: 'read', status: 'running', at: tRoomDsh } } });
    handleHubEvent({ type: 'turn.state', sessionId: roomSid, turnId: 'room-t-dsh', hostId: state.hosts[0].hostId,
      payload: { active: true, participantId: 'p-dsh', replyToTurnId: 'room-root', turnId: 'room-t-dsh', traceRevision: 2, totalCount: 2,
        tools: [
          { ordinal: 1, revision: 2, label: 'read', status: 'success', at: null },
          { ordinal: 2, revision: 2, label: 'grep', status: 'running', at: null },
        ] } });
    const copSnapshot = { type: 'turn.state', sessionId: roomSid, turnId: 'room-t-cop',
      hostId: state.hosts[0].hostId, ts: tRoomCopilot + 2000,
      payload: { active: true, participantId: 'p-copilot', replyToTurnId: 'room-root', traceRevision: 4, totalCount: 2,
        tools: [
          { ordinal: 1, revision: 4, label: 'read', status: 'success', at: null },
          { ordinal: 2, revision: 3, label: 'grep', status: 'failed', at: null },
        ] } };
    handleHubEvent(copSnapshot);
    const roomDsh = state.roomStreams.get('room-t-dsh');
    const roomCop = state.roomStreams.get('room-t-cop');
    roomCop.unsynced = true;
    const lateTool = { type: 'turn.tool', sessionId: roomSid, turnId: 'room-t-cop',
      hostId: state.hosts[0].hostId, ts: tRoomCopilot,
      payload: { participantId: 'p-copilot', label: 'read', traceRevision: 1, totalCount: 1,
        step: { ordinal: 1, revision: 1, label: 'read', status: 'running', at: new Date(tRoomCopilot).toISOString() } } };
    handleHubEvent({ ...lateTool, payload: { ...lateTool.payload, participantId: 'p-dsh' } });
    check(roomCop.tools[0].at === null, 'Unsynced room never borrows a timestamp from a different participant');
    handleHubEvent(lateTool);
    handleHubEvent({ ...copSnapshot, ts: tRoomCopilot + 1000, payload: { ...copSnapshot.payload,
      traceRevision: 2, totalCount: 3, text: 'stale text', tools: [
        { ordinal: 2, revision: 2, label: 'grep', status: 'running', at: tRoomCopilot + 1000 },
        { ordinal: 3, revision: 2, label: 'extra', status: 'running', at: tRoomCopilot + 1000 },
      ] } });
    check(roomCop.tools[0].at === tRoomCopilot && roomCop.tools[1].at === tRoomCopilot + 1000,
      'Unsynced room accepts timestamp evidence from both an older event and an older snapshot');
    check(roomCop.unsynced && roomCop.eventAt === copSnapshot.ts && roomCop.text === '' && roomCop.totalCount === 2
      && roomCop.tools.length === 2 && roomCop.tools[0].status === 'success' && roomCop.tools[1].status === 'failed',
      'Stale timestamp evidence cannot update room sync, text, count or outcomes');
    handleHubEvent({ ...copSnapshot, ts: tRoomCopilot + 3000 });
    check(roomDsh?.tools[0]?.at === tRoomDsh && roomDsh?.tools[1]?.at === null,
      'Room DSH participant keeps known time and leaves unknown step null');
    check(!roomCop.unsynced && roomCop.tools[0].at === tRoomCopilot && roomCop.tools[1].at === tRoomCopilot + 1000,
      'Room Copilot participant retains recovered timestamps through an untimed reconnect');
    renderMessages();
    const roomTraces = [...document.querySelectorAll('details.activity-trace')];
    check(roomTraces.length >= 2, 'Room renders traces for both participants');
    for (const rt of roomTraces) {
      rt.open = true;
      checkTraceWidth(rt);
    }
    state.roomStreams.clear();
    state.sessions = previousSessions;
    state.activeSessionId = 'host-0-web';
    state.messages = [];

    upsertSessionStream(state.activeSessionId, () => null);
    renderMessages();
    state.member = previousMember;
    window.fetch = previousFetch;
    banner.classList.add('hidden');
    document.documentElement.setAttribute('data-theme', previousTheme || 'tech');
    return results;
  })()`);
  assert.equal(results.length, 6, `${viewport}px: both adapters across all three themes`);
  console.log(`[verify-experience-ui] ${viewport}px: full-width short/long traces, newest-first number/time/text columns, envelope/payload timestamps, persisted reload/reconnect, legacy/mixed history, absolute offsets and completion passed in all themes.`);
}
