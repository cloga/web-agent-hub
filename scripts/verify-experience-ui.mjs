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
    for (const adapterType of ['dsh', 'copilot-cli']) {
      state.hosts[0].adapterType = adapterType;
      state.sessionStreams.clear();
      upsertSessionStream(state.activeSessionId, () => ({
        turnId: 'sending', tool: 'Waiting for host', tools: [],
      }));
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: 'sending',
        payload: { label: 'First actual tool', totalCount: 1 } });
      check(state.streamingToolTotalCount === 1 && state.streamingTools.length === 1, 'waiting status is not a step');
      for (let i = 0; i < 95; i++) handleHubEvent({
        type: 'turn.tool', sessionId: state.activeSessionId, turnId: 'trace-test',
        ts: '2026-12-12T02:15:09Z',
        payload: { label: 'Tool ' + i + ' ' + 'long-path/'.repeat(20) },
      });
      check(state.streamingTools.length === 80 && state.streamingToolTotalCount === 95, '80 retained / 95 cumulative');
      const observedAt = state.streamingTools[0].at;
      check(observedAt === Date.parse('2026-12-12T02:15:09Z'), 'envelope timestamp recorded');
      state.sessionStreams.delete(state.activeSessionId);
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: 'trace-test', tools: state.streamingTools.slice(-8).map((step) => step.label), totalCount: 123,
      } });
      check(state.streamingTools.length === 80, 'reload and short reconnect retain persisted history');
      check(state.streamingTools[0].at === observedAt && state.streamingTools.at(-1).at === observedAt,
        'legacy server snapshot preserves observed timestamps');
      renderMessages();
      const trace = document.querySelector('details.activity-trace');
      check(trace && trace.querySelectorAll('li').length === 80, 'all retained steps rendered');
      check(trace.title.includes('123') && trace.querySelector('summary').textContent.includes('123'), 'server count in summary and title');
      trace.open = true;
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: 'trace-test', payload: { label: 'Final step' } });
      updateLiveSingleStreamRowInPlace();
      check(trace.title.includes('124') && trace.querySelector('summary').textContent.includes('124'), 'in-place cumulative count');
      const list = trace.querySelector('ol');
      check(list.firstElementChild.value === 124 && list.lastElementChild.value === 45, 'reverse absolute window numbering');
      check(list.firstElementChild.querySelector('.trace-step-text').textContent === 'Final step', 'latest text first');
      list.scrollTop = list.scrollHeight;
      handleHubEvent({ type: 'turn.state', sessionId: state.activeSessionId, payload: {
        active: true, turnId: 'trace-test', tools: state.streamingTools.slice(), totalCount: 999,
      } });
      updateLiveSingleStreamRowInPlace();
      check(list.firstElementChild.value === 999 && list.lastElementChild.value === 920, 'count-only snapshot renumbers');
      check(list.scrollTop === 0, 'changed trace returns to newest step');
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
      state.messages = [{ role: 'user', turnId: 'trace-test', content: 'Trace regression' },
        { role: 'assistant', turnId: 'trace-test', content: 'Completed answer' }];
      handleHubEvent({ type: 'turn.done', sessionId: state.activeSessionId, turnId: 'trace-test', payload: {} });
      await loadMessages(state.activeSessionId, { isPoll: true });
      const completed = document.querySelector('[data-completed-trace-turn-id] details');
      check(completed && !completed.querySelector('.is-live'), 'completion retains observed trace without running timer');
      completed.open = true;
      renderMessages();
      const completedList = document.querySelector('[data-completed-trace-turn-id] ol');
      check(completedList.firstElementChild.value === 999 && completedList.lastElementChild.value === 920,
        'completed rerender preserves descending absolute numbers');
      check(completedList.closest('details').open, 'completed expansion survives rerender');
      state.messages = [];
      state.completedExecutionTraces.clear();
      upsertSessionStream(state.activeSessionId, () => ({ turnId: 'one-step', tools: ['First'], totalCount: 1 }));
      renderMessages();
      check(!document.querySelector('.activity-trace'), 'one-step status has no redundant trace');
      handleHubEvent({ type: 'turn.tool', sessionId: state.activeSessionId, turnId: 'one-step',
        payload: { label: 'Second', totalCount: 2 } });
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
          tools: Array.from({ length: Math.min(total, 80) }, (_, i) => 'LongPath/'.repeat(40) + i), totalCount: total }));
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
      state.messages = [{ role: 'user', turnId: 'poll-first', content: 'Polling completion regression' },
        { role: 'assistant', turnId: 'poll-first', content: 'Polled final answer' }];
      upsertSessionStream(state.activeSessionId, () => ({ turnId: 'poll-first', totalCount: 12,
        tools: Array.from({ length: 12 }, (_, i) => 'Step ' + (i + 1)) }));
      renderMessages();
      await loadMessages(state.activeSessionId, { isPoll: true });
      check(!state.streamingTurnId, 'polling recognizes completion before done event');
      let polledList = document.querySelector('[data-completed-trace-turn-id="poll-first"] ol');
      check(polledList && polledList.firstElementChild.value === 12 && polledList.lastElementChild.value === 1,
        'poll-first completion retains descending trace');
      handleHubEvent({ type: 'turn.done', sessionId: state.activeSessionId, turnId: 'poll-first', payload: {} });
      await loadMessages(state.activeSessionId, { isPoll: true });
      polledList = document.querySelector('[data-completed-trace-turn-id="poll-first"] ol');
      check(polledList && polledList.firstElementChild.querySelector('.trace-step-text').textContent === 'Step 12',
        'late done event does not remove completed trace');
      check(document.querySelector('[data-turn-id="poll-first"].assistant').nextElementSibling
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
      type: 'turn.tool', sessionId: 'background-trace', turnId: 'background-turn', payload: { label: 'Step ' + i },
    });
    const background = state.sessionStreams.get('background-trace');
    check(background.tools.length === 80 && background.totalCount === 90, 'background trace parity');
    for (const [payload, expected] of [
      [{ label: 'Payload at', at: '2026-12-12T02:15:10Z', ts: 1 }, Date.parse('2026-12-12T02:15:10Z')],
      [{ label: 'Payload ts', at: 'invalid', ts: 2000 }, 2000],
      [{ label: 'Envelope fallback', at: 'invalid', ts: 'invalid' }, 3000],
    ]) {
      handleHubEvent({ type: 'turn.tool', sessionId: 'background-trace', turnId: 'background-turn', ts: 3000, payload });
      check(state.sessionStreams.get('background-trace').tools.at(-1).at === expected,
        'background payload and envelope timestamp priority');
    }
    handleHubEvent({ type: 'turn.state', sessionId: 'background-trace', payload: {
      active: true, turnId: 'new-background-turn', tools: ['New background tool'], totalCount: 1,
    } });
    check(state.sessionStreams.get('background-trace').totalCount === 1
      && state.sessionStreams.get('background-trace').tools.length === 1, 'background new turn resets trace');
    state.sessionStreams.delete('background-trace');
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
