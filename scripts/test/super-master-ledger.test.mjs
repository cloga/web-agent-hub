import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');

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
  const row = { dataset: { messageId: 'notice' }, offsetWidth: 10,
    scrollIntoView: (v) => calls.push(v.block, v.behavior),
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
    state: {
      member: {}, activeSessionId: 'other', roomWorkOrders: new Map(), expandedMessageDetails: new Map(),
      sessions: [{ sessionId: 'sm', isSuperMaster: true }],
    },
    smPanelState: {
      loading: false, error: '', lastSyncAt: 0, syncing: false,
      activeWorkOrders: [], delegatedWorkOrders: [], pendingVerifications: [],
    },
    els: { smLedgerError: error, smLedgerModal: { classList: { contains: () => false } } },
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
  workOrders, offset: 0, limit: 50, total: workOrders.length, hasMore: false, snapshotKey: 'a'.repeat(64),
  bucket: 'needs_decision', counts: { needsDecision: extra.total ?? workOrders.length, inFlight: 0,
    completedDigest: 0, total: extra.total ?? workOrders.length },
  ...extra,
});

test('decision retry opens its Super Master, preserves existing drafts and never auto-sends', async () => {
  const calls = [];
  const c = vm.createContext({
    state: { activeSessionId: 'other', sessions: [
      { sessionId: 'sm', isSuperMaster: true }, { sessionId: 'other' },
    ] },
    els: { promptInput: { value: 'Unsent human draft', focus() { calls.push('focus'); } } },
    selectSession: async (id) => { calls.push(id); c.state.activeSessionId = id; c.els.promptInput.value = 'Existing SM draft'; },
    saveDraft: (id, value) => calls.push([id, value]),
    autoResizePrompt: () => calls.push('resize'),
    syncComposerActionButtons: () => calls.push('buttons'),
    closeSuperMasterLedgerModal: () => calls.push('close'),
  });
  load(c, 'prepareSuperMasterDecisionRetry');
  await c.prepareSuperMasterDecisionRetry({ dispatchedBySuperMasterSessionId: 'sm' }, 'Safe continuation instruction');
  assert.equal(c.state.activeSessionId, 'sm');
  assert.equal(c.els.promptInput.value, 'Existing SM draft\n\nSafe continuation instruction');
  assert.ok(calls.includes('close') && calls.includes('focus'));
  c.state.sessions = [];
  await assert.rejects(() => c.prepareSuperMasterDecisionRetry({}, 'retry'), /Super Master/);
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
  const modal = { classList: { remove: (name) => calls.push(['modal', name]) } };
  let items = [];
  const card = {
    dataset: { ledgerWoId: 'target' }, offsetWidth: 100,
    scrollIntoView: () => calls.push(['scroll']),
    classList: { remove() {}, add: (name) => calls.push(['highlight', name]) },
    querySelectorAll: () => [],
  };
  const c = vm.createContext({
    els: { smLedgerModal: modal, smLedgerList: { querySelectorAll: () => items } },
    smPanelState: { ledgerFilter: 'in_progress' },
    renderSuperMasterLedgerList: () => assert.equal(c.smPanelState.ledgerFilter, 'all'),
    loadSuperMasterPanelState: async () => { items = [card]; },
  });
  load(c, 'openSuperMasterLedgerModal');
  await c.openSuperMasterLedgerModal('target');
  assert.deepEqual(calls, [['modal', 'hidden'], ['scroll'], ['highlight', 'is-focus-highlight']]);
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

test('late collaboration events update the existing card in place and preserve its expanded state', () => {
  const { context: c, calls } = fixture();
  c.state.activeSessionId = 'sm';
  c.state.messages = [{
    messageId: 'stored-card', superMasterRun: { runId: 'run', status: 'partial' },
  }];
  const details = { open: true, dataset: { collapseKey: 'sm:message:stored-card:sm-collab-card:0' } };
  const row = {
    dataset: { runId: 'run', renderKey: 'sm:message:stored-card' },
    querySelector: () => details,
    querySelectorAll: () => [details],
    replaceWith(replacement) { this.replacement = replacement; },
  };
  c.els.messages = { querySelectorAll: () => [row] };
  c.buildSuperMasterRunCard = (run) => {
    const nextDetails = {
      open: false, dataset: {}, className: 'sm-collab-card',
      classList: { contains: () => false }, addEventListener() {},
    };
    return { run, dataset: {}, querySelector: () => nextDetails, querySelectorAll: () => [nextDetails] };
  };
  const run = { runId: 'run', status: 'completed', okCount: 1 };
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', payload: { run } });
  assert.equal(c.state.messages.length, 1);
  assert.equal(c.state.messages[0].messageId, 'stored-card');
  assert.equal(c.state.messages[0].superMasterRun.status, 'completed');
  assert.equal(row.replacement.run.status, 'completed');
  assert.equal(row.replacement.querySelector().open, true);
  assert.equal(row.replacement.dataset.renderKey, row.dataset.renderKey);
  assert.equal(row.replacement.querySelector().dataset.collapseKey, details.dataset.collapseKey);
  const replacement = row.replacement;
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', payload: { run: { ...run } } });
  assert.equal(row.replacement, replacement, 'Duplicate receipts must not replace the card');
  assert.equal(calls.messages, 0, 'Other messages must not rerender or flicker');
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'other', payload: { run: { runId: 'ignored' } } });
  assert.equal(c.state.messages.length, 1);
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', payload: { run: { runId: 'new' } } });
  assert.equal(c.state.messages.length, 2);
  assert.equal(calls.messages, 1);
  c.els.messages.querySelectorAll = () => [];
  c.handleHubEvent({ type: 'super_master.run', sessionId: 'sm', payload: { run } });
  assert.equal(c.state.messages.length, 2);
  assert.equal(calls.messages, 2, 'Deferred or unmounted cards must be rendered from updated state');
});

test('ledger paints its first bucket page without requesting over 100 history pages', async () => {
  const { context: c } = fixture();
  let requests = 0;
  c.api = async () => {
    assert.equal(++requests, 1, 'history must be requested only by the user');
    return page([{ ...old, bucket: 'needs_decision' }], {
      total: 2, hasMore: true, bucket: 'needs_decision', snapshotKey: 'a'.repeat(64),
      counts: { needsDecision: 2, inFlight: 0, completedDigest: 10000, total: 10002 },
    });
  };
  await c.loadSuperMasterPanelState();
  assert.equal(requests, 1);
  assert.equal(c.smPanelState.activeWorkOrders[0]?.workOrderId, 'wo');
  assert.equal(c.smPanelState.ledgerCounts?.completedDigest, 10000);
});

test('ledger failures remain visible until retry succeeds, with one request shared by concurrent refreshes', async () => {
  const { context: c, error } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  let release;
  let requests = 0;
  c.api = async (route) => {
    assert.equal(route, '/api/super-master/work-orders?view=panel&limit=50&offset=0&bucket=all');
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

test('post-cleanup refresh waits for a pre-POST load and then requests a fresh ledger', async () => {
  const { context: c } = fixture();
  let refresh, release;
  c.els.smLedgerList = {};
  c.prepareSuperMasterDecisionRetry = () => {};
  c.window = { DecisionInbox: class {
    constructor(options) { refresh = options.refresh; }
    render() {}
  } };
  load(c, 'getGlobalLedgerWorkOrders', 'renderSuperMasterLedgerList');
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
  c.prepareSuperMasterDecisionRetry = () => {};
  c.window = { DecisionInbox: class {
    constructor(options) { refresh = options.refresh; settle = options.onBulkSettled; this.bulkPending = true; }
    render() {}
  } };
  load(c, 'getGlobalLedgerWorkOrders', 'renderSuperMasterLedgerList', 'scheduleSuperMasterLedgerRefresh');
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

test('ledger appends pages only on request without fetching directory or policy', async () => {
  const { context: c, calls } = fixture();
  c.smPanelState.activeWorkOrders = [old];
  c.smPanelState.policy = { marker: 'retained' };
  c.smPanelState.activeGuardCount = 3;
  const orders = Array.from({ length: 51 }, (_, i) => ({ ...latest, workOrderId: `page-${i}` }));
  const requests = [];
  let release;
  c.api = async (route) => {
    requests.push(route);
    if (requests.length === 1) return page(orders.slice(0, 50), { total: 51, hasMore: true });
    assert.equal(c.smPanelState.activeWorkOrders[0].workOrderId, 'page-0');
    return new Promise((resolve) => { release = resolve; });
  };
  await c.loadSuperMasterPanelState();
  assert.equal(requests.length, 1);
  const loading = c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
  await new Promise(setImmediate);
  release(page(orders.slice(50), { total: 51, offset: 50 }));
  await loading;
  assert.equal(c.smPanelState.activeWorkOrders.length, 51);
  assert.equal(c.smPanelState.delegatedWorkOrders.length, 51);
  assert.equal(c.smPanelState.policy.marker, 'retained');
  assert.equal(c.smPanelState.activeGuardCount, 3);
  assert.equal(calls.badges, 2);
  assert.deepEqual(requests, [
    '/api/super-master/work-orders?view=panel&limit=50&offset=0&bucket=all',
    '/api/super-master/work-orders?view=panel&limit=50&offset=50&bucket=needs_decision',
  ]);
});

test('a refresh with the same snapshot preserves loaded history and reconciles counts', async () => {
  const { context: c } = fixture();
  const last = { ...latest, workOrderId: 'last' };
  const pages = [
    page([old], { total: 3, hasMore: true }),
    page([last], { offset: 1, total: 3, hasMore: true }),
    page([old], { total: 3, hasMore: true, counts: {
      needsDecision: 3, inFlight: 2, completedDigest: 0, total: 5,
    } }),
  ];
  c.api = async () => pages.shift();
  await c.loadSuperMasterPanelState();
  await c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
  await c.reloadSuperMasterPanelState();
  assert.deepEqual(Array.from(c.smPanelState.activeWorkOrders, (order) => order.workOrderId), ['wo', 'last']);
  assert.equal(c.smPanelState.ledgerPage.nextOffset, 2);
  assert.equal(c.smPanelState.ledgerCounts.inFlight, 2);
});

test('ledger detects a same-total replacement and restarts at the first page', async () => {
  const { context: c, error } = fixture();
  const offsets = [];
  const revised = { ...latest, workOrderId: 'revised' };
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
  await c.loadSuperMasterPanelState();
  await c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
  assert.deepEqual(Array.from(c.smPanelState.activeWorkOrders, (order) => order.workOrderId), ['revised']);
  await c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
  assert.deepEqual(offsets, [0, 1, 0, 1]);
  assert.equal(error.hidden, true);
  assert.deepEqual(Array.from(c.smPanelState.activeWorkOrders, (order) => order.workOrderId), ['revised', 'last']);
});

test('an empty page beyond a shrunken snapshot resets the ledger without duplicating rows', async () => {
  const { context: c } = fixture();
  const offsets = [];
  const pages = [
    page([old], { total: 2, hasMore: true }),
    page([], { offset: 1, snapshotKey: 'b'.repeat(64) }),
    page([], { snapshotKey: 'b'.repeat(64) }),
  ];
  c.api = async (route) => {
    offsets.push(Number(new URL(route, 'http://localhost').searchParams.get('offset')));
    return pages.shift();
  };
  await c.loadSuperMasterPanelState();
  await c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
  assert.deepEqual(offsets, [0, 1, 0]);
  assert.equal(c.smPanelState.activeWorkOrders.length, 0);
  assert.equal(c.smPanelState.ledgerCounts.total, 0);
});

test('second-page failures and malformed pagination leave the previous page visible with an error', async () => {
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
    let count = 0;
    c.api = async () => {
      if (count++ === 0) return page([old], { total: 2, hasMore: true });
      if (invalid instanceof Error) throw invalid;
      return invalid;
    };
    await c.loadSuperMasterPanelState();
    await c.loadSuperMasterPanelState({ bucket: 'needs_decision', more: true });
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
