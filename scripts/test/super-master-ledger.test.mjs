import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
const inboxSource = fs.readFileSync(new URL('../../web/decision-inbox.js', import.meta.url), 'utf8');

function load(context, ...names) {
  for (const name of names) {
    const start = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, name);
    const end = source.indexOf('\n  }', start) + 4;
    vm.runInContext(source.slice(start, end), context);
  }
}

test('dispatch reply summaries retain latest state, executor and ID even for long titles', () => {
  const c = vm.createContext({
    state: {}, stripSystemInjections: (v) => v,
    formatWorkOrderStatusText: (v) => v === 'blocked' ? '环境阻塞' : v,
    findRoomWorkOrder: () => ({ title: 'PR #42 ' + 'long'.repeat(100), status: 'blocked',
      targetHostIds: ['example-region-host'], error: 'Build unavailable' }),
  });
  load(c, 'buildReplyQuoteTarget');
  for (const key of ['workOrderMeta', 'dispatchMeta']) {
    const quote = c.buildReplyQuoteTarget({ messageId: 'notice', role: 'system',
      [key]: { workOrderId: 'wo_task', title: 'Old', status: 'running' } }, { sessionId: 'room' });
    assert.equal(quote.senderName, '派单');
    assert.match(quote.snippet, /\[环境阻塞\].*PR #42.*执行人：example-region-host.*wo_task/);
    assert.match(quote.snippet, /Build unavailable/);
    assert.ok(quote.snippet.length <= 180);
  }
  const legacy = c.buildReplyQuoteTarget({ messageId: 'old', role: 'system',
    dispatchMeta: { sessionId: 'execution', hostId: 'host', workspaceTitle: 'Workspace' } });
  assert.equal(legacy.senderName, '派单');
  assert.match(legacy.snippet, /Workspace.*host/);
});

test('jump to quote supports dispatch notice and ordinary rows with repeatable highlight', () => {
  const calls = [];
  const activity = { open: false };
  const row = { dataset: { messageId: 'notice' }, offsetWidth: 10,
    closest: (selector) => selector === '.sm-collab-card' ? activity : null,
    scrollIntoView: (v) => {
      assert.ok(activity.open, 'the collapsed group opens before scrolling');
      calls.push(v.block, v.behavior);
    },
    classList: { remove: (v) => calls.push('-' + v), add: (v) => calls.push('+' + v) } };
  const c = vm.createContext({
    state: { autoScrollPinned: true }, clearTimeout: () => {}, setTimeout: () => 1,
    window: { matchMedia: () => ({ matches: false }) },
    els: { messages: { querySelectorAll: (selector) => {
      assert.match(selector, /\.dispatch-notice-row\[data-message-id\]/);
      assert.match(selector, /\.msg-row\[data-message-id\]/);
      return [row];
    } } },
  });
  load(c, 'jumpToMessageById');
  assert.equal(c.jumpToMessageById('notice'), true);
  assert.equal(c.jumpToMessageById('notice'), true);
  assert.equal(c.state.autoScrollPinned, false);
  assert.ok(calls.includes('center') && calls.includes('+is-jump-highlight'));
  assert.ok(calls.includes('smooth'));
  c.window.matchMedia = () => ({ matches: true });
  assert.equal(c.jumpToMessageById('notice'), true);
  assert.ok(calls.includes('instant'));
  assert.equal(c.jumpToMessageById('missing'), false);
});

test('explicit incomplete lookup replies do not count as normal evidence', () => {
  const c = vm.createContext({});
  load(c, 'isIncompleteSuperMasterReceipt');
  for (const answer of ['未查到：工具不可用', '**核查结论：** 我没有查到记录', '缺少所需的工具，无法核查', 'MCP 未登录']) {
    assert.equal(c.isIncompleteSuperMasterReceipt({ status: 'ok', answer }), true, answer);
  }
  for (const answer of ['已核查：未发现紧急事项', '已找到记录，上一批才是未查到', '工具恢复后已核查']) {
    assert.equal(c.isIncompleteSuperMasterReceipt({ status: 'ok', answer }), false, answer);
  }
});

test('dispatch summaries support summary metadata and redact node errors', () => {
  const c = vm.createContext({
    state: {}, formatWorkOrderStatusText: (value) => value, findRoomWorkOrder: () => null,
  });
  load(c, 'buildReplyQuoteTarget');
  const quote = c.buildReplyQuoteTarget({ messageId: 'notice', role: 'system', dispatchMeta: {
    workOrderId: 'wo_task', status: 'running', title: 'Old title',
    summary: { status: 'blocked', title: 'Current title', targetHostIds: ['host'],
      nodes: { host: { error: 'token=private-node-error' } } },
  } }, { sessionId: 'room' });
  assert.match(quote.snippet, /\[blocked\] Current title.*host.*wo_task.*token=\[redacted\]/);
  assert.doesNotMatch(quote.snippet, /private-node-error|Old title/);
});

function fixture() {
  const calls = { cards: 0, badges: 0, ledger: 0, messages: 0, workOrderCards: 0, subviews: 0, scheduled: 0, errors: [] };
  const error = {
    textContent: '', hidden: true,
    classList: { toggle(_name, hidden) { error.hidden = hidden; } },
  };
  const context = vm.createContext({
    embedMode: false,
    document: { activeElement: null },
    state: {
      member: {}, activeSessionId: 'other', roomWorkOrders: new Map(), expandedMessageDetails: new Map(),
      sessions: [{ sessionId: 'sm', isSuperMaster: true }],
    },
    smPanelState: {
      loading: false, error: '', lastSyncAt: 0, syncing: false,
      activeWorkOrders: [], delegatedWorkOrders: [], pendingVerifications: [],
    },
    els: { smLedgerError: error, smLedgerModal: { contains: () => false, classList: { contains: () => false } } },
    refreshRenderedSmVerificationCards() { calls.cards++; },
    renderSuperMasterTopbarBadges() { calls.badges++; },
    renderSuperMasterLedgerList() { calls.ledger++; },
    renderMessages() { calls.messages++; },
    refreshRenderedWorkOrderCards() { calls.workOrderCards++; },
    syncRoomSubviewUI() { calls.subviews++; },
    scheduleSuperMasterLedgerRefresh() { calls.scheduled++; },
    isRoomSession(session) { return session?.kind === 'room'; },
    showTurnRailPreview(...args) { calls.errors.push(args); },
  });
  load(context, 'computeMessagesRenderSignature', 'captureMessageDetails', 'restoreMessageDetails',
    'mergeWorkOrderSnapshot', 'findCachedWorkOrderById', 'upsertSuperMasterWorkOrder', 'refreshSuperMasterWorkOrderViews',
    'getRoomWorkOrders', 'upsertRoomWorkOrder', 'renderSuperMasterLedgerError',
    'loadSuperMasterPanelState', 'reloadSuperMasterPanelState', 'syncSuperMasterAndSessionState', 'handleHubEvent',
    'resolveLiveWorkOrderVerificationState', 'loadRoomWorkOrders');
  return { context, calls, error };
}

const old = {
  workOrderId: 'wo', roomId: 'sm', title: 'Task', ownerKind: 'super_master',
  status: 'completed', verificationStatus: 'pending_verification', updatedAt: '2026-01-01T00:00:00Z',
};
const latest = { ...old, verificationStatus: 'verified', updatedAt: '2026-01-02T00:00:00Z' };
const page = (workOrders, extra = {}) => ({
  workOrders, offset: 0, limit: 100, total: workOrders.length, hasMore: false, ...extra,
});

test('decision retry opens its Super Master, preserves existing drafts and never auto-sends', async () => {
  const calls = [];
  const state = { activeSessionId: 'other', sessions: [
    { sessionId: 'sm', isSuperMaster: true }, { sessionId: 'other', isSuperMaster: true },
  ] };
  const promptInput = { value: 'Unsent human draft', focus() { calls.push('focus'); } };
  const { DecisionInbox } = vm.runInNewContext(`${inboxSource}\n({ DecisionInbox })`);
  const { chatRetry } = DecisionInbox.createChatActions({
    api: () => assert.fail('Chat retry must not send a turn'),
    getSessions: () => state.sessions,
    getActiveSession: () => state.sessions.find((session) => session.sessionId === state.activeSessionId),
    getCurrentSuperMasterSession: () => null,
    isWritableSuperMasterSession: (session) => Boolean(session?.isSuperMaster),
    selectSession: async (id) => { calls.push(id); state.activeSessionId = id; promptInput.value = 'Existing SM draft'; },
    promptInput,
    saveDraft: (id, value) => calls.push([id, value]),
    autoResizePrompt: () => calls.push('resize'),
    syncComposerActionButtons: () => calls.push('buttons'),
    closeLedger: ({ restoreFocus }) => calls.push(['close', restoreFocus]),
  });
  await chatRetry({ dispatchedBySuperMasterSessionId: 'sm' }, 'Safe continuation instruction');
  assert.equal(state.activeSessionId, 'sm');
  assert.equal(promptInput.value, 'Existing SM draft\n\nSafe continuation instruction');
  assert.deepEqual(calls, [['close', false], 'sm', ['sm', promptInput.value], 'resize', 'buttons', 'focus']);
  state.sessions = [];
  await assert.rejects(() => chatRetry({}, 'retry'), /Super Master/);
});

test('work-order links open the focused ledger outside rooms and preserve room navigation', () => {
  for (const active of [{ isSuperMaster: true }, { kind: 'direct' }, { kind: 'room', sessionId: 'room' }]) {
    const calls = [];
    const c = vm.createContext({
      getActiveSession: () => active,
      isRoomSession: (s) => s?.kind === 'room',
      openSuperMasterLedgerModal: (id) => calls.push(['ledger', id]),
      setRoomActiveTab: (tab, options) => calls.push([tab, options.workOrderId]),
      findRoomWorkOrder: () => null,
      loadRoomWorkOrders: async (id) => calls.push(['load', id]),
    });
    load(c, 'openWorkOrderDetail');
    c.openWorkOrderDetail('');
    assert.equal(calls.length, 0);
    c.openWorkOrderDetail('target');
    assert.deepEqual(calls, active.kind === 'room'
      ? [['workorders', 'target'], ['load', 'room']] : [['ledger', 'target']]);
  }
});

test('focused ledger clears hiding filters and locates the target after asynchronous loading', async () => {
  const calls = [];
  const modal = { classList: { contains: () => true, remove: (name) => calls.push(['modal', name]) } };
  let items = [];
  const card = {
    dataset: { ledgerWoId: 'target' }, offsetWidth: 100,
    scrollIntoView: () => calls.push(['scroll']),
    classList: { remove() {}, add: (name) => calls.push(['highlight', name]) },
    querySelectorAll: () => [],
  };
  const c = vm.createContext({
    document: { activeElement: null },
    state: { activeSessionId: 'sm' },
    els: { smLedgerModal: modal, smLedgerList: { querySelectorAll: () => items },
      smLedgerClose: { focus: () => calls.push(['focus']) } },
    smPanelState: { ledgerFilter: 'in_progress' },
    renderSuperMasterLedgerList: () => assert.equal(c.smPanelState.ledgerFilter, 'all'),
    loadSuperMasterPanelState: async () => { items = [card]; },
  });
  load(c, 'openSuperMasterLedgerModal');
  await c.openSuperMasterLedgerModal('target');
  assert.deepEqual(calls, [['modal', 'hidden'], ['focus'], ['scroll'], ['highlight', 'is-focus-highlight']]);
});

test('host update deferrals use Chinese text while unknown errors retain a bounded summary', () => {
  const c = vm.createContext({});
  load(c, 'formatHostUpdateStatus');
  for (const [code, text] of [
    ['status-unavailable', '节点正忙暂未回包，稍后自动重试'],
    ['active-turns', '有进行中任务，空闲后自动升级'],
    ['dirty-worktree', '工作区有未提交改动，已暂缓'],
    ['busy-or-stopped', '升级检查进行中'],
  ]) assert.equal(c.formatHostUpdateStatus(code), text);
  assert.equal(c.formatHostUpdateStatus('TLS certificate rejected\nretry failed'), 'TLS certificate rejected retry failed');
  assert.ok(c.formatHostUpdateStatus('x'.repeat(1000)).length <= 180);
  assert.equal(c.formatHostUpdateStatus(''), '');
  assert.match(source, /formatHostUpdateStatus\(updStatus\.lastError\)/);
});

test('background realtime work orders reconcile all ledger views and cards without rerendering another chat', () => {
  const { context: c, calls } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  c.smPanelState.delegatedWorkOrders = [old];
  c.smPanelState.pendingVerifications = [old];
  const emit = (workOrder) => c.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder } });
  emit(latest);
  assert.equal(c.findCachedWorkOrderById('wo').verificationStatus, 'verified');
  assert.equal(c.smPanelState.activeWorkOrders[0].verificationStatus, 'verified');
  assert.equal(c.smPanelState.delegatedWorkOrders[0].verificationStatus, 'verified');
  assert.equal(c.smPanelState.pendingVerifications.length, 0);
  assert.equal(c.resolveLiveWorkOrderVerificationState('wo').cls, 'is-verified');
  assert.equal(calls.cards, 1);
  assert.equal(calls.badges, 1);
  assert.equal(calls.ledger, 1);
  assert.equal(calls.messages, 0);
  assert.equal(calls.scheduled, 1, 'Successor events must reconcile predecessor decisions from the ACL-scoped server projection');
  emit(old);
  assert.equal(c.findCachedWorkOrderById('wo').verificationStatus, 'verified', 'Delayed events must not regress status');
  const newer = { ...old, updatedAt: '2026-01-03T00:00:00Z' };
  c.smPanelState.activeWorkOrders = [newer];
  assert.equal(c.findCachedWorkOrderById('wo').verificationStatus, 'pending_verification', 'A newer HTTP snapshot must win over old realtime cache');
});

test('realtime ledger refresh coalesces events and waits for an older in-flight snapshot before reloading', async () => {
  const { context: c } = fixture();
  const timers = [];
  c.setTimeout = (callback) => { timers.push(callback); return timers.length; };
  load(c, 'scheduleSuperMasterLedgerRefresh');
  let release;
  c.smPanelState.loading = true;
  c.smPanelState.loadPromise = new Promise((resolve) => { release = resolve; });
  let requests = 0;
  c.loadSuperMasterPanelState = async () => { requests++; };
  c.scheduleSuperMasterLedgerRefresh();
  c.scheduleSuperMasterLedgerRefresh();
  assert.equal(timers.length, 1);
  const pending = timers[0]();
  assert.equal(requests, 0);
  release();
  await pending;
  assert.equal(requests, 1);
  c.embedMode = true;
  c.scheduleSuperMasterLedgerRefresh();
  assert.equal(timers.length, 1, 'Shared embeds must not fetch the human ledger');
});

test('active realtime work orders patch cards once and ignore duplicate or stale snapshots after merging', () => {
  const { context: c, calls } = fixture();
  c.state.activeSessionId = 'sm';
  const emit = (workOrder) => c.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder } });
  emit(latest);
  const cached = c.getRoomWorkOrders('sm');
  emit({ ...latest });
  emit(old);
  assert.equal(c.getRoomWorkOrders('sm'), cached, 'No-op snapshots must retain cached identity');
  assert.equal(calls.workOrderCards, 1);
  assert.equal(calls.subviews, 1);
  assert.equal(calls.messages, 0);
  emit({ workOrderId: 'wo', status: 'failed', updatedAt: '2026-01-03T00:00:00Z' });
  assert.equal(c.getRoomWorkOrders('sm')[0].title, latest.title, 'Partial updates must retain snapshot fields');
  assert.equal(c.getRoomWorkOrders('sm')[0].status, 'failed');
  assert.equal(c.smPanelState.activeWorkOrders[0].status, 'failed');
  assert.equal(c.smPanelState.pendingVerifications.length, 0);
  assert.equal(calls.workOrderCards, 2);
  assert.equal(calls.subviews, 2);
  assert.equal(calls.messages, 0);
});

test('collaboration identity is per run, not per turn or receipt text', () => {
  const c = vm.createContext({});
  load(c, 'isSameMessage');
  const batch = { role: 'system', turnId: 'turn', content: 'Same summary', superMasterRun: { runId: 'one' } };
  assert.equal(c.isSameMessage(batch, { ...batch, superMasterRun: { runId: 'two' } }), false);
  assert.equal(c.isSameMessage(batch, { ...batch, turnId: '', content: '', superMasterRun: { runId: 'one' } }), true);
  assert.equal(c.isSameMessage(batch, { ...batch, superMasterRun: undefined }), false);
});

test('late collaboration events patch the matching batch and reject stale live or paged snapshots', () => {
  const { context: c, calls } = fixture();
  load(c, 'preferSuperMasterRun', 'mergeSuperMasterRunMessage', 'mergePagedMessages', 'getMessageTimestampMs', 'isSameMessage');
  c.state.activeSessionId = 'sm';
  c.state.messagePaging = {};
  const partial = { runId: 'run', status: 'partial', completedAt: '2026-01-01T00:00:00Z' };
  const neighbor = { runId: 'neighbor', status: 'completed' };
  c.state.messages = [{
    messageId: 'stored-card', superMasterRun: partial,
  }, { messageId: 'neighbor', superMasterRun: neighbor }];
  const row = { dataset: { renderKey: 'receipt' }, _collabRuns: [partial, neighbor], firstElementChild: { open: true },
    _captureCollabDisclosure() {} };
  c.els.messages = { children: [row] };
  c.hasActiveSelectionInMessages = () => false;
  c.restoreMessageDetails = (candidate, key) => { candidate.firstElementChild.dataset.collapseKey = key; };
  c.buildSuperMasterRunCard = (runs) => ({
    _collabRuns: runs, firstElementChild: { open: false, dataset: {} },
    _restoreCollabDisclosure(wasOpen) { this.firstElementChild.open = wasOpen; },
  });
  let patches = 0;
  c.patchSuperMasterRunCard = (row, candidate) => {
    patches++;
    assert.equal(candidate.firstElementChild.open, true);
    row._collabRuns = candidate._collabRuns;
  };
  const run = { runId: 'run', status: 'completed', okCount: 1, completedAt: '2026-01-01T00:00:00Z',
    results: [{ status: 'ok', checkedAt: '2026-01-01T00:01:00Z' }] };
  const emit = (run, sessionId = 'sm') => c.handleHubEvent({ type: 'super_master.run', sessionId, payload: { run } });
  emit(run);
  emit({ ...run });
  emit(partial);
  emit({ runId: 'run', status: 'running', completedAt: '2026-01-01T00:02:00Z' });
  emit({ runId: 'ignored' }, 'other');
  assert.equal(patches, 1);
  assert.equal(calls.messages, 0);
  assert.equal(row._collabRuns[0], run);
  assert.equal(row._collabRuns[1], neighbor);
  assert.equal(c.state.messages.length, 2);
  const merged = c.mergePagedMessages(c.state.messages, [
    { messageId: 'smrun_run', role: 'system', superMasterRun: partial, seq: 10, turnId: 'turn' },
    { messageId: 'smrun_run', role: 'system', superMasterRun: partial, seq: 10, turnId: 'turn' },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].superMasterRun, run);
  assert.equal(merged[0].turnId, 'turn');
  const legacy = { role: 'system', superMasterRun: { ...run, turnId: 'nested' } };
  const replayed = c.mergePagedMessages([legacy], [legacy]);
  assert.equal(replayed[0].turnId, undefined);
  assert.equal(replayed[0].superMasterRun.turnId, 'nested');
  emit({ runId: 'new' });
  assert.equal(c.state.messages.length, 3);
  assert.equal(calls.messages, 1);
});

test('an offscreen receipt waits for its page instead of bridging an unloaded message range', () => {
  const { context: c, calls } = fixture();
  load(c, 'preferSuperMasterRun', 'mergeSuperMasterRunMessage', 'mergePagedMessages', 'getMessageTimestampMs',
    'isSameMessage', 'mergeAttachmentFields', 'mergeVisibleMessages', 'mergePendingSuperMasterRuns', 'cacheHiddenSuperMasterRuns');
  c.state.activeSessionId = 'sm';
  c.state.messagePaging = { hasMore: true };
  c.state.messages = [{ messageId: 'latest', role: 'user', createdAt: '2026-01-02T00:00:00Z' }];
  const run = { runId: 'older', status: 'completed', okCount: 1, createdAt: '2026-01-01T00:00:00Z' };
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', ts: run.createdAt, payload: { run } });
  assert.equal(c.state.messages.length, 1);
  assert.equal(calls.messages, 0);
  assert.equal(c.mergeVisibleMessages(c.state.messages).length, 1);
  const page = c.mergePendingSuperMasterRuns(c.state.messagePaging, [
    { role: 'system', messageId: 'smrun_older', createdAt: run.createdAt, superMasterRun: { ...run, status: 'partial', okCount: 0 } },
  ]);
  assert.equal(page.length, 1);
  assert.equal(page[0].superMasterRun, run);
  assert.equal(c.state.messagePaging.pendingRuns.length, 0);
  const delayed = { ...run, runId: 'delayed', createdAt: '2026-01-01T00:30:00Z' };
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', ts: delayed.createdAt, payload: { run: delayed } });
  const earlier = { messageId: 'before', role: 'assistant', createdAt: '2026-01-01T00:00:00Z' };
  const later = { messageId: 'after', role: 'assistant', createdAt: '2026-01-01T01:00:00Z' };
  const restored = c.mergePendingSuperMasterRuns(c.state.messagePaging, [earlier, later], earlier, later);
  assert.equal(restored.length, 3);
  assert.equal(restored[1].superMasterRun, delayed);
  assert.equal(restored[1]._unplacedCollab, true);
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', ts: delayed.createdAt, payload: { run: delayed } });
  const gap = c.mergePendingSuperMasterRuns(c.state.messagePaging, [earlier], earlier, later, true);
  assert.equal(gap[1].superMasterRun, delayed);
  c.state.messagePaging.viewingOlder = true;
  const offscreen = { messageId: 'offscreen', role: 'system', createdAt: delayed.createdAt, superMasterRun: delayed };
  assert.equal(c.mergeVisibleMessages([offscreen]).length, 1);
  c.state.messagePaging.viewingOlder = false;
  assert.equal(c.mergeVisibleMessages(c.state.messages).length, 1);
  const refresh = c.mergeVisibleMessages([{ ...offscreen, superMasterRun: { ...delayed, status: 'partial', okCount: 0 } }]);
  assert.equal(refresh[0].superMasterRun, delayed);
});

test('window trimming retains the freshest run for a later page', () => {
  const { context: c } = fixture();
  load(c, 'boundMessageWindow', 'cacheHiddenSuperMasterRuns', 'mergePendingSuperMasterRuns', 'mergePagedMessages',
    'preferSuperMasterRun', 'mergeSuperMasterRunMessage', 'isSameMessage', 'getMessageTimestampMs');
  for (const viewingOlder of [true, false]) {
    const run = { runId: 'pruned', status: 'completed', okCount: 1 };
    const receipt = { messageId: 'receipt', role: 'system', superMasterRun: run };
    const messages = Array.from({ length: 180 }, (_, index) => ({ messageId: `m${index}`, role: 'assistant' }));
    c.state.messages = viewingOlder ? [...messages, receipt] : [receipt, ...messages];
    c.state.autoScrollPinned = !viewingOlder;
    c.state.messagePaging = { viewingOlder };
    c.boundMessageWindow();
    assert.equal(c.state.messages.length, 180);
    assert.equal(c.state.messages.includes(receipt), false);
    const result = c.mergePendingSuperMasterRuns(c.state.messagePaging, [
      { ...receipt, superMasterRun: { ...run, status: 'partial', okCount: 0 } },
    ]);
    assert.equal(result[0].superMasterRun, run);
  }
});

test('returning to the latest page restores unpublished runs without claiming adjacency', () => {
  const { context: c } = fixture();
  load(c, 'mergePendingSuperMasterRuns', 'mergeVisibleMessages', 'mergePagedMessages', 'mergeSuperMasterRunMessage',
    'preferSuperMasterRun', 'isSameMessage', 'getMessageTimestampMs');
  const message = (id, time) => ({ messageId: id, role: 'assistant', createdAt: `2026-01-01T${time}:00Z` });
  const receipt = (id, started, published) => ({
    ...message(`smrun_${id}`, started), role: 'system', _provisionalCollab: `2026-01-01T${published}:00Z`,
    superMasterRun: { runId: id, status: 'running', turnId: 'turn' },
  });
  const earlier = receipt('outside', '00:00', '00:30');
  const between = receipt('between', '00:30', '01:30');
  const after = receipt('after', '01:45', '03:00');
  c.state.messages = [];
  c.state.messagePaging = { pendingRuns: [earlier, between, after], hasMore: true };
  const incoming = [message('first', '01:00'), message('last', '02:00')];
  const latest = c.mergeVisibleMessages(incoming, { latestPage: true });
  assert.equal(latest.map((item) => item.messageId).join(','), 'first,smrun_between,last,smrun_after');
  assert.ok(latest[1]._unplacedCollab && latest[3]._unplacedCollab);
  assert.equal(c.state.messagePaging.pendingRuns.length, 1);
  assert.equal(c.state.messagePaging.pendingRuns[0], earlier);
  c.state.messages = latest;
  const { _provisionalCollab, ...stored } = between;
  const refreshed = c.mergeVisibleMessages([{ ...stored, seq: 2 }], { latestPage: true });
  assert.equal(refreshed.filter((item) => item.messageId === stored.messageId).length, 1);
  assert.equal(refreshed.find((item) => item.messageId === stored.messageId)._unplacedCollab, undefined);
});

test('a rebroadcast updates a known older receipt without appending it to the latest group', () => {
  const { context: c } = fixture();
  load(c, 'mergePendingSuperMasterRuns', 'mergeVisibleMessages', 'mergePagedMessages', 'mergeSuperMasterRunMessage',
    'preferSuperMasterRun', 'isSameMessage', 'getMessageTimestampMs');
  const older = { role: 'system', messageId: 'smrun_old', seq: 1, createdAt: '2026-01-01T00:09:00Z',
    superMasterRun: { runId: 'old', status: 'partial', okCount: 0 } };
  const latest = { role: 'system', messageId: 'smrun_new', seq: 3, createdAt: '2026-01-01T00:12:00Z',
    turnId: 'later', superMasterRun: { runId: 'new', status: 'completed', okCount: 1 } };
  c.state.activeSessionId = 'sm';
  c.state.messagePaging = { hasMore: true, pendingRuns: [older] };
  c.state.messages = [latest];
  const updated = { runId: 'old', status: 'completed', okCount: 1 };
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', ts: '2026-01-01T00:13:00Z', payload: { run: updated } });
  assert.equal(c.state.messages.length, 1);
  assert.equal(c.mergeVisibleMessages([latest], { latestPage: true }).length, 1);
  const [restored] = c.mergePendingSuperMasterRuns(c.state.messagePaging, [older]);
  assert.equal(restored.superMasterRun, updated);
  assert.equal(restored.seq, older.seq);
  assert.equal(restored._provisionalCollab, undefined);
});

test('a rebroadcast from before the loaded window stays standalone without a known placement', () => {
  const { context: c } = fixture();
  load(c, 'groupSuperMasterMessages', 'getMessageTimestampMs');
  c.state.activeSessionId = 'sm';
  c.state.messagePaging = { hasMore: true };
  c.state.messages = [
    { role: 'user', messageId: 'prompt', turnId: 'later', createdAt: '2026-01-01T00:10:00Z' },
    { role: 'system', messageId: 'smrun_now', turnId: 'later', createdAt: '2026-01-01T00:12:00Z',
      superMasterRun: { runId: 'now', status: 'completed' } },
  ];
  const run = { runId: 'unknown', status: 'completed', createdAt: '2026-01-01T00:09:00Z' };
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', ts: '2026-01-01T00:13:00Z', payload: { run } });
  const cards = c.groupSuperMasterMessages(c.state.messages, 'sm').filter((item) => item._collabRuns);
  assert.equal(cards.length, 2);
  assert.equal(cards[1]._collabRuns[0], run);
});

test('a newly published receipt stays after intervening messages despite its earlier start time', () => {
  const { context: c } = fixture();
  load(c, 'preferSuperMasterRun', 'mergeSuperMasterRunMessage', 'mergePagedMessages', 'getMessageTimestampMs', 'isSameMessage');
  c.state.activeSessionId = 'sm';
  c.state.messagePaging = {};
  const assistant = { messageId: 'reply', seq: 1, role: 'assistant', createdAt: '2026-01-01T01:00:00Z' };
  const run = { runId: 'run', createdAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T02:00:00Z' };
  c.state.messages = [assistant];
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', payload: { run } });
  assert.equal(c.state.messages[0], assistant);
  const stored = { messageId: 'smrun_run', seq: 2, role: 'system', createdAt: run.createdAt, superMasterRun: run };
  assert.equal(JSON.stringify(c.mergePagedMessages(c.state.messages, [stored]).map((m) => m.messageId)),
    JSON.stringify(['reply', 'smrun_run']));
});

test('a received snapshot with attempt evidence beats an otherwise identical timeout snapshot', () => {
  const c = vm.createContext({});
  load(c, 'preferSuperMasterRun');
  const timeout = { status: 'partial', completedAt: '2026-01-01T00:01:00Z', results: [
    { hostId: 'source', status: 'timeout', checkedAt: '2026-01-01T00:01:00Z', executionState: 'unknown' },
  ] };
  const terminal = { ...timeout, results: [{ ...timeout.results[0], executionState: 'confirmed_stopped' }] };
  assert.equal(c.preferSuperMasterRun(timeout, terminal), terminal);
  assert.equal(c.preferSuperMasterRun(terminal, timeout), terminal);
});

test('legacy collaboration runs cannot bridge a known turn, message or session boundary', () => {
  const c = vm.createContext({});
  load(c, 'groupSuperMasterMessages');
  const batch = (runId, turnId, sessionId = 'sm') => ({ role: 'system', sessionId, turnId, superMasterRun: { runId } });
  const groups = c.groupSuperMasterMessages([
    batch('one', 'a'), batch('two'), batch('three', 'b'), batch('three', 'b'), batch('four', 'b'),
    { role: 'assistant', turnId: 'b' }, batch('five', 'b'), batch('six', 'b', 'other'),
  ], 'sm');
  assert.equal(JSON.stringify(groups.map((m) => m._collabRuns?.map((run) => run.runId) || m.role)),
    JSON.stringify([['one', 'two'], ['three', 'four'], 'assistant', ['five'], ['six']]));
  const one = batch('one', 'a');
  const two = batch('two', 'a');
  const legacy = batch('legacy');
  const other = { role: 'assistant', turnId: 'b' };
  const placed = c.groupSuperMasterMessages([one, two, legacy, other], 'sm', [one, other, legacy, two]);
  assert.equal(JSON.stringify(placed.map((m) => m._collabRuns?.map((run) => run.runId) || m.role)),
    JSON.stringify([['one', 'two'], ['legacy'], 'assistant']));
  const nested = { ...legacy, superMasterRun: { ...legacy.superMasterRun, turnId: 'a' } };
  const nestedPlaced = c.groupSuperMasterMessages([one, nested, other], 'sm', [one, other, nested]);
  assert.equal(nestedPlaced.length, 3);
  load(c, 'traceCount', 'hasExecutionEvidence', 'attachCompletedExecutionTraces');
  const timeline = [one, nested];
  const traced = c.groupSuperMasterMessages(c.attachCompletedExecutionTraces(timeline, [{ turnId: 'a', totalCount: 1 }]),
    'sm', timeline);
  assert.equal(traced.length, 3);
  assert.equal(traced[1]._completedExecutionTrace.turnId, 'a');
});

test('ledger failures remain visible until retry succeeds, with one request shared by concurrent refreshes', async () => {
  const { context: c, error } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  let release;
  let requests = 0;
  c.api = async (route) => {
    assert.equal(route, '/api/super-master/work-orders?limit=100&offset=0&status=all');
    requests++;
    return new Promise((_resolve, reject) => { release = reject; });
  };
  const first = c.loadSuperMasterPanelState();
  const concurrent = c.loadSuperMasterPanelState();
  release(new Error('413 DIRECTORY_BUDGET_EXCEEDED'));
  await Promise.all([first, concurrent]);
  assert.equal(requests, 1);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /413 DIRECTORY_BUDGET_EXCEEDED/);
  assert.match(error.textContent, /刷新/);
  assert.equal(c.smPanelState.activeWorkOrders[0].workOrderId, 'wo');
  c.api = async () => page([latest]);
  await c.loadSuperMasterPanelState();
  assert.equal(error.hidden, true);
  assert.equal(c.smPanelState.activeWorkOrders[0].verificationStatus, 'verified');
});

function loadLedgerRenderer(context, DecisionInbox) {
  DecisionInbox.createChatActions = () => ({});
  Object.assign(context, {
    window: { DecisionInbox },
    serverQueue: {}, QueueManager: {},
    getActiveSession: undefined, getCurrentSuperMasterSession: undefined, isWritableSuperMasterSession: undefined,
    selectSession: undefined, closeSuperMasterLedgerModal: undefined, saveDraft: undefined, autoResizePrompt: undefined,
    syncComposerActionButtons: undefined, formatSyncNetworkError: undefined,
  });
  load(context, 'getGlobalLedgerWorkOrders', 'renderSuperMasterLedgerList');
}

test('post-cleanup refresh waits for a pre-POST load and then requests a fresh ledger', async () => {
  const { context: c } = fixture();
  let refresh, release;
  c.els.smLedgerList = {};
  loadLedgerRenderer(c, class {
    constructor(options) { refresh = options.refresh; }
    render() {}
  });
  const offsets = [];
  c.api = async (route) => {
    offsets.push(Number(new URL(route, 'http://localhost').searchParams.get('offset')));
    if (offsets.length === 1) return new Promise((resolve) => { release = resolve; });
    return page([latest, { ...latest, workOrderId: 'arrived' }]);
  };
  c.renderSuperMasterLedgerList();
  const prePostLoad = c.loadSuperMasterPanelState();
  const postCleanupRefresh = refresh();
  assert.deepEqual(offsets, [0]);
  release(page([old]));
  await Promise.all([prePostLoad, postCleanupRefresh]);
  assert.deepEqual(offsets, [0, 0]);
  assert.equal(c.smPanelState.activeWorkOrders[1].workOrderId, 'arrived');
});

test('events during post-cleanup reconciliation cause one follow-up refresh after bulk settles', async () => {
  const { context: c } = fixture();
  let refresh, settle, release;
  const timers = [], requests = [];
  c.setTimeout = (callback) => { timers.push(callback); return timers.length; };
  c.els.smLedgerList = {};
  loadLedgerRenderer(c, class {
    constructor(options) { refresh = options.refresh; settle = options.onBulkSettled; this.bulkPending = true; }
    render() {}
  });
  load(c, 'scheduleSuperMasterLedgerRefresh');
  c.api = async (route) => {
    requests.push(Number(new URL(route, 'http://localhost').searchParams.get('offset')));
    if (requests.length === 1) return new Promise((resolve) => { release = resolve; });
    return page([{ ...latest, bucket: 'completed_digest' }]);
  };
  c.renderSuperMasterLedgerList();
  c.scheduleSuperMasterLedgerRefresh();
  assert.equal(timers.length, 0, 'Events during the POST are covered by its refresh');
  const reconciled = refresh({ afterBulk: true });
  c.scheduleSuperMasterLedgerRefresh();
  c.scheduleSuperMasterLedgerRefresh();
  assert.equal(timers.length, 0, 'Do not launch parallel GETs during the reconciliation');
  release(page([{ ...old, bucket: 'needs_decision' }]));
  await reconciled;
  c.smPanelState.inbox.bulkPending = false;
  settle?.();
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.deepEqual(requests, [0, 0]);
  assert.equal(c.smPanelState.activeWorkOrders[0].bucket, 'completed_digest');
});

test('stale HTTP responses cannot overwrite realtime updates or omit orders arriving during a fetch', async () => {
  const { context: c } = fixture();
  let release;
  c.api = async () => new Promise((resolve) => { release = resolve; });
  const pending = c.loadSuperMasterPanelState();
  c.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder: latest } });
  const arriving = { ...latest, workOrderId: 'new', updatedAt: '9999-01-01T00:00:00Z' };
  c.handleHubEvent({ type: 'room.work_order', sessionId: 'sm', payload: { workOrder: arriving } });
  release(page([old], { generatedAt: old.updatedAt }));
  await pending;
  assert.equal(c.smPanelState.activeWorkOrders.length, 2);
  assert.equal(c.findCachedWorkOrderById('wo').verificationStatus, 'verified');
  assert.equal(c.smPanelState.pendingVerifications.length, 0);
  c.api = async () => ({ workOrders: [old] });
  await c.loadRoomWorkOrders('sm');
  assert.equal(c.state.roomWorkOrders.get('sm').length, 2);
  assert.equal(c.findCachedWorkOrderById('wo').verificationStatus, 'verified');
});

test('ledger follows independent pages atomically without fetching directory or policy', async () => {
  const { context: c, calls } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  c.smPanelState.policy = { marker: 'retained' };
  c.smPanelState.activeGuardCount = 3;
  const orders = Array.from({ length: 101 }, (_, i) => ({ ...latest, workOrderId: `page-${i}` }));
  const requests = [];
  let release;
  c.api = async (route) => {
    requests.push(route);
    if (requests.length === 1) return page(orders.slice(0, 100), { total: 101, hasMore: true });
    assert.equal(c.smPanelState.activeWorkOrders[0].workOrderId, 'wo', 'First page must not replace the complete old snapshot');
    return new Promise((resolve) => { release = resolve; });
  };
  const loading = c.loadSuperMasterPanelState();
  await new Promise(setImmediate);
  release(page(orders.slice(100), { total: 101, offset: 100 }));
  await loading;
  assert.equal(c.smPanelState.activeWorkOrders.length, 101);
  assert.equal(c.smPanelState.delegatedWorkOrders.length, 101);
  assert.equal(c.smPanelState.policy.marker, 'retained');
  assert.equal(c.smPanelState.activeGuardCount, 3);
  assert.equal(calls.badges, 1);
  assert.deepEqual(requests, [
    '/api/super-master/work-orders?limit=100&offset=0&status=all',
    '/api/super-master/work-orders?limit=100&offset=100&status=all',
  ]);
});

test('ledger retries total drift and cross-page duplicates from zero without publishing partial attempts', async () => {
  const { context: c, error } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  const offsets = [], delays = [];
  c.setTimeout = (resume, delay) => { delays.push(delay); resume(); };
  const other = { ...latest, workOrderId: 'other' };
  const pages = [
    page([latest], { total: 2, hasMore: true }),
    page([], { offset: 1, total: 0 }),
    page([latest], { total: 2, hasMore: true }),
    page([latest], { offset: 1, total: 2 }),
    page([other]),
  ];
  c.api = async (route) => {
    offsets.push(Number(new URL(route, 'http://localhost').searchParams.get('offset')));
    assert.equal(c.smPanelState.activeWorkOrders[0], old);
    assert.equal(error.hidden, true);
    return pages.shift();
  };
  await c.loadSuperMasterPanelState();
  assert.deepEqual(offsets, [0, 1, 0, 1, 0]);
  assert.deepEqual(delays, [150, 300]);
  assert.equal(error.hidden, true);
  assert.equal(c.smPanelState.activeWorkOrders[0].workOrderId, 'other');
});

test('persistent ledger drift stops after two retries and keeps the old snapshot', async () => {
  const { context: c, error } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  const offsets = [];
  c.setTimeout = (resume) => resume();
  c.api = async (route) => {
    const offset = Number(new URL(route, 'http://localhost').searchParams.get('offset'));
    offsets.push(offset);
    return offset === 0 ? page([latest], { total: 2, hasMore: true }) : page([], { offset, total: 1 });
  };
  await c.loadSuperMasterPanelState();
  assert.deepEqual(offsets, [0, 1, 0, 1, 0, 1]);
  assert.equal(c.smPanelState.activeWorkOrders[0], old);
  assert.match(error.textContent, /持续更新.*刷新/);
});

test('ledger detects a same-total replacement without duplicate IDs and retries the snapshot', async () => {
  const { context: c, error } = fixture();
  c.setTimeout = (resume) => resume();
  const offsets = [];
  const revised = { ...latest, workOrderId: 'revised' };
  const unchanged = { ...latest, workOrderId: 'unchanged' };
  const last = { ...latest, workOrderId: 'last' };
  const previousKey = 'a'.repeat(64), currentKey = 'b'.repeat(64);
  const pages = [
    page([latest], { total: 2, hasMore: true, snapshotKey: previousKey }),
    page([last], { offset: 1, total: 2, snapshotKey: currentKey }),
    page([revised], { total: 2, hasMore: true, snapshotKey: currentKey }),
    page([last], { offset: 1, total: 2, snapshotKey: currentKey }),
  ];
  c.api = async (route) => {
    offsets.push(Number(new URL(route, 'http://localhost').searchParams.get('offset')));
    return pages.shift();
  };
  c.smPanelState.activeWorkOrders = [unchanged];
  await c.loadSuperMasterPanelState();
  assert.deepEqual(offsets, [0, 1, 0, 1]);
  assert.equal(error.hidden, true);
  assert.deepEqual(Array.from(c.smPanelState.activeWorkOrders, (order) => order.workOrderId), ['revised', 'last']);
});

test('ledger retries an early final page and retains the old snapshot if completeness never recovers', async () => {
  const { context: c, error } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  const offsets = [];
  c.setTimeout = (resume) => resume();
  c.api = async (route) => {
    const offset = Number(new URL(route, 'http://localhost').searchParams.get('offset'));
    offsets.push(offset);
    return offset === 0 ? page([latest], { total: 3, hasMore: true })
      : page([{ ...latest, workOrderId: 'other' }], { offset, total: 3 });
  };
  await c.loadSuperMasterPanelState();
  assert.deepEqual(offsets, [0, 1, 0, 1, 0, 1]);
  assert.equal(c.smPanelState.activeWorkOrders[0], old);
  assert.match(error.textContent, /持续更新.*刷新/);
});

test('second-page failures and malformed pagination leave the previous complete ledger visible with an error', async () => {
  for (const invalid of [
    null,
    { workOrders: [], offset: 50, total: 60, hasMore: true },
    page([latest], { offset: 2, total: 2 }),
    page([{ ...latest, workOrderId: 'other' }], { offset: 1, total: 2, hasMore: true }),
    page([{ workOrderId: '' }], { offset: 1, total: 2 }),
    page([latest, latest], { offset: 1, total: 3 }),
    page([{ ...latest, workOrderId: 'other' }], { offset: 1, total: 2, snapshotKey: 'invalid' }),
    new Error('Second page unavailable'),
  ]) {
    const { context: c, error } = fixture();
    c.smPanelState.activeWorkOrders = [old];
    let count = 0;
    c.api = async () => {
      if (count++ === 0) return page([latest], { total: 2, hasMore: true });
      if (invalid instanceof Error) throw invalid;
      return invalid;
    };
    await c.loadSuperMasterPanelState();
    assert.equal(count, 2);
    assert.equal(c.smPanelState.activeWorkOrders[0].verificationStatus, 'pending_verification');
    assert.equal(error.hidden, false);
    assert.match(error.textContent, invalid instanceof Error ? /Second page unavailable/ : /响应格式异常/);
  }
});

test('foreground synchronization is debounced, refreshes active session state, and reconnect bypasses debounce', async () => {
  const { context: c, calls } = fixture();
  let ledger = 0;
  let messages = 0;
  let orders = 0;
  let now = 10000;
  c.Date = { now: () => now };
  c.state.activeSessionId = 'sm';
  c.loadSuperMasterPanelState = async () => { ledger++; };
  c.loadMessages = async (id, options) => { assert.equal(id, 'sm'); assert.equal(options.isPoll, true); messages++; };
  c.loadRoomWorkOrders = async () => { orders++; };
  await c.syncSuperMasterAndSessionState();
  await c.syncSuperMasterAndSessionState();
  now += 5001;
  await c.syncSuperMasterAndSessionState();
  await c.syncSuperMasterAndSessionState({ force: true });
  assert.deepEqual([ledger, messages, orders], [3, 3, 3]);
  c.embedMode = true;
  await c.syncSuperMasterAndSessionState({ force: true });
  assert.deepEqual([ledger, messages, orders], [3, 4, 4], 'Embedded sessions must not fetch the global ledger');
  assert.equal(calls.errors.length, 0);
});

test('WebPubSub reconnect reconciles only after the current session subscription is acknowledged', async () => {
  const { context: c } = fixture();
  let socket;
  let synced = 0;
  const queues = [];
  const sent = [];
  c.WebSocket = class {
    constructor() { socket = this; this.events = {}; }
    addEventListener(name, callback) { this.events[name] = callback; }
  };
  c.setTimeout = () => 1;
  c.clearTimeout = () => {};
  c.closeWebSocket = () => {};
  c.markRealtimeHealthy = () => {};
  c.sendWsCommand = (command) => sent.push(command);
  c.api = async () => ({ mode: 'webpubsub', url: 'wss://example.invalid', memberGroup: 'member:owner' });
  c.syncSuperMasterAndSessionState = async (options) => { assert.equal(options.force, true); synced++; };
  c.refreshQueue = async (sessionId) => { queues.push(sessionId); };
  c.els.transportPill = {};
  c.state.ackSeq = 1;
  load(c, 'connectRealtime');
  const connecting = c.connectRealtime();
  await new Promise(setImmediate);
  socket.events.open();
  assert.equal(synced, 0);
  assert.deepEqual(queues, []);
  const join = sent.find((command) => command.group === 'session:other');
  socket.events.message({ data: JSON.stringify({ type: 'ack', ackId: join.ackId, success: true }) });
  await connecting;
  assert.equal(synced, 1);
  assert.deepEqual(queues, ['other']);
});

test('issue-171: formatLocalDateTime converts UTC ISO to local time and isSuperMasterBatchSuperseded detects superseded preflight failures', () => {
  const { context: c } = fixture();
  load(c, 'formatLocalDateTime', 'formatSuperMasterBatchLabel', 'isSuperMasterBatchSuperseded');
  const iso = '2026-12-15T01:02:03.000Z';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  const expectedLocal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  assert.equal(c.formatLocalDateTime(iso), expectedLocal);
  assert.equal(c.formatSuperMasterBatchLabel({ createdAt: iso }, 0), `第 1 批 · ${expectedLocal}`);
  assert.equal(c.formatLocalDateTime('not-a-date'), 'not-a-date');
  assert.equal(c.formatLocalDateTime(''), '');

  const failedBatch = {
    runId: 'run-1',
    requiredMcp: 'github-mcp-server',
    status: 'partial',
    results: [{ hostId: 'h1', status: 'failed', preflightFailure: 'workspace_unavailable', error: 'no local repo' }],
    unavailableSources: [{ hostId: 'h1', status: 'failed', preflightFailure: 'workspace_unavailable' }],
  };
  const okBatch = {
    runId: 'run-2',
    requiredMcp: 'github-mcp-server',
    status: 'completed',
    okCount: 1,
    checkedCount: 1,
    unavailableCount: 0,
    results: [{ hostId: 'h2', status: 'ok', answer: 'PR #123 is open' }],
    unavailableSources: [],
  };
  assert.equal(c.isSuperMasterBatchSuperseded([failedBatch, okBatch], 0), true);
  assert.equal(c.isSuperMasterBatchSuperseded([failedBatch, okBatch], 1), false);
  assert.equal(c.isSuperMasterBatchSuperseded([failedBatch], 0), false);
});

test('compacted room.work_order broadcasts preserve hydrated detail fields in mergeWorkOrderSnapshot and trigger REST hydration when opening detail', () => {
  const { context: c } = fixture();
  const loadedRooms = [];
  const scheduled = [];
  c.loadRoomWorkOrders = async (roomId) => { loadedRooms.push(roomId); };
  c.setRoomActiveTab = (tab, opts = {}) => {
    c.state.roomActiveTab = tab;
    c.state.activeWorkOrderId = opts.workOrderId || '';
  };
  c.getActiveSession = () => ({ sessionId: 'room1', kind: 'room' });
  c.isRoomSession = (s) => Boolean(s && s.kind === 'room');
  c.findRoomWorkOrder = (roomId, id) => (c.state.roomWorkOrders.get(roomId) || []).find((w) => w.workOrderId === id) || null;
  c.clearTimeout = () => {};
  c.setTimeout = (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; };
  load(c, 'mergeWorkOrderSnapshot', 'scheduleRoomWorkOrdersRefresh', 'openWorkOrderDetail');

  // 1. Newer broadcastCompact snapshot merged over full REST snapshot retains prompt, configSnapshot.nodes, and full append fields
  const fullRest = {
    workOrderId: 'wo_detail',
    roomId: 'room1',
    status: 'running',
    updatedAt: '2026-12-16T00:01:00.000Z',
    prompt: 'Full detailed task prompt that must not be lost',
    configSnapshot: {
      executionMode: 'autopilot',
      projectRepo: { repo: 'example/demo' },
      nodes: { worker: { workspacePath: '/workspace/demo', model: 'gpt-6.3-astra' } },
    },
    nodes: {
      worker: { hostId: 'worker', status: 'completed', completedAt: '2026-12-16T00:01:00.000Z', resultPreview: 'R'.repeat(600) },
    },
    appends: [
      { appendId: 'app_1', status: 'completed', content: 'A'.repeat(400), resultPreview: 'Full append result preview' },
    ],
  };
  const newerCompact = {
    workOrderId: 'wo_detail',
    roomId: 'room1',
    status: 'completed',
    verificationStatus: 'verified',
    updatedAt: '2026-12-16T00:02:00.000Z',
    broadcastCompact: true,
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: 'example/demo' } },
    nodes: {
      worker: { hostId: 'worker', status: 'completed', completedAt: '2026-12-16T00:01:00.000Z', resultPreview: 'R'.repeat(300) },
    },
    appends: [
      { appendId: 'app_1', status: 'completed', content: 'A'.repeat(160) },
    ],
  };
  const merged = c.mergeWorkOrderSnapshot(fullRest, newerCompact);
  assert.equal(merged.status, 'completed');
  assert.equal(merged.verificationStatus, 'verified');
  assert.equal(merged.prompt, fullRest.prompt);
  assert.deepEqual(merged.configSnapshot.nodes, fullRest.configSnapshot.nodes);
  assert.equal(merged.nodes.worker.resultPreview.length, 600);
  assert.equal(merged.appends[0].content.length, 400);
  assert.equal(merged.appends[0].resultPreview, 'Full append result preview');
  assert.equal(merged.broadcastCompact, undefined);

  // 2. Opening detail when only compacted broadcast is cached triggers REST hydration via loadRoomWorkOrders
  c.state.roomWorkOrders.set('room1', [newerCompact]);
  c.openWorkOrderDetail('wo_detail');
  assert.deepEqual(loadedRooms, ['room1']);

  // 3. Opening detail when full REST order is already cached does NOT refetch needlessly
  c.state.roomWorkOrders.set('room1', [fullRest]);
  c.openWorkOrderDetail('wo_detail');
  assert.deepEqual(loadedRooms, ['room1']);

  // 4. scheduleRoomWorkOrdersRefresh debounces active detail refreshes
  c.state.activeSessionId = 'room1';
  c.state.roomActiveTab = 'workorders';
  c.scheduleRoomWorkOrdersRefresh('room1');
  c.scheduleRoomWorkOrdersRefresh('room1');
  assert.equal(scheduled.length, 1);
  scheduled[0].fn();
  assert.deepEqual(loadedRooms, ['room1', 'room1']);
});

