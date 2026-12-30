'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const QueueManager = require('../../web/queue-manager');
const HubQueueCollapse = require('../../web/queue-collapse');
const source = fs.readFileSync(path.join(__dirname, '../../web/app.js'), 'utf8');
const turn = (id, sessionId = 'a', extra = {}) => ({ id, sessionId, prompt: id, attachments: [], ...extra });
const snapshot = (sessionId, queueVersion, queuedTurns = [], extra = {}) =>
  ({ sessionId, queueVersion, queuedTurns, editLock: null, queueCollapsed: false, ...extra });

function controller(api, onSnapshot = () => {}) {
  let id = 0;
  return QueueManager.createServerQueue({ api, onSnapshot, uuid: () => `window-${++id}` });
}

function actualFunctions(names, context) {
  vm.createContext(context);
  for (const name of names) {
    const start = source.search(new RegExp(`  (?:async )?function ${name}\\(`));
    const rest = source.slice(start + 1);
    const end = rest.search(/\n  }\r?\n/) + 4;
    assert.ok(start >= 0 && end > 0, `real helper ${name}`);
    vm.runInContext(source.slice(start, start + 1 + end), context);
  }
  return context;
}

test('server snapshots reject stale, duplicate, malformed and cross-session responses', () => {
  const seen = [];
  const queue = controller(async () => {}, (value) => seen.push(value));
  assert.equal(queue.accept(snapshot('a', 3)), true);
  for (const value of [snapshot('a', 2), snapshot('a', 3), snapshot('a', NaN),
    { ...snapshot('a', 5), queuedTurns: null }]) assert.equal(queue.accept(value), false);
  assert.equal(queue.accept(snapshot('b', 1), 'a'), false);
  assert.equal(queue.accept(snapshot('b', 1)), true);
  assert.deepEqual(seen.map((value) => [value.sessionId, value.queueVersion]), [['a', 3], ['b', 1]]);
});

test('late REST response cannot roll back a newer realtime event', async () => {
  let resolve;
  const seen = [];
  const queue = controller(() => new Promise((done) => { resolve = done; }), (value) => seen.push(value));
  const request = queue.request('a');
  queue.accept(snapshot('a', 9, [turn('new')]));
  resolve(snapshot('a', 8, [turn('old')]));
  await request;
  assert.deepEqual(seen.map((value) => value.queuedTurns[0].id), ['new']);
});

test('append retains idempotency key after unknown failure, then rotates after success', async () => {
  const requests = [];
  let fail = true;
  const queue = controller(async (url, options) => {
    requests.push({ url, ...options, body: JSON.parse(options.body) });
    if (fail) { fail = false; throw new Error('connection lost after server committed'); }
    return snapshot('a', requests.length);
  });
  const body = { prompt: 'hello', attachments: [{ attachmentId: 'image' }],
    replyTo: { messageId: 'quote' }, model: 'model', executionMode: 'readonly' };
  await assert.rejects(queue.append('a', body), /connection lost/);
  await queue.append('a', body);
  await queue.append('a', body);
  assert.equal(requests[0].body.clientItemId, requests[1].body.clientItemId);
  assert.notEqual(requests[1].body.clientItemId, requests[2].body.clientItemId);
  assert.deepEqual(requests[1].body, { ...body, clientItemId: requests[0].body.clientItemId });
  assert.equal(requests[0].url, '/api/sessions/a/queue');
});

test('all queue writes use server contracts with captured session and per-window lock token', async () => {
  const calls = [];
  const queue = controller(async (url, options) => {
    calls.push([url, options.method, options.body && JSON.parse(options.body)]);
    return snapshot('a /', calls.length);
  });
  await queue.request('a /', 'PATCH', 'item /', { editLock: 'acquire', lockToken: queue.lockToken });
  await queue.request('a /', 'PATCH', 'item /', { editLock: 'refresh', lockToken: queue.lockToken });
  await queue.request('a /', 'PATCH', 'item /', { prompt: 'saved', editLock: 'release', lockToken: queue.lockToken });
  await queue.request('a /', 'PATCH', '', { queueCollapsed: true });
  await queue.request('a /', 'DELETE');
  await queue.request('a /', 'POST', 'item /', {}, 'steer');
  assert.equal(calls[0][0], '/api/sessions/a%20%2F/queue/item%20%2F');
  assert.deepEqual(calls.map((call) => call[1]), ['PATCH', 'PATCH', 'PATCH', 'PATCH', 'DELETE', 'POST']);
  assert.equal(calls[4][0], '/api/sessions/a%20%2F/queue');
  assert.equal(calls[5][0], '/api/sessions/a%20%2F/queue/item%20%2F/steer');
  assert.equal(new Set(calls.slice(0, 3).map((call) => call[2].lockToken)).size, 1);
});

test('real snapshot helper preserves active draft and background-session collapse state', () => {
  const state = {
    activeSessionId: 'a', queuedTurns: [turn('one'), turn('other', 'b')],
    editingQueueItemId: 'one', queueEditDraft: '未提交的输入', queueCollapsed: false,
  };
  const errors = [];
  const context = actualFunctions(['applyQueueSnapshot'], {
    state, queueEdit: { sessionId: 'a', itemId: 'one', lost: false },
    serverQueue: { lockToken: 'this-window' },
    renderQueueBanner() {}, queueEditError: (message) => errors.push(message),
  });
  context.applyQueueSnapshot(snapshot('b', 1, [turn('new-other', 'b')], { queueCollapsed: true }));
  assert.equal(state.queueCollapsed, false);
  context.applyQueueSnapshot(snapshot('a', 2, [turn('one', 'a', { prompt: 'remote' })], {
    editLock: { itemId: 'one', memberId: 'same-member', lockToken: 'other-window', expiresAt: new Date(Date.now() + 45000).toISOString() },
  }));
  assert.equal(state.queueEditDraft, '未提交的输入');
  assert.equal(state.editingQueueItemId, 'one');
  assert.equal(context.queueEdit.lost, true);
  assert.match(errors[0], /锁已失效/);
  assert.deepEqual(state.queuedTurns.map((item) => item.id), ['new-other', 'one']);
});

test('real queue snapshots can only advance the matching Super Master runner', () => {
  const state = { activeSessionId: 'other', queuedTurns: [],
    sessions: [{ sessionId: 'sm', hostId: 'a', isSuperMaster: true, runnerEpoch: 2 },
      { sessionId: 'single', hostId: 'a' }] };
  const { applyQueueSnapshot } = actualFunctions(['applyQueueSnapshot'], { state });
  const apply = (sessionId, hostId, runnerEpoch) => applyQueueSnapshot(
    snapshot(sessionId, 1, [], { activeRunner: { hostId, runnerEpoch } }),
  );
  apply('sm', 'a', 3);
  apply('sm', 'a', 2);
  apply('sm', 'foreign', 4);
  apply('single', 'a', 4);
  assert.deepEqual(state.sessions.map((session) => session.runnerEpoch), [3, undefined]);
});

test('real enqueue helper retains composer on failure and never clears another session draft', async () => {
  let fail = true;
  let consume = 0;
  let localEditOnce = true;
  const state = {
    activeSessionId: 'a', pendingAttachments: [{ attachmentId: 'image' }],
    pendingReplyTo: { messageId: 'quote', role: 'assistant', senderName: 'Alex', snippet: 'The conclusion' },
    selectedModel: 'm', executionMode: 'hitl',
  };
  const els = { promptInput: { value: 'draft' } };
  const sent = [];
  const alerts = [];
  const session = { sessionId: 'a', hostId: 'host-a', workspaceId: 'repo-a' };
  const once = { hostId: session.hostId, workspaceId: session.workspaceId, effort: 'auto' };
  const composerReasoningOverrides = new Map([[session.sessionId, once]]);
  const context = actualFunctions(['composerModelOverride', 'getComposerReasoningOverride', 'clearComposerReasoningOverride', 'enqueueComposerDraft'], {
    state, els, queueingComposerDraft: false, getActiveSession: () => session, isReadonlyWatchSession: () => false,
    canEditComposerReasoning: () => true, composerReasoningOverrides, renderSuperMasterReasoningPicker() {},
    window: { HubProjects: { takeLocalEditOverride(sessionId) {
      assert.equal(sessionId, 'a');
      const selected = localEditOnce;
      localEditOnce = false;
      return selected;
    } } },
    snapshotPageContext: () => ({ path: '/at-enqueue' }),
    alert(message) { alerts.push(message); }, consumeComposerDraft() { consume++; },
    serverQueue: { async append(sessionId, body) {
      sent.push({ sessionId, body });
      if (fail) throw new Error('offline');
      state.activeSessionId = 'b';
      els.promptInput.value = 'other session draft';
      return snapshot(sessionId, 1);
    } },
  });
  await context.enqueueComposerDraft();
  assert.equal(sent[0].body.allowLocalEditOnce, true);
  assert.equal(localEditOnce, false);
  assert.equal(els.promptInput.value, 'draft');
  assert.equal(state.pendingAttachments.length, 1);
  assert.equal(composerReasoningOverrides.get('a'), once);
  assert.equal(consume, 0);
  fail = false;
  await context.enqueueComposerDraft();
  assert.equal(sent[1].sessionId, 'a');
  assert.equal(Object.hasOwn(sent[1].body, 'allowLocalEditOnce'), false);
  assert.deepEqual({ ...sent[1].body.replyTo }, {
    messageId: 'quote', role: 'assistant', senderName: 'Alex', excerpt: 'The conclusion',
  });
  assert.equal(sent[1].body.model, 'm');
  assert.equal(sent[1].body.pageContext.path, '/at-enqueue');
  assert.equal(sent[1].body.reasoningEffort, 'auto');
  assert.equal(composerReasoningOverrides.has('a'), false);
  assert.equal(els.promptInput.value, 'other session draft');
  assert.equal(consume, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /offline/);
});

test('real cancel releases captured lock and retains draft even when release fails', async () => {
  const calls = [];
  const errors = [];
  const state = { editingQueueItemId: 'one', queueEditDraft: 'keep me' };
  const context = actualFunctions(['finishQueueEdit'], {
    state, queueEdit: { sessionId: 'a', itemId: 'one', timer: 1 }, queueDrafts: new Map(),
    clearInterval() {}, renderQueueBanner() {}, serverQueue: { lockToken: 'window' },
    async queueRequest(...args) { calls.push(args); throw new Error('offline'); },
    alert: (message) => errors.push(message),
  });
  await context.finishQueueEdit();
  assert.equal(context.queueDrafts.get('a:one'), 'keep me');
  assert.deepEqual(Array.from(calls[0].slice(0, 3)), ['a', 'PATCH', 'one']);
  assert.equal(calls[0][3].lockToken, 'window');
  assert.equal(calls[0][3].editLock, 'release');
  assert.match(errors[0], /释放编辑锁失败/);
});

test('real editor acquires and renews every 15 seconds, retaining draft on renewal failure', async () => {
  const calls = [];
  const errors = [];
  let renew;
  let delay;
  let fail = false;
  const context = actualFunctions(['beginQueueEdit'], {
    state: { activeSessionId: 'a', queueEditDraft: '' }, queueEdit: null, queueEditAcquiring: false, queueDrafts: new Map(),
    serverQueue: { lockToken: 'window-token' },
    renderQueueBanner() {}, queueEditError: (message) => errors.push(message),
    setInterval(callback, ms) { renew = callback; delay = ms; return 1; },
    async queueRequest(...args) {
      calls.push(args);
      if (fail) throw new Error('offline renewal');
    },
  });
  await context.beginQueueEdit(turn('one'));
  assert.equal(delay, 15000);
  assert.equal(calls[0][3].editLock, 'acquire');
  context.state.queueEditDraft = 'active IME draft';
  fail = true;
  await renew();
  assert.equal(calls[1][0], 'a');
  assert.equal(calls[1][3].editLock, 'refresh');
  assert.equal(calls[1][3].lockToken, 'window-token');
  assert.equal(context.queueEdit.lost, true);
  assert.equal(context.state.queueEditDraft, 'active IME draft');
  assert.match(errors[0], /续期编辑锁失败/);
});

test('real lock reacquisition preserves draft and releases a late lock after session switch', async () => {
  const calls = [];
  const edit = { sessionId: 'a', itemId: 'one', lost: true };
  const state = { activeSessionId: 'a', queueEditDraft: 'keep draft' };
  const context = actualFunctions(['reacquireQueueEdit'], {
    state, queueEdit: edit, serverQueue: { lockToken: 'window' },
    async queueRequest(...args) { calls.push(args); },
  });
  assert.equal(await context.reacquireQueueEdit(edit), true);
  assert.equal(edit.lost, false);
  assert.equal(state.queueEditDraft, 'keep draft');
  state.activeSessionId = 'b';
  assert.equal(await context.reacquireQueueEdit(edit), false);
  assert.equal(calls.at(-1)[0], 'a');
  assert.equal(calls.at(-1)[3].editLock, 'release');
});

test('real queue mutation guard blocks readonly watch but permits snapshot reads', async () => {
  const calls = [];
  const context = actualFunctions(['queueRequest'], {
    state: { sessions: [{ sessionId: 'a' }] }, isReadonlyWatchSession: () => true,
    serverQueue: { request(...args) { calls.push(args); } },
  });
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    await assert.rejects(context.queueRequest('a', method), /只读观战/);
  }
  await context.queueRequest('a');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'GET');
});

test('unified main and Side Chat engine has no client queue dispatcher or optimistic queue writes', () => {
  const text = fs.readFileSync(path.join(__dirname, '../../web/app.js'), 'utf8');
  assert.doesNotMatch(text, /drainNextQueuedTurn|takeNextQueuedTurn|queuedTurns\.(?:push|shift|splice)\(/);
  assert.match(text, /session\.queue\.updated/);
  assert.match(text, /serverQueue\.append\(/);
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../../web/staticwebapp.config.json'), 'utf8'));
  for (const route of ['/embed', '/embed.html']) {
    assert.equal(config.routes.find((entry) => entry.route === route).rewrite, '/index.html');
  }
  for (const removed of ['embed-app.js', 'embed.html']) {
    assert.equal(fs.existsSync(path.join(__dirname, '../../web', removed)), false);
  }
});

test('reorder, edit and collapsed summaries preserve attachment and quote metadata', () => {
  const attachments = [{ attachmentId: 'image' }];
  const replyTo = { senderName: 'Alex' };
  const list = [turn('one', 'a', { attachments, replyTo }), turn('other', 'b'), turn('two')];
  assert.deepEqual(QueueManager.moveQueuedTurn(list, 'a', 'two', 0).map((item) => item.id), ['two', 'other', 'one']);
  const edited = QueueManager.editQueuedTurn(list, 'a', 'one', '');
  assert.equal(edited[0].attachments, attachments);
  assert.equal(edited[0].replyTo, replyTo);
  assert.throws(() => QueueManager.editQueuedTurn(list, 'a', 'two', '  '), /Enter a message/);
  assert.deepEqual(QueueManager.summarizeQueuedTurn(edited[0]), {
    text: '（1 个附件）', quote: { messageId: '', text: '↩ Alex' }, editAttachments: '1 个附件（保持不变）',
  });
});

test('queue summarizes the reply separately and resolves missing excerpts from a loaded message', () => {
  const replyTo = { messageId: 'm1' };
  const item = turn('short', 'a', { prompt: '嗯  都改一下', replyTo });
  const resolveMessage = (id) => id === 'm1'
    ? { senderName: '助手', snippet: '## **结论：**\n> [说明](https://example.com) <b>如下</b>' } : null;
  assert.deepEqual(QueueManager.summarizeQueuedTurn(item, resolveMessage), {
    text: '嗯 都改一下', quote: { messageId: 'm1', text: '↩ 助手：结论： 说明 如下' }, editAttachments: '',
  });
  assert.deepEqual(QueueManager.summarizeQueuedTurn(item).quote, { messageId: 'm1', text: '↩ 引用消息' });
  assert.equal(QueueManager.summarizeQueuedTurn({
    ...item, replyTo: { ...replyTo, senderName: 'Alex', excerpt: 'Stored', snippet: 'Older' },
  }, resolveMessage).quote.text, '↩ Alex：Stored');
});

test('browser global exposes server queue helpers without CommonJS', () => {
  const context = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../web/queue-manager.js'), 'utf8'), context);
  assert.equal(typeof context.QueueManager.createServerQueue, 'function');
  assert.equal(context.QueueManager.summarizeQueuedTurn(turn('Browser')).text, 'Browser');
});

test('append clears pending key on deterministic 4xx client errors and bounds map growth via LRU', async () => {
  const requests = [];
  let nextErr = Object.assign(new Error('invalid payload'), { status: 400 });
  const queue = controller(async (url, options) => {
    requests.push(JSON.parse(options.body));
    if (nextErr) throw nextErr;
    return snapshot('a', requests.length);
  });

  // Deterministic 400 clears signature so next attempt gets a fresh clientItemId
  await assert.rejects(queue.append('a', { prompt: 'bad' }), /invalid payload/);
  nextErr = null;
  await queue.append('a', { prompt: 'bad' });
  assert.notEqual(requests[0].clientItemId, requests[1].clientItemId);

  // 429 / 5xx still retain idempotency key for safe retries
  nextErr = Object.assign(new Error('rate limited'), { status: 429 });
  await assert.rejects(queue.append('a', { prompt: 'retry-429' }), /rate limited/);
  nextErr = null;
  await queue.append('a', { prompt: 'retry-429' });
  assert.equal(requests[2].clientItemId, requests[3].clientItemId);

  // Exceeding 64 distinct failed signatures evicts the oldest entry (LRU bound)
  nextErr = new Error('network down');
  await assert.rejects(queue.append('a', { prompt: 'oldest-sig' }), /network down/);
  const oldestClientItemId = requests.at(-1).clientItemId;
  for (let i = 0; i < 65; i += 1) {
    await assert.rejects(queue.append('a', { prompt: `filler-${i}` }), /network down/);
  }
  nextErr = null;
  await queue.append('a', { prompt: 'oldest-sig' });
  assert.notEqual(requests.at(-1).clientItemId, oldestClientItemId);
});

test('real upsertSessionStream caps oversized stream text and evicts excess background streams', () => {
  const state = {
    activeSessionId: 'active-s',
    sessionStreams: new Map(),
  };
  const context = actualFunctions(['upsertSessionStream'], {
    state,
    restoreExecutionTraceSnapshot: () => null,
    normalizeExecutionStep: (x) => x,
    traceCount: () => 0,
    computeMessagesRenderSignature: (arr) => JSON.stringify(arr),
    persistExecutionTraceSnapshot() {},
    applyActiveStreamSnapshot() {},
  });

  const huge = 'A'.repeat(300 * 1024) + 'TAIL_MARKER';
  const entry = context.upsertSessionStream('active-s', () => ({ turnId: 't1', text: huge, tool: '', tools: [] }));
  assert.ok(entry.text.length <= 256 * 1024);
  assert.ok(entry.text.endsWith('TAIL_MARKER'));
  assert.ok(entry.text.startsWith('…[早期流式输出已折叠'));

  for (let i = 0; i < 35; i += 1) {
    context.upsertSessionStream(`bg-${i}`, () => ({ turnId: `t-${i}`, text: 'x', tool: '', tools: [] }));
  }
  assert.ok(state.sessionStreams.size <= 30);
  assert.equal(state.sessionStreams.has('active-s'), true, 'active session stream must never be evicted');
});

test('real loadMessages reconciles a Project Lead transition and ignores an older response', async () => {
  const resolvers = [];
  const state = {
    activeSessionId: 's1',
    loadMessagesSeq: 0,
    messages: [],
    messagePaging: { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false },
    sessions: [{ sessionId: 's1', title: 'Initial', updatedAt: '2026-01-01T00:00:00Z', sessionRole: 'project_coordinator' }],
    syncingSessionState: false,
    loadingSession: false,
    streamingTurnId: null,
    pendingReplyPollUntil: 0,
    wsConnected: true,
    wsReconnectTimer: null,
    wsQuotaDegraded: false,
    member: { role: 'member' },
    selectedHostId: 'h1',
    selectedModel: '',
  };
  const els = { chatTitle: { textContent: '' } };
  let renderCount = 0;
  const renderedHosts = [];
  const transitions = [];
  const context = actualFunctions(['loadMessages', 'isProjectLead'], {
    state,
    els,
    branding: { renderActiveRole() {} },
    async refreshQueue() {},
    computeMessagesRenderSignature: (msgs) => JSON.stringify(msgs.map((m) => m.messageId)),
    api: () => new Promise((resolve) => { resolvers.push(resolve); }),
    serverQueue: { accept() {} },
    mergeMessages: (_prev, incoming) => incoming,
    mergeVisibleMessages: (incoming) => incoming,
    mergePagedMessages: (_existing, incoming) => incoming,
    forgetProvisionalFinals() {},
    boundMessageWindow() {},
    isRoomSession: () => false,
    rememberSuperMasterTransition: (session) => transitions.push(session.hostId),
    getGithubAuth: () => ({ restoreSession() {} }),
    markSessionRead() {},
    renderBackToSourceButton() {},
    syncPeerControls() {},
    renderSessions() {},
    renderRoomBatchBanner() {},
    renderHosts() { renderedHosts.push(state.selectedHostId); },
    renderCopilotQuota() {},
    setSessionLoading() {},
    startFallbackPolling() {},
    pruneCompletedRoomStreams: () => false,
    refreshLegacyQueueQuotes() {},
    renderStreamingControls() {},
    clearSessionStream() {},
    isRoomSessionBusyOnServer: () => false,
    isTurnTerminalMessage: (m) => Boolean(m && (m.role === 'assistant' || m.role === 'system')),
    setSessionSyncing() {},
    renderMessages() { renderCount += 1; },
  });

  const p1 = context.loadMessages('s1');
  await new Promise((r) => setImmediate(r));
  assert.equal(resolvers.length, 1, 'first request reaches /messages API');

  const p2 = context.loadMessages('s1');
  await new Promise((r) => setImmediate(r));
  assert.equal(resolvers.length, 2, 'second request reaches /messages API while first is in flight');

  // Newer request resolves first
  resolvers[1]({
    messages: [{ messageId: 'm-new', role: 'assistant', content: 'newer' }],
    session: { sessionId: 's1', title: 'Newer Title', hostId: 'h2', updatedAt: '2026-01-02T00:00:00Z' },
  });
  await p2;
  assert.deepEqual(state.messages.map((m) => m.messageId), ['m-new']);
  assert.equal(els.chatTitle.textContent, 'Newer Title');
  assert.deepEqual(transitions, ['h2']);

  // Stale request resolves later and MUST be ignored
  const rendersAfterNew = renderCount;
  resolvers[0]({
    messages: [{ messageId: 'm-old', role: 'assistant', content: 'stale' }],
    session: { sessionId: 's1', title: 'Stale Title' },
  });
  await p1;
  assert.deepEqual(state.messages.map((m) => m.messageId), ['m-new']);
  assert.equal(els.chatTitle.textContent, 'Newer Title');
  assert.equal(renderCount, rendersAfterNew);
  assert.deepEqual(renderedHosts, ['h2']);
  assert.deepEqual(transitions, ['h2']);
});

test('real dispatchTurn protects destination session on success and rollback after mid-flight session switch', async () => {
  let resolveTurn;
  let rejectTurn;
  const drafts = new Map();
  const alerts = [];
  const state = {
    activeSessionId: 'sess-a',
    sendingTurn: false,
    messages: [],
    sessions: [
      { sessionId: 'sess-a', title: '新对话', updatedAt: '' },
      { sessionId: 'sess-b', title: 'Session B', updatedAt: '' },
    ],
    sessionStreams: new Map(),
    roomStreams: new Map(),
    streamingTurnId: null,
    retiredTraceTurns: new Set(),
    pendingAttachments: [],
    pendingReplyTo: null,
    selectedModel: '',
    executionMode: 'autopilot',
    defaultExecutionMode: 'autopilot',
    autoScrollPinned: false,
  };
  const els = {
    sendBtn: { disabled: false },
    steerBtn: { disabled: false },
    promptInput: { value: '' },
    chatTitle: { textContent: '新对话' },
  };
  const context = actualFunctions(['composerModelOverride', 'getComposerReasoningOverride', 'dispatchTurn'], {
    state,
    els,
    canEditComposerReasoning: () => false,
    getActiveSession: () => state.sessions.find((session) => session.sessionId === state.activeSessionId),
    api: () => new Promise((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; }),
    mergeAttachmentFields: (a) => a,
    isSameMessage: (a, b) => a.messageId === b.messageId,
    readDraft: (sid) => drafts.get(sid) || '',
    saveDraft: (sid, text) => { if (text) drafts.set(sid, text); else drafts.delete(sid); },
    renderSessions() {},
    renderMessages() {},
    renderStreamingControls() {},
    upsertSessionStream: (sid, updater) => {
      const next = updater({ turnId: null, text: '', tool: '', tools: [] });
      state.sessionStreams.set(sid, next);
      return next;
    },
    autoResizePrompt() {},
    renderPendingAttachments() {},
    renderReplyQuoteBanner() {},
    refreshQueue() {},
    alert: (msg) => alerts.push(msg),
  });

  // Case 1: Success after switching from sess-a to sess-b must not pollute sess-b
  const pSuccess = context.dispatchTurn({ prompt: 'Hello from A' });
  state.activeSessionId = 'sess-b';
  state.messages = [{ messageId: 'b-msg-1', role: 'assistant', content: 'from B' }];
  els.promptInput.value = 'typing in B';
  els.chatTitle.textContent = 'Session B';
  resolveTurn({
    turnId: 'turn-a-1',
    message: { messageId: 'a-msg-1', role: 'user', content: 'Hello from A' },
  });
  await pSuccess;
  assert.deepEqual(state.messages.map((m) => m.messageId), ['b-msg-1']);
  assert.equal(els.chatTitle.textContent, 'Session B');
  assert.equal(drafts.get('sess-a') || '', '');
  assert.equal(state.sessionStreams.get('sess-a')?.turnId, 'turn-a-1');

  // Case 2: Failure after switching from sess-a to sess-b must not overwrite B's composer or messages
  state.activeSessionId = 'sess-a';
  state.messages = [];
  els.promptInput.value = '';
  const pFail = context.dispatchTurn({
    prompt: 'Retry me in A',
    attachments: [{ attachmentId: 'att-a' }],
    replyTo: { messageId: 'rep-a' },
  });
  state.activeSessionId = 'sess-b';
  state.messages = [{ messageId: 'b-msg-1', role: 'assistant', content: 'from B' }];
  els.promptInput.value = '';
  state.pendingAttachments = [];
  state.pendingReplyTo = null;
  rejectTurn(new Error('network timeout'));
  await pFail;
  assert.deepEqual(state.messages.map((m) => m.messageId), ['b-msg-1']);
  assert.equal(els.promptInput.value, '');
  assert.equal(state.pendingAttachments.length, 0);
  assert.equal(state.pendingReplyTo, null);
  assert.equal(drafts.get('sess-a'), 'Retry me in A');
  assert.match(alerts.at(-1), /原会话草稿/);
});

test('real connectRealtime requires joinGroup ACK, handles WS error, and closes on liveness probe timeout', async () => {
  const sockets = [];
  const timers = [];
  let now = 100000;
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      this.listeners = new Map();
      this.closed = false;
      sockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, evt = {}) {
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.emit('close');
    }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;

  let fallbackStarted = 0;
  let fallbackStopped = 0;
  let reconcileStarted = 0;
  let inboxRefreshes = 0;
  const state = {
    activeSessionId: 's1',
    ws: null,
    wsConnected: false,
    wsReconnectTimer: null,
    wsStableTimer: null,
    wsLivenessTimer: null,
    wsLastActivityAt: 0,
    wsProbeAckId: null,
    wsProbeDeadline: 0,
    wsQuotaDegraded: false,
    wsFastCloseCount: 0,
    wsBackoffStep: 0,
    fallbackPollTimer: null,
    activeTurnReconcileTimer: null,
    ackSeq: 1,
    member: { memberId: 'm1' },
  };
  const els = { transportPill: { textContent: '', title: '' } };
  const fakeDate = { now: () => now };
  let nextTimerId = 1;
  const activeTimers = new Map();
  const context = actualFunctions([
    'stopFallbackPolling', 'stopWsLivenessWatchdog', 'stopActiveTurnReconcile',
    'closeWebSocket', 'markRealtimeHealthy', 'sendWsCommand', 'connectRealtime',
  ], {
    state,
    els,
    WebSocket: FakeWebSocket,
    Date: fakeDate,
    document: { visibilityState: 'visible' },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms, interval: false });
      timers.push({ id, fn, ms, interval: false });
      return id;
    },
    clearTimeout(id) { activeTimers.delete(id); },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms, interval: true });
      timers.push({ id, fn, ms, interval: true });
      return id;
    },
    clearInterval(id) { activeTimers.delete(id); },
    api: async () => ({ mode: 'webpubsub', url: 'wss://example.test/ws', memberGroup: 'member:m1' }),
    HumanDecisionsUi: { refresh({ silent }) { assert.equal(silent, true); inboxRefreshes += 1; } },
    startFallbackPolling() { fallbackStarted += 1; },
    ensureActiveTurnReconcile() { reconcileStarted += 1; },
    refreshQueue() {},
    handleHubEvent() {},
    async syncSuperMasterAndSessionState() {},
  });
  context.stopFallbackPolling = () => { fallbackStopped += 1; };

  // 1. Connect and open -> sends memberGroup + session group joins, does NOT blindly mark healthy
  const connectPromise = context.connectRealtime();
  await new Promise((r) => setImmediate(r));
  const ws1 = sockets[0];
  ws1.emit('open');
  assert.equal(ws1.sent.length, 2);
  assert.equal(reconcileStarted, 0);
  assert.equal(inboxRefreshes, 0);

  // Fire only memberGroup ack -> still waiting on session join ACK, not healthy yet
  ws1.emit('message', { data: JSON.stringify({ type: 'ack', ackId: ws1.sent[0].ackId, success: true }) });
  assert.equal(reconcileStarted, 0);
  assert.equal(inboxRefreshes, 1, 'joining the member group catches up inbox changes missed while disconnected');

  // Fire Duplicate ACK for session join -> treated as success -> markRealtimeHealthy + reconcile started
  ws1.emit('message', {
    data: JSON.stringify({ type: 'ack', ackId: ws1.sent[1].ackId, success: false, error: { name: 'Duplicate' } }),
  });
  await connectPromise;
  assert.equal(reconcileStarted, 1);
  assert.equal(inboxRefreshes, 1, 'a session group ACK does not refresh the global inbox');

  // 2. Do not probe a hidden tab or a socket idle for less than three minutes.
  const livenessTimer = [...activeTimers.values()].find((t) => t.interval && t.ms === 30000);
  assert.ok(livenessTimer, 'liveness watchdog interval must be active');
  now += 179999;
  livenessTimer.fn();
  assert.equal(ws1.sent.length, 2);
  context.document.visibilityState = 'hidden';
  now += 1;
  livenessTimer.fn();
  assert.equal(ws1.sent.length, 2);
  context.document.visibilityState = 'visible';
  livenessTimer.fn();
  assert.equal(ws1.sent.length, 3);
  assert.equal(ws1.sent[2].type, 'joinGroup');
  assert.equal(ws1.closed, false);

  now += 11000;
  livenessTimer.fn();
  assert.equal(ws1.closed, true, 'silent half-open WS must be closed after probe timeout');
  assert.ok(fallbackStarted >= 1);

  // 3. Reconnect and simulate WS error event -> activates fallback polling and closes socket
  const fallbackBeforeErr = fallbackStarted;
  const p2 = context.connectRealtime();
  await new Promise((r) => setImmediate(r));
  const ws2 = sockets[1];
  ws2.emit('error');
  await p2;
  assert.equal(ws2.closed, true);
  assert.ok(fallbackStarted > fallbackBeforeErr);

  // 4. Reconnect with unacknowledged joinGroup -> join ACK timeout closes zombie socket without marking healthy
  const reconcileBeforeTimeout = reconcileStarted;
  const fallbackBeforeTimeout = fallbackStarted;
  const p3 = context.connectRealtime();
  await new Promise((r) => setImmediate(r));
  const ws3 = sockets[2];
  ws3.emit('open');
  const joinTimeoutTimer = [...activeTimers.values()].find((t) => !t.interval && t.ms === 5000);
  assert.ok(joinTimeoutTimer, 'join ACK timeout guard must be scheduled');
  joinTimeoutTimer.fn();
  await p3;
  assert.equal(ws3.closed, true, 'unacknowledged joinGroup must recycle zombie socket');
  assert.equal(reconcileStarted, reconcileBeforeTimeout, 'must never mark healthy without join ACK');
  assert.ok(fallbackStarted > fallbackBeforeTimeout);
});

test('upsertTurnErrorMessage deduplicates local turn.error and persisted role=system message by turnId', () => {
  const initial = [{ messageId: 'm_u1', role: 'user', turnId: 't_err_1', content: 'run job' }];
  const afterRealtime = QueueManager.upsertTurnErrorMessage(initial, {
    role: 'assistant', // even if caller passed assistant, helper normalizes to system
    turnId: 't_err_1',
    content: '⚠️ Copilot SDK 启动超时',
    failurePhase: 'pre_start',
    zeroSideEffect: true,
  });
  assert.equal(afterRealtime.length, 2);
  assert.equal(afterRealtime[1].role, 'system');
  assert.equal(afterRealtime[1].status, 'failed');

  const afterPersisted = QueueManager.upsertTurnErrorMessage(afterRealtime, {
    messageId: 'm_sys_1',
    role: 'system',
    status: 'failed',
    turnId: 't_err_1',
    content: '⚠️ Copilot SDK 启动超时',
    recoveryMeta: { interruptedTurnId: 't_err_1', reason: 'pre_start_retries_exhausted', canResume: true },
  });
  assert.equal(afterPersisted.length, 2, 'must merge into a single system message without double rendering');
  assert.equal(afterPersisted[1].messageId, 'm_sys_1');
  assert.equal(afterPersisted[1].recoveryMeta.reason, 'pre_start_retries_exhausted');

  // Reverse order: persisted arrives first, late turn.error arrives second -> still single message, keeps persisted messageId/recoveryMeta
  const reverse1 = QueueManager.upsertTurnErrorMessage(initial, {
    messageId: 'm_sys_2',
    role: 'system',
    status: 'failed',
    turnId: 't_err_2',
    content: '⚠️ persisted error',
    recoveryMeta: { interruptedTurnId: 't_err_2', reason: 'mid_turn', canResume: true },
  });
  const reverse2 = QueueManager.upsertTurnErrorMessage(reverse1, {
    role: 'system',
    turnId: 't_err_2',
    content: '⚠️ late realtime error',
  });
  assert.equal(reverse2.length, 2);
  assert.equal(reverse2[1].messageId, 'm_sys_2');
  assert.equal(reverse2[1].content, '⚠️ persisted error');
  assert.equal(reverse2[1].recoveryMeta.reason, 'mid_turn');
});

test('serverQueue.recover posts to /queue/recover and formatQueuePausedReason formats all pause reasons', async () => {
  const calls = [];
  const snapshots = [];
  const queue = controller(async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return snapshot('s_rec', calls.length, [], { queuePaused: null });
  }, (snap) => snapshots.push(snap));

  await queue.recover('s_rec', 'resume_interrupted', { turnId: 't_interrupted' });
  await queue.recover('s_rec', 'skip_and_continue');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/sessions/s_rec/queue/recover');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { action: 'resume_interrupted', turnId: 't_interrupted' });
  assert.deepEqual(calls[1].body, { action: 'skip_and_continue' });
  assert.equal(snapshots.length, 2);

  assert.match(QueueManager.formatQueuePausedReason({ reason: 'pre_start_retries_exhausted' }), /重试已达上限/);
  assert.match(QueueManager.formatQueuePausedReason({ reason: 'orphan' }), /宿主机中断/);
  assert.match(QueueManager.formatQueuePausedReason({ reason: 'mid_turn' }), /中途中断/);
});

test('real recoverSessionQueue helper prevents double-click and blocks readonly watch sessions', async () => {
  let resolveRecover;
  const calls = [];
  const errors = [];
  let readonlyFlag = false;
  const state = {
    activeSessionId: 's_ui',
    sessions: [{ sessionId: 's_ui', hostId: 'h1' }],
    queueRecovering: new Set(),
  };
  const context = actualFunctions(['recoverSessionQueue'], {
    state,
    isReadonlyWatchSession: () => readonlyFlag,
    queueEditError: (msg) => errors.push(msg),
    renderQueueBanner() {},
    renderMessages() {},
    refreshQueue: async () => {},
    loadMessages: async () => {},
    serverQueue: {
      recover: (sid, action, opts) => {
        calls.push({ sid, action, opts });
        return new Promise((resolve) => { resolveRecover = resolve; });
      },
    },
  });

  // Double-click while in flight -> only 1 API call
  const p1 = context.recoverSessionQueue('s_ui', 'resume_interrupted', 't_1');
  const p2 = context.recoverSessionQueue('s_ui', 'resume_interrupted', 't_1');
  assert.equal(calls.length, 1);
  resolveRecover({});
  await Promise.all([p1, p2]);
  assert.equal(state.queueRecovering.has('s_ui'), false);

  // Readonly watch session -> blocked without API call
  readonlyFlag = true;
  await context.recoverSessionQueue('s_ui', 'skip_and_continue', 't_1');
  assert.equal(calls.length, 1);
  assert.match(errors[0], /只读观战/);
});

test('real loadMessages reconciles hostSessionActive awaiting -> unsynced and active placeholder lifecycle', async () => {
  const streams = new Map([['s1', { turnId: 't_1', awaiting: true, unsynced: false, text: '' }]]);
  let reconcileCalls = 0;
  let cleared = 0;
  let payload = {
    messages: [],
    session: { sessionId: 's1', title: 'S1', hostId: 'h1', kind: 'single' },
    hostSessionActive: true,
  };
  const state = {
    activeSessionId: 's1',
    loadMessagesSeq: 0,
    messages: [],
    messagePaging: { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false },
    sessions: [{ sessionId: 's1', title: 'S1', hostId: 'h1', updatedAt: '2026-01-01T00:00:00Z' }],
    sessionStreams: streams,
    syncingSessionState: false,
    loadingSession: false,
    streamingTurnId: null,
    pendingReplyPollUntil: 0,
    wsConnected: true,
    wsReconnectTimer: null,
    wsQuotaDegraded: false,
    member: { role: 'member' },
    selectedHostId: 'h1',
    selectedModel: '',
  };
  const context = actualFunctions(['loadMessages', 'isProjectLead'], {
    state,
    els: { chatTitle: { textContent: '' } },
    branding: { renderActiveRole() {} },
    async refreshQueue() {},
    computeMessagesRenderSignature: (msgs) => JSON.stringify(msgs.map((m) => m.messageId)),
    api: async () => payload,
    serverQueue: { accept() {} },
    mergeMessages: (_prev, incoming) => incoming,
    mergeVisibleMessages: (incoming) => incoming,
    mergePagedMessages: (_existing, incoming) => incoming,
    forgetProvisionalFinals() {},
    boundMessageWindow() {},
    isRoomSession: () => false,
    rememberSuperMasterTransition() {},
    getGithubAuth: () => ({ restoreSession() {} }),
    markSessionRead() {},
    renderBackToSourceButton() {},
    syncPeerControls() {},
    renderSessions() {},
    renderRoomBatchBanner() {},
    renderHosts() {},
    renderCopilotQuota() {},
    syncComposerActionButtons() {},
    setSessionLoading() {},
    startFallbackPolling() {},
    pruneCompletedRoomStreams: () => false,
    refreshLegacyQueueQuotes() {},
    renderStreamingControls() {},
    ensureActiveTurnReconcile() { reconcileCalls += 1; },
    upsertSessionStream(sid, updater) { streams.set(sid, updater(streams.get(sid) || {})); },
    clearSessionStream(sid) { cleared += 1; streams.delete(sid); },
    isRoomSessionBusyOnServer: () => false,
    isTurnTerminalMessage: (m) => Boolean(m && (m.role === 'assistant' || m.role === 'system')),
    setSessionSyncing() {},
    renderMessages() {},
  });

  // 1. awaiting -> unsynced when hostSessionActive is true
  await context.loadMessages('s1', { isPoll: true });
  assert.equal(streams.get('s1')?.awaiting, false);
  assert.equal(streams.get('s1')?.unsynced, true);
  assert.equal(reconcileCalls, 1);

  // 2. Creates 'active' unsynced placeholder when no local stream exists and no terminal reply yet
  streams.delete('s1');
  await context.loadMessages('s1', { isPoll: true });
  assert.equal(streams.get('s1')?.turnId, 'active');
  assert.equal(streams.get('s1')?.unsynced, true);
  assert.equal(reconcileCalls, 2);

  // 3. Clears stale 'active' unsynced placeholder when hostSessionActive becomes false
  payload = { messages: [], session: { sessionId: 's1', title: 'S1', hostId: 'h1', kind: 'single' } };
  await context.loadMessages('s1', { isPoll: true });
  assert.equal(cleared, 1);
  assert.equal(streams.has('s1'), false);

  // 4. Does NOT resurrect ghost 'active' placeholder after turn.done when hostSessionActive is still stale
  payload = {
    messages: [{ messageId: 'm_done', role: 'assistant', content: 'finished' }],
    session: { sessionId: 's1', title: 'S1', hostId: 'h1', kind: 'single' },
    hostSessionActive: true,
  };
  await context.loadMessages('s1', { isPoll: true });
  assert.equal(streams.has('s1'), false, 'must not create ghost placeholder when last message is already terminal');
  assert.equal(reconcileCalls, 2);
});

test('real clearSessionStream clears synthetic active unsynced placeholder despite expectedTurnId', () => {
  const streams = new Map([
    ['s_synth', { turnId: 'active', unsynced: true, text: '' }],
    ['s_real', { turnId: 't_other', unsynced: false, text: 'hi' }],
  ]);
  const state = { activeSessionId: 's_synth', sessions: [], sessionStreams: streams };
  const context = actualFunctions(['isDesktopMirrorTurn', 'clearSessionStream'], {
    state,
    retireTraceTurn() {},
    rememberCompletedTrace() {},
    persistExecutionTraceSnapshot() {},
    applyActiveStreamSnapshot() {},
    renderSessions() {},
  });

  context.clearSessionStream('s_synth', { expectedTurnId: 't_real_done' });
  assert.equal(streams.has('s_synth'), false, 'synthetic active placeholder must clear on turn.done/turn.error');

  context.clearSessionStream('s_real', { expectedTurnId: 't_real_done' });
  assert.equal(streams.has('s_real'), true, 'real mismatched turnId must remain protected');
});

test('real connectRealtime re-syncs session via loadMessages when joinGroup ACK arrives after ready timeout', async () => {
  const sockets = [];
  const activeTimers = new Map();
  let nextTimerId = 1;
  const loadCalls = [];
  class FakeWebSocket {
    constructor() {
      this.readyState = 1;
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, evt = {}) {
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() { this.readyState = 3; this.emit('close'); }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;

  const state = {
    activeSessionId: 's_late',
    ws: null,
    wsConnected: false,
    wsReconnectTimer: null,
    wsStableTimer: null,
    wsLivenessTimer: null,
    wsLastActivityAt: 0,
    wsProbeAckId: null,
    wsProbeDeadline: 0,
    wsQuotaDegraded: false,
    wsFastCloseCount: 0,
    wsBackoffStep: 0,
    fallbackPollTimer: null,
    activeTurnReconcileTimer: null,
    ackSeq: 1,
    member: { memberId: 'm1' },
  };
  const context = actualFunctions([
    'stopFallbackPolling', 'stopWsLivenessWatchdog', 'stopActiveTurnReconcile',
    'closeWebSocket', 'markRealtimeHealthy', 'sendWsCommand', 'connectRealtime',
  ], {
    state,
    els: { transportPill: { textContent: '', title: '' } },
    WebSocket: FakeWebSocket,
    document: { visibilityState: 'visible' },
    setTimeout(fn, ms) { const id = nextTimerId++; activeTimers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { activeTimers.delete(id); },
    setInterval(fn, ms) { const id = nextTimerId++; activeTimers.set(id, { fn, ms }); return id; },
    clearInterval(id) { activeTimers.delete(id); },
    api: async () => ({ mode: 'webpubsub', url: 'wss://example.test/ws', memberGroup: 'member:m1' }),
    startFallbackPolling() {},
    ensureActiveTurnReconcile() {},
    refreshQueue() {},
    handleHubEvent() {},
    async loadMessages(sid, opts) { loadCalls.push({ sid, opts }); },
    async syncSuperMasterAndSessionState() {},
  });

  const p = context.connectRealtime();
  await new Promise((r) => setImmediate(r));
  const ws = sockets[0];
  ws.emit('open');
  const readyTimer = [...activeTimers.values()].find((t) => t.ms === 2500);
  assert.ok(readyTimer, '2500ms ready timer must be scheduled');
  // Ready timer fires BEFORE joinGroup ACK arrives
  readyTimer.fn();
  await p;
  assert.equal(loadCalls.length, 0);

  // Late joinGroup ACK for session:s_late arrives -> triggers loadMessages(..., { isPoll: true })
  const sessionJoin = ws.sent.find((cmd) => cmd.group === 'session:s_late');
  assert.ok(sessionJoin, 'session join command must have been sent');
  ws.emit('message', { data: JSON.stringify({ type: 'ack', ackId: sessionJoin.ackId, success: true }) });
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].sid, 's_late');
  assert.equal(loadCalls[0].opts?.isPoll, true);
});

test('createServerQueue accepts queueEpoch restarts and resync equal-version snapshots while rejecting stale same-epoch versions', async () => {
  const snapshots = [];
  const resyncUrls = [];
  const queue = controller(async (url) => {
    resyncUrls.push(url);
    return { sessionId: 's_ep', queuedTurns: [], queueVersion: 0, relayOnly: true };
  }, (snap) => snapshots.push(snap));

  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('one')], queueVersion: 500, queueEpoch: 'ep-1', relayOnly: true }, 's_ep'), true);
  // Same epoch, equal version without resync -> rejected
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [], queueVersion: 500, queueEpoch: 'ep-1', relayOnly: true }, 's_ep'), false);
  // Same epoch, lower version even with resync -> rejected
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [], queueVersion: 499, queueEpoch: 'ep-1', resync: true, relayOnly: true }, 's_ep'), false);
  // Same epoch, equal version WITH resync: true -> accepted (clears optimistic ghost after duplicate/full-queue rejection)
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('one')], queueVersion: 500, queueEpoch: 'ep-1', resync: true, relayOnly: true }, 's_ep'), true);
  // Start a correlated resync bound to ep-1 before ep-2 is adopted
  await queue.request('s_ep', 'GET', '', undefined, '', { resyncRequestId: 'hs-old-ep1' });
  // New host queueEpoch with lower queueVersion (restart / clock rollback) -> accepted
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('after-restart')], queueVersion: 1, queueEpoch: 'ep-2', relayOnly: true }, 's_ep'), true);
  assert.equal(snapshots.at(-1).queuedTurns[0].prompt, 'after-restart');
  // Delayed correlated handshake response from old epoch ep-1 -> rejected and must NOT retire ep-2
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('stale-old-host')], queueVersion: 9999, queueEpoch: 'ep-1', resync: true, resyncRequestId: 'hs-old-ep1', relayOnly: true }, 's_ep'), false);
  assert.equal(snapshots.at(-1).queuedTurns[0].prompt, 'after-restart');
  // Subsequent update from ep-2 is still accepted (ep-2 was not retired)
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('ep2-next')], queueVersion: 2, queueEpoch: 'ep-2', relayOnly: true }, 's_ep'), true);
  assert.equal(snapshots.at(-1).queuedTurns[0].prompt, 'ep2-next');
  // Delayed correlated handshake response from an unseen epoch while bound to a stale epoch -> rejected & triggers revalidation handshake
  await queue.request('s_ep', 'GET', '', undefined, '', { resyncRequestId: 'hs-stale-ep2' });
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('ep3')], queueVersion: 1, queueEpoch: 'ep-3', relayOnly: true }, 's_ep'), true);
  const beforeReval = resyncUrls.length;
  assert.equal(queue.accept({ sessionId: 's_ep', queuedTurns: [turn('unseen-other')], queueVersion: 1, queueEpoch: 'ep-other', resync: true, resyncRequestId: 'hs-stale-ep2', relayOnly: true }, 's_ep'), false);
  assert.equal(snapshots.at(-1).queuedTurns[0].prompt, 'ep3');
  assert.equal(resyncUrls.length, beforeReval + 1);
});

test('createRelayOptimisticQueue handles unrelated mid-POST snapshots, duplicate/full-queue resyncs, and already-seen clientItemIds', async () => {
  const timers = new Map();
  let nextTimerId = 1;
  let clock = 1000;
  let reqSeq = 0;
  let serverUuidSeq = 0;
  let rendered = 0;
  const uncertainCalls = [];
  const requests = [];
  const state = { activeSessionId: 's_relay', queuedTurns: [] };
  const serverQueue = QueueManager.createServerQueue({
    uuid: () => `srv-${++serverUuidSeq}`,
    api: async (route, opts) => {
      requests.push({ route, method: opts.method });
      return { sessionId: 's_relay', queuedTurns: [], queueVersion: -1, relayOnly: true };
    },
    onSnapshot(snap) {
      relayOpt.reconcileSnapshot(snap);
      const mapped = snap.queuedTurns.map((item) => ({ ...item, sessionId: snap.sessionId }));
      state.queuedTurns = state.queuedTurns
        .filter((item) => item.sessionId !== snap.sessionId)
        .concat(relayOpt.mergeSnapshotTurns(snap.sessionId, mapped));
      rendered += 1;
    },
  });
  const relayOpt = QueueManager.createRelayOptimisticQueue({
    getQueuedTurns: () => state.queuedTurns,
    setQueuedTurns: (next) => { state.queuedTurns = next; },
    onChange() { rendered += 1; },
    onSyncUncertain(sid, items) { uncertainCalls.push({ sid, ids: items.map((i) => i.id) }); },
    requestResync: (sid, resyncRequestId) => serverQueue.request(sid, 'GET', '', undefined, '', resyncRequestId ? { resyncRequestId } : null),
    now: () => clock,
    uuid: () => `req-${++reqSeq}`,
    delayMs: 2500,
    maxPendingMs: 6000,
    setTimer(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { id, fn: () => { timers.delete(id); fn(); }, ms });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
  });

  // 1. Unrelated snapshot arrives while POST is in flight (different item) -> optimistic enqueue still renders and arms fallback GET
  serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_prev', clientItemId: 'cid-prev', prompt: 'Earlier' }],
    queueVersion: 100,
    queueEpoch: '1798107000000_new',
    relayOnly: true,
  }, 's_relay');
  const inserted = relayOpt.applyEnqueue(
    's_relay',
    { queued: true, relayOnly: true, itemId: 'q_opt_1' },
    { clientItemId: 'cid-1', prompt: 'Follow-up question', attachments: [{ filename: 'shot.png' }] },
  );
  assert.equal(inserted, true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev', 'q_opt_1']);
  assert.equal(state.queuedTurns[1]._relayOptimistic, true);
  assert.equal(state.queuedTurns[1].attachmentCount, 1);
  assert.equal(timers.size, 1);
  const initialTimerId = [...timers.keys()][0];

  // 2. Unrelated snapshot / resync must preserve pending optimistic item AND must NOT restart running timer
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_prev', clientItemId: 'cid-prev', prompt: 'Earlier' }],
    queueVersion: 100,
    queueEpoch: '1798107000000_new',
    resync: true,
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev', 'q_opt_1'], 'unacknowledged optimistic item must survive unrelated snapshot');
  assert.equal([...timers.keys()][0], initialTimerId, 'unrelated snapshot must not reset fallback timer');

  // 3. Fallback GET fires with correlated resyncRequestId -> delayed unrelated resync MUST NOT cancel it; matching resyncRequestId DOES
  clock += 2500;
  [...timers.values()][0].fn();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].route, '/api/sessions/s_relay/queue?resyncRequestId=req-1');
  assert.equal(requests[0].method, 'GET');

  // Delayed earlier GET resync (different / missing resyncRequestId) arrives after fallback dispatch -> must NOT clear optimistic item
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_prev', clientItemId: 'cid-prev', prompt: 'Earlier' }],
    queueVersion: 100,
    queueEpoch: '1798107000000_new',
    resync: true,
    resyncRequestId: 'earlier-unrelated-req',
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev', 'q_opt_1']);
  assert.equal(timers.size, 1);

  // Matching resyncRequestId arrives -> clears optimistic item and cancels timer
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_prev', clientItemId: 'cid-prev', prompt: 'Earlier' }],
    queueVersion: 100,
    queueEpoch: '1798107000000_new',
    resync: true,
    resyncRequestId: 'req-1',
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev']);
  assert.equal(timers.size, 0);

  // 3b. Bounded deadline: if host never responds with matching resync, retain explicit unconfirmed state and stop timer;
  // then a manual correlated resync with an empty queue clears it cleanly (no permanent ghost)
  assert.equal(relayOpt.applyEnqueue(
    's_relay',
    { queued: true, relayOnly: true, itemId: 'q_expire' },
    { clientItemId: 'cid-expire', prompt: 'Still maybe queued' },
  ), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev', 'q_expire']);
  clock += 6001;
  [...timers.values()][0].fn();
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev', 'q_expire'], 'unconfirmed item must remain visible rather than silently disappearing');
  assert.equal(state.queuedTurns[1]._relayUnconfirmed, true);
  assert.equal(relayOpt.hasPending('s_relay'), true);
  assert.deepEqual(uncertainCalls, [{ sid: 's_relay', ids: ['q_expire'] }]);
  assert.equal(timers.size, 0);
  // Manual correlated resync clears the unconfirmed item even when the host queue is empty
  await relayOpt.requestCorrelatedResync('s_relay');
  const manualResyncMatch = /resyncRequestId=([^&]+)/.exec(requests[requests.length - 1].route);
  assert.ok(manualResyncMatch);
  // A stale same-epoch correlated resync (older queueVersion 99 < 100) must be rejected and cannot roll back
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_stale_drained', prompt: 'Already drained' }],
    queueVersion: 99,
    queueEpoch: '1798107000000_new',
    resync: true,
    resyncRequestId: manualResyncMatch[1],
    relayOnly: true,
  }, 's_relay'), false);
  // Re-issue manual resync and receive current-version empty snapshot -> clears unconfirmed item cleanly
  await relayOpt.requestCorrelatedResync('s_relay');
  const manualResyncMatch2 = /resyncRequestId=([^&]+)/.exec(requests[requests.length - 1].route);
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_prev', clientItemId: 'cid-prev', prompt: 'Earlier' }],
    queueVersion: 100,
    queueEpoch: '1798107000000_new',
    resync: true,
    resyncRequestId: manualResyncMatch2[1],
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_prev']);
  assert.equal(relayOpt.hasPending('s_relay'), false);

  // 3c. Unsolicited lower epoch is rejected without retiring current epoch, AND triggers a correlated handshake
  // so a genuine host restart after clock rollback can still establish its epoch authoritatively
  const reqCountBeforeConflict = requests.length;
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_old_host', prompt: 'Stale or rolled-back' }],
    queueVersion: 999,
    queueEpoch: '1798106000000_rollback',
    relayOnly: true,
  }, 's_relay'), false);
  assert.equal(requests.length, reqCountBeforeConflict + 1);
  const handshakeMatch = /resyncRequestId=([^&]+)/.exec(requests[requests.length - 1].route);
  assert.ok(handshakeMatch, 'epoch conflict must dispatch correlated GET handshake');
  // Current host still accepted before handshake completes
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_current', prompt: 'Current host alive' }],
    queueVersion: 102,
    queueEpoch: '1798107000000_new',
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_current']);
  // If live host genuinely restarted after clock rollback, its correlated handshake reply switches epoch authoritatively
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_after_rollback', prompt: 'Restarted host' }],
    queueVersion: 1,
    queueEpoch: '1798106000000_rollback',
    resync: true,
    resyncRequestId: handshakeMatch[1],
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_after_rollback']);
  assert.equal(serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_after_rollback_2', prompt: 'Next update' }],
    queueVersion: 2,
    queueEpoch: '1798106000000_rollback',
    relayOnly: true,
  }, 's_relay'), true);
  assert.deepEqual(state.queuedTurns.map((q) => q.id), ['q_after_rollback_2']);

  // 4. If host already enqueued AND drained cid-2 before HTTP 202 returned -> skip optimistic insertion (no ghost)
  serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [{ id: 'q_2', clientItemId: 'cid-2', prompt: 'Fast host' }],
    queueVersion: 3,
    queueEpoch: '1798106000000_rollback',
    relayOnly: true,
  }, 's_relay');
  serverQueue.accept({
    sessionId: 's_relay',
    queuedTurns: [],
    queueVersion: 4,
    queueEpoch: '1798106000000_rollback',
    acknowledgedClientItemId: 'cid-2',
    relayOnly: true,
  }, 's_relay');
  const dupInserted = relayOpt.applyEnqueue(
    's_relay',
    { queued: true, relayOnly: true, itemId: 'q_2' },
    { clientItemId: 'cid-2', prompt: 'Fast host' },
  );
  assert.equal(dupInserted, false);
  assert.equal(state.queuedTurns.length, 0);
});

test('createAttachmentDraftStore isolates sessions, preserves in-flight uploads across A->B->A, guards delete/logout, and removes sent items', () => {
  const store = QueueManager.createAttachmentDraftStore();

  // Session A: start normal upload + start in-flight inline relay image upload
  const listA = store.get('s_a');
  const ph1 = { filename: 'a.png', uploading: true };
  const handle1 = store.beginUpload('s_a', ph1);
  const phInline = { filename: 'inline.png', uploading: true, inline: true };
  const handleInline = store.beginUpload('s_a', phInline);

  // Switch A -> B: B gets empty list, inline placeholder stripped & handle invalidated
  const listB = store.switchSession('s_a', 's_b');
  assert.equal(listB.length, 0);
  assert.equal(handleInline.isActive(), false);
  listB.push({ attachmentId: 'att-b', filename: 'b.png' });

  // Switch B -> A while uploads are in flight -> normal upload stays live, late inline finish is rejected
  const listAAgain = store.switchSession('s_b', 's_a');
  assert.equal(listAAgain, listA);
  assert.equal(listAAgain.length, 1);
  assert.equal(listAAgain[0], ph1);
  assert.equal(handleInline.finish({ inline: true, filename: 'inline.png', dataBase64: 'AAAA' }), false);
  assert.equal(listAAgain.length, 1);

  // Upload finishes after returning to A -> updates live array in place
  const uploadedA = { attachmentId: 'att-a', filename: 'a.png', url: '/api/attachments/a' };
  assert.equal(handle1.isActive(), true);
  assert.equal(handle1.finish(uploadedA), true);
  assert.deepEqual(listAAgain.map((a) => a.attachmentId), ['att-a']);

  // Off-session removeSent removes only sent item while preserving newly added attachment
  const extraA = { attachmentId: 'att-a2', filename: 'a2.png' };
  listAAgain.push(extraA);
  store.removeSent('s_a', [uploadedA]);
  assert.deepEqual(store.get('s_a').map((a) => a.attachmentId), ['att-a2']);

  // Failed-send restore populates the canonical session array (never a detached array)
  store.removeSent('s_a', [extraA]);
  const restored = store.restore('s_a', [extraA]);
  assert.equal(restored, store.get('s_a'));
  assert.deepEqual(restored.map((a) => a.attachmentId), ['att-a2']);

  // Deleting session invalidates in-flight upload so late completion cannot resurrect draft
  const phDel = { filename: 'late.png', uploading: true };
  const handleDel = store.beginUpload('s_a', phDel);
  store.invalidate('s_a');
  assert.equal(handleDel.isActive(), false);
  assert.equal(handleDel.finish({ attachmentId: 'att-late' }), false);
  assert.equal(store.get('s_a').length, 0);

  // Logout (clearAll) invalidates all in-flight uploads and stops sequential batch via isActive()
  const phLogout = { filename: 'logout.png', uploading: true };
  const handleLogout = store.beginUpload('s_b', phLogout);
  store.clearAll();
  assert.equal(handleLogout.isActive(), false);
  assert.equal(handleLogout.finish({ attachmentId: 'att-logout' }), false);
  assert.equal(store.get('s_b').length, 0);
});

test('real uploadFile binds originating sessionId even when activeSessionId changes before fallback POST', async () => {
  const apiCalls = [];
  const state = { activeSessionId: 's_origin' };
  let resolvePresign;
  const context = actualFunctions(['uploadFile'], {
    state,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    api: (route, opts) => {
      const body = JSON.parse(opts.body);
      apiCalls.push({ route, sessionId: body.sessionId });
      if (route === '/api/attachments/presign') {
        return new Promise((resolve) => { resolvePresign = resolve; });
      }
      return Promise.resolve({ attachmentId: 'att-fallback', filename: body.filename });
    },
  });

  const fakeFile = {
    name: 'pic.png',
    type: 'image/png',
    size: 4,
    webkitRelativePath: '',
    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
  };
  const uploadPromise = context.uploadFile(fakeFile, '', 's_origin');
  // User switches to s_other while presign is in flight
  state.activeSessionId = 's_other';
  resolvePresign({ mode: 'inline' });
  await uploadPromise;

  assert.deepEqual(apiCalls, [
    { route: '/api/attachments/presign', sessionId: 's_origin' },
    { route: '/api/attachments', sessionId: 's_origin' },
  ]);

  // Logout/invalidation during presign must abort before issuing fallback POST /api/attachments
  apiCalls.length = 0;
  let active = true;
  const cancelledPromise = context.uploadFile(fakeFile, '', 's_origin', () => active);
  active = false;
  resolvePresign({ mode: 'inline' });
  await assert.rejects(cancelledPromise, /UPLOAD_CANCELLED/);
  assert.deepEqual(apiCalls, [
    { route: '/api/attachments/presign', sessionId: 's_origin' },
  ]);
});

test('real loadMessages skips cloud queuedTurns overwrite for Pure Relay sessions', async () => {
  const accepted = [];
  const state = {
    activeSessionId: 's_relay_poll',
    loadMessagesSeq: 0,
    messages: [],
    messagePaging: { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false },
    sessions: [{ sessionId: 's_relay_poll', title: 'Relay', hostId: 'h_relay', kind: 'single', relayOnly: true }],
    sessionStreams: new Map(),
    syncingSessionState: false,
    loadingSession: false,
    streamingTurnId: null,
    pendingReplyPollUntil: 0,
    wsConnected: true,
    wsReconnectTimer: null,
    wsQuotaDegraded: false,
    member: { role: 'member' },
    selectedHostId: 'h_relay',
    selectedModel: '',
  };
  const context = actualFunctions(['loadMessages', 'isProjectLead'], {
    state,
    els: { chatTitle: { textContent: '' } },
    branding: { renderActiveRole() {} },
    async refreshQueue() {},
    computeMessagesRenderSignature: (msgs) => JSON.stringify(msgs.map((m) => m.messageId)),
    api: async () => ({
      messages: [],
      session: { sessionId: 's_relay_poll', title: 'Relay', hostId: 'h_relay', kind: 'single', relayOnly: true, queuedTurns: [], queueVersion: 0 },
      queueSnapshot: { sessionId: 's_relay_poll', queuedTurns: [], queueVersion: 0 },
    }),
    serverQueue: { accept(snap) { accepted.push(snap); } },
    mergeMessages: (_prev, incoming) => incoming,
    mergeVisibleMessages: (incoming) => incoming,
    mergePagedMessages: (_existing, incoming) => incoming,
    forgetProvisionalFinals() {},
    boundMessageWindow() {},
    isRoomSession: () => false,
    rememberSuperMasterTransition() {},
    getGithubAuth: () => ({ restoreSession() {} }),
    markSessionRead() {},
    renderBackToSourceButton() {},
    syncPeerControls() {},
    renderSessions() {},
    renderRoomBatchBanner() {},
    renderHosts() {},
    renderCopilotQuota() {},
    syncComposerActionButtons() {},
    setSessionLoading() {},
    startFallbackPolling() {},
    pruneCompletedRoomStreams: () => false,
    refreshLegacyQueueQuotes() {},
    renderStreamingControls() {},
    ensureActiveTurnReconcile() {},
    upsertSessionStream() {},
    clearSessionStream() {},
    isRoomSessionBusyOnServer: () => false,
    isTurnTerminalMessage: () => false,
    setSessionSyncing() {},
    renderMessages() {},
  });

  await context.loadMessages('s_relay_poll', { isPoll: true });
  assert.equal(accepted.length, 0, 'cloud empty queuedTurns must not clobber Pure Relay queue state');
});

test('HubQueueCollapse.toggle updates optimistically, suppresses stale polls, retries transient 503 silently, and never calls alert', async () => {
  const toasts = [];
  const alerts = [];
  let renders = 0;
  const calls = [];
  const state = {
    activeSessionId: 's1',
    queuedTurns: [turn('q1', 's1'), turn('q2', 's1')],
    queueCollapsed: false,
  };
  let responder = async () => snapshot('s1', 2, [turn('q1', 's1'), turn('q2', 's1')], { queueCollapsed: true });
  const renderQueueBanner = () => { renders += 1; };
  const isTransientNetworkError = (err) => Number(err?.status || 0) >= 502 && Number(err?.status || 0) <= 504;
  const showMsgActionToast = (msg) => toasts.push(msg);
  const queueRequest = async (sessionId, method, itemId, body) => {
    calls.push({ sessionId, method, itemId, body });
    return responder(sessionId, method, itemId, body);
  };
  const toggleOpts = (sessionId = 's1') => ({
    state,
    sessionId,
    queueRequest,
    renderQueueBanner,
    isTransientNetworkError,
    showMsgActionToast,
    retryDelayMs: 5,
  });
  const context = actualFunctions(['applyQueueSnapshot'], {
    state,
    queueEdit: null,
    HubQueueCollapse,
    alert: (msg) => alerts.push(msg),
    renderQueueBanner,
  });

  // 1. Optimistic collapse + stale poll suppression + transient 503 silent retry succeeds
  let releaseFirst;
  let attempts = 0;
  responder = () => {
    attempts += 1;
    if (attempts === 1) {
      return new Promise((_resolve, reject) => {
        releaseFirst = () => {
          const err = new Error('Queue is busy updating');
          err.status = 503;
          reject(err);
        };
      });
    }
    return Promise.resolve(snapshot('s1', 3, [turn('q1', 's1'), turn('q2', 's1')], { queueCollapsed: true }));
  };
  const p1 = HubQueueCollapse.toggle(toggleOpts('s1'));
  assert.equal(state.queueCollapsed, true, 'toggles immediately before network completes');
  // Stale poll with same items & old queueCollapsed:false must not flicker UI back open
  context.applyQueueSnapshot(snapshot('s1', 2, [turn('q1', 's1'), turn('q2', 's1')], { queueCollapsed: false }));
  assert.equal(state.queueCollapsed, true, 'stale poll suppressed while PATCH in flight');
  releaseFirst();
  await p1;
  assert.equal(attempts, 2);
  assert.equal(state.queueCollapsed, true);
  assert.deepEqual(toasts, [], 'silent transient retry emits no toast on success');
  assert.deepEqual(alerts, []);

  // 2. Persistent 503 keeps local state and shows non-blocking toast instead of alert
  responder = async () => {
    const err = new Error('Service unavailable');
    err.status = 503;
    throw err;
  };
  await HubQueueCollapse.toggle(toggleOpts('s1'));
  assert.equal(state.queueCollapsed, false, 'keeps local expanded state on transient 503');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /已本地展开队列，暂未同步到云端/);
  assert.deepEqual(alerts, []);

  // 3. Deterministic 403 reverts optimistic toggle and shows non-blocking toast
  toasts.length = 0;
  responder = async () => {
    const err = new Error('只读观战会话不能修改队列。');
    err.status = 403;
    throw err;
  };
  await HubQueueCollapse.toggle(toggleOpts('s1'));
  assert.equal(state.queueCollapsed, false, 'deterministic 403 reverts optimistic toggle');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /无法更新队列折叠状态/);
  assert.deepEqual(alerts, []);

  // 4. New item appended mid-flight overrides pending collapse (auto-expand wins)
  let resolveSlow;
  responder = () => new Promise((resolve) => { resolveSlow = resolve; });
  const pSlow = HubQueueCollapse.toggle(toggleOpts('s1'));
  assert.equal(state.queueCollapsed, true);
  context.applyQueueSnapshot(snapshot('s1', 4, [turn('q1', 's1'), turn('q2', 's1'), turn('q3', 's1')], { queueCollapsed: false }));
  assert.equal(state.queueCollapsed, false, 'new item append overrides in-flight collapse');
  resolveSlow(snapshot('s1', 5, [turn('q1', 's1'), turn('q2', 's1')], { queueCollapsed: true }));
  await pSlow;
  assert.equal(state.queueCollapsed, false, 'stale in-flight resolve cannot re-collapse after append');

  // 5. Rapid double-toggle: serialized single-flight PATCHes through real createServerQueue + idempotent server short-circuit
  let serverVersion = 10;
  let serverCollapsed = false;
  const inFlightPatches = [];
  let maxConcurrentPatches = 0;
  let activePatches = 0;
  const patchOrder = [];
  const state2 = {
    activeSessionId: 's_race',
    queuedTurns: [turn('q1', 's_race'), turn('q2', 's_race')],
    queueCollapsed: false,
  };
  let context2;
  const realQueue = QueueManager.createServerQueue({
    api: (_url, opts) => {
      const body = JSON.parse(opts.body);
      patchOrder.push(body.queueCollapsed);
      activePatches += 1;
      maxConcurrentPatches = Math.max(maxConcurrentPatches, activePatches);
      return new Promise((resolve) => {
        inFlightPatches.push(() => {
          activePatches -= 1;
          // Mirror backend idempotent short-circuit (api/src/lib/sessionQueue.js)
          if (serverCollapsed !== body.queueCollapsed) {
            serverCollapsed = body.queueCollapsed;
            serverVersion += 1;
          }
          resolve(snapshot('s_race', serverVersion, [turn('q1', 's_race'), turn('q2', 's_race')], {
            queueCollapsed: serverCollapsed,
          }));
        });
      });
    },
    onSnapshot: (snap) => context2.applyQueueSnapshot(snap),
    uuid: () => 'race-win',
  });
  context2 = actualFunctions(['applyQueueSnapshot'], {
    state: state2,
    queueEdit: null,
    HubQueueCollapse,
    renderQueueBanner: () => {},
  });
  realQueue.accept(snapshot('s_race', serverVersion, [turn('q1', 's_race'), turn('q2', 's_race')], { queueCollapsed: false }));

  const raceOpts = {
    state: state2,
    sessionId: 's_race',
    queueRequest: (sid, method, itemId, body) => realQueue.request(sid, method, itemId, body),
    renderQueueBanner: () => {},
    isTransientNetworkError,
    showMsgActionToast,
    retryDelayMs: 5,
  };
  const d1 = HubQueueCollapse.toggle(raceOpts); // false -> true
  assert.equal(state2.queueCollapsed, true);
  assert.equal(inFlightPatches.length, 1);
  const d2 = HubQueueCollapse.toggle(raceOpts); // true -> false while PATCH #1 is in flight
  assert.equal(d2, d1, 'second toggle joins single-flight sync instead of sending concurrent PATCH');
  assert.equal(state2.queueCollapsed, false);
  assert.equal(inFlightPatches.length, 1, 'no concurrent second PATCH emitted');
  // Resolve PATCH #1 (server commits true @ v11) -> UI stays false, worker immediately sends PATCH #2 (false)
  inFlightPatches.shift()();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state2.queueCollapsed, false, 'PATCH #1 completion does not flicker UI back to true');
  assert.equal(inFlightPatches.length, 1, 'serialized PATCH #2 emitted after PATCH #1 settled');
  inFlightPatches.shift()();
  await d1;
  assert.equal(maxConcurrentPatches, 1);
  assert.deepEqual(patchOrder, [true, false]);
  assert.equal(serverCollapsed, false);
  assert.equal(state2.queueCollapsed, false);

  // 6. Rapid triple-toggle (false -> true -> false -> true): PATCH #1 already achieves desired true; no redundant PATCH #2
  patchOrder.length = 0;
  const t1 = HubQueueCollapse.toggle(raceOpts); // false -> true
  HubQueueCollapse.toggle(raceOpts); // true -> false
  HubQueueCollapse.toggle(raceOpts); // false -> true
  assert.equal(state2.queueCollapsed, true);
  assert.equal(inFlightPatches.length, 1);
  inFlightPatches.shift()();
  await t1;
  assert.deepEqual(patchOrder, [true]);
  assert.equal(serverCollapsed, true);
  assert.equal(state2.queueCollapsed, true);

  // 7. Supersession mid-flight (append auto-expands at v12 while PATCH #1 v11 is delayed) -> re-collapse starts new chain and MUST emit PATCH #2
  serverVersion = 10;
  serverCollapsed = false;
  let serverTurns = [turn('q1', 's_sup'), turn('q2', 's_sup')];
  const supPatches = [];
  const supSent = [];
  let failNextSup403 = false;
  const state3 = {
    activeSessionId: 's_sup',
    queuedTurns: serverTurns.slice(),
    queueCollapsed: false,
  };
  let context3;
  const supQueue = QueueManager.createServerQueue({
    api: (_url, opts) => {
      const body = JSON.parse(opts.body);
      supSent.push(body.queueCollapsed);
      return new Promise((resolve, reject) => {
        if (failNextSup403) {
          failNextSup403 = false;
          const err = new Error('forbidden');
          err.status = 403;
          reject(err);
          return;
        }
        // Snapshot the response version at commit time (server may advance before response arrives)
        if (serverCollapsed !== body.queueCollapsed) {
          serverCollapsed = body.queueCollapsed;
          serverVersion += 1;
        }
        const committedSnap = snapshot('s_sup', serverVersion, serverTurns.slice(), { queueCollapsed: serverCollapsed });
        supPatches.push(() => resolve(committedSnap));
      });
    },
    onSnapshot: (snap) => context3.applyQueueSnapshot(snap),
    uuid: () => 'sup-win',
  });
  context3 = actualFunctions(['applyQueueSnapshot'], {
    state: state3,
    queueEdit: null,
    HubQueueCollapse,
    renderQueueBanner: () => {},
  });
  supQueue.accept(snapshot('s_sup', serverVersion, serverTurns.slice(), { queueCollapsed: false }));
  const supOpts = {
    state: state3,
    sessionId: 's_sup',
    queueRequest: (sid, method, itemId, body) => supQueue.request(sid, method, itemId, body),
    renderQueueBanner: () => {},
    isTransientNetworkError,
    showMsgActionToast,
    retryDelayMs: 5,
  };
  const s1 = HubQueueCollapse.toggle(supOpts); // false -> true; commits v11 on server, response delayed
  assert.equal(state3.queueCollapsed, true);
  assert.equal(supPatches.length, 1);
  // Newer server append arrives (v12, queueCollapsed: false) superseding pending collapse
  serverTurns = [turn('q1', 's_sup'), turn('q2', 's_sup'), turn('q3', 's_sup')];
  serverCollapsed = false;
  serverVersion = 12;
  supQueue.accept(snapshot('s_sup', serverVersion, serverTurns.slice(), { queueCollapsed: false }));
  assert.equal(state3.queueCollapsed, false);
  // User clicks collapse again while stale PATCH #1 (v11) is still in flight
  const s2 = HubQueueCollapse.toggle(supOpts); // false -> true (new chainId)
  assert.equal(s2, s1);
  assert.equal(state3.queueCollapsed, true);
  // Delayed PATCH #1 (v11) resolves -> MUST NOT satisfy new chain; worker emits PATCH #2 (true -> v13)
  supPatches.shift()();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(supSent.length, 2, 'new chain after supersession must emit PATCH #2');
  assert.equal(supPatches.length, 1);
  supPatches.shift()();
  await s1;
  assert.deepEqual(supSent, [true, true]);
  assert.equal(serverVersion, 13);
  assert.equal(serverCollapsed, true);
  assert.equal(state3.queueCollapsed, true);

  // 8. Supersession + double-toggle + 403 on PATCH #2: stale PATCH #1 must not clobber post-supersession originCollapsed (false)
  serverCollapsed = false;
  serverVersion = 20;
  supQueue.accept(snapshot('s_sup', serverVersion, serverTurns.slice(), { queueCollapsed: false }));
  supSent.length = 0;
  const r1 = HubQueueCollapse.toggle(supOpts); // false -> true (v21 delayed)
  serverTurns = [...serverTurns, turn('q4', 's_sup')];
  serverCollapsed = false;
  serverVersion = 22;
  supQueue.accept(snapshot('s_sup', serverVersion, serverTurns.slice(), { queueCollapsed: false }));
  HubQueueCollapse.toggle(supOpts); // false -> true (chain 2, originCollapsed: false)
  HubQueueCollapse.toggle(supOpts); // true -> false (chain 2, desired: false, originCollapsed: false)
  failNextSup403 = true;
  supPatches.shift()(); // delayed PATCH #1 resolves -> must NOT set chain 2 originCollapsed to true
  await r1;
  assert.equal(state3.queueCollapsed, false, '403 rollback restores post-supersession originCollapsed (false), not stale PATCH #1 true');

  // 9. First PATCH fails with 403 while user already clicked second toggle -> stale failure skipped, second desired synced
  let rejectFirst;
  let callNum = 0;
  responder = (_sid, _method, _itemId, body) => {
    callNum += 1;
    if (callNum === 1) return new Promise((_res, rej) => { rejectFirst = rej; });
    return Promise.resolve(snapshot('s1', 6, [turn('q1', 's1'), turn('q2', 's1'), turn('q3', 's1')], { queueCollapsed: body.queueCollapsed }));
  };
  const firstToggle = HubQueueCollapse.toggle(toggleOpts('s1')); // false -> true
  assert.equal(state.queueCollapsed, true);
  const secondToggle = HubQueueCollapse.toggle(toggleOpts('s1')); // true -> false
  assert.equal(secondToggle, firstToggle);
  assert.equal(state.queueCollapsed, false);
  const e403 = new Error('stale');
  e403.status = 403;
  rejectFirst(e403);
  await firstToggle;
  assert.equal(state.queueCollapsed, false);
  assert.equal(callNum, 2);
  assert.ok(renders > 0);
});


