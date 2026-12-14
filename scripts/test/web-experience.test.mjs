import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const app = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');

test('sidebar mounts the four main sections in their declared order before offline agents', () => {
  const expected = ['super-master', 'machines', 'rooms', 'game-room'];
  const context = vm.createContext({});
  const renderStart = app.indexOf('  function renderSessions(');
  vm.runInContext(app.slice(app.indexOf('  const SIDEBAR_SECTION_ORDER'), renderStart), context);
  assert.deepEqual(Array.from(vm.runInContext('SIDEBAR_SECTION_ORDER', context)), expected);
  const sections = Object.fromEntries([...expected].reverse().map((key) => [key, { key }]));
  assert.deepEqual(Array.from(context.orderSidebarSections(sections)), expected.map((key) => sections[key]));

  const renderer = app.slice(renderStart, app.indexOf('  function renderSidebarDisclosure('));
  const mount = renderer.match(/for \(const section of orderSidebarSections\(\{[\s\S]+?\n    \}\)\) \{\s+els\.sessionList\.appendChild\(section\);\s+\}/);
  assert.ok(mount, 'renderSessions must mount through orderSidebarSections');
  const nodes = { smSec: expected[0], machinesSec: expected[1], roomSec: expected[2], gameNavSec: expected[3] };
  const mounted = [];
  vm.runInNewContext(mount[0], { ...nodes, orderSidebarSections: context.orderSidebarSections,
    els: { sessionList: { appendChild: (node) => mounted.push(node) } } });
  assert.deepEqual(mounted, expected);
  assert.deepEqual(Array.from(renderer.matchAll(/els\.sessionList\.appendChild\((\w+)\)/g), ([, node]) => node),
    ['empty', 'section', 'offlineSection']);
});

test('sidebar dividers separate main sections without a trailing solid line', () => {
  const css = fs.readFileSync(new URL('../../web/styles.css', import.meta.url), 'utf8');
  const rules = Array.from(css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g));
  const declarations = (selector) => rules
    .filter(([, selectors]) => selectors.split(',').some((item) => item.trim() === selector))
    .map(([, , body]) => body).join('\n');
  for (const selector of ['.super-master-section', '.machines-section', '.room-section']) {
    const body = declarations(selector);
    assert.match(body, /border-bottom: 1px solid var\(--border\);/);
    assert.match(body, /padding-bottom: 8px;/);
    assert.match(body, selector === '.super-master-section' ? /margin-bottom: 10px;/ : /margin-bottom: 2px;/);
  }
  assert.doesNotMatch(declarations('.game-room-nav-section'), /(?:border|padding|margin)-bottom:/);
  assert.match(declarations('.offline-agents-section'), /border-top: 1px dashed var\(--border\);/);
  for (const property of ['border', 'padding', 'margin']) {
    assert.match(declarations('body.embed-mode .room-section'), new RegExp(`${property}-bottom: 0;`));
  }
});

test('host status shows only connectivity and the active turn count', () => {
  const context = vm.createContext({});
  vm.runInContext(app.slice(app.indexOf('  function hostActivityLabel('),
    app.indexOf('  function pickHighestSessionStatus(')), context);
  for (const [online, activeTurnsCount, label] of [
    [false, 16, '离线'], [true, 0, '在线'], [true, 1, '运行 1'],
    [true, 4, '运行 4'], [true, 8, '运行 8'], [true, 16, '运行 16'],
  ]) {
    assert.equal(context.hostActivityLabel({ online, activeTurnsCount, maxRecommendedConcurrency: 4 }), label);
  }
  assert.equal(context.hostActivityLabel({ online: true, busy: true, activeTurnsCount: null }), '在线');
});

const helpers = app.slice(app.indexOf('  const EXECUTION_TRACE_LIMIT'), app.indexOf('  const embedParams'));
const ownershipContext = vm.createContext({});
vm.runInContext(app.slice(app.indexOf('  function getWorkOrderNoticeOwnership('),
  app.indexOf('  function applyWorkOrderNoticeOwnership(')), ownershipContext);
const ownership = (meta, live) => ownershipContext.getWorkOrderNoticeOwnership(meta, live);

test('dispatch ownership distinguishes automatic processing, closure and human decisions', () => {
  for (const [fields, label, kind = 'system'] of [
    [{ verificationStatus: 'verifying' }, '系统自动验收中 · 无需介入'],
    [{ verificationStatus: 'rejected' }, '已打回自动返工 · 无需介入'],
    [{ supersededByWorkOrderId: 'replacement' }, '已由新单接管 · 无需介入'],
    [{ status: 'running' }, '系统自动推进中'],
    [{ status: 'queued' }, '系统自动推进中'],
    [{ verificationStatus: 'verified' }, '系统已验收闭环'],
    [{ humanResolvedAt: '2026-12-12T00:00:00Z' }, '已归档'],
    [{ status: 'failed', verificationStatus: 'pending_delivery' }, '待系统自动验收接管'],
    [{ status: 'blocked', verificationStatus: '' }, '待系统自动验收接管'],
    [{ status: 'failed' }, '待系统自动验收接管'],
    [{ status: 'blocked' }, '待系统自动验收接管'],
    [{ verificationStatus: 'escalated' }, '需你介入 · 已入待你拍板', 'human'],
    [{ pendingHumanApproval: true }, '需你介入 · 已入待你拍板', 'human'],
  ]) {
    for (const [meta, live] of [[fields, null], [{}, fields], [{ summary: fields }, null]]) {
      const actual = ownership(meta, live);
      assert.equal(actual?.label, label, JSON.stringify({ meta, live }));
      assert.equal(actual.kind, kind);
    }
  }
});

test('closed/replaced work overrides stale escalation, and explicit human decisions override automatic statuses', () => {
  for (const automatic of [
    { status: 'running' }, { status: 'queued' }, { status: 'failed' }, { status: 'blocked' },
    { verificationStatus: 'verifying' }, { verificationStatus: 'rejected' }, { verificationStatus: 'verified' },
  ]) {
    const human = { ...automatic, pendingHumanApproval: true };
    assert.equal(ownership(human).kind, 'human');
    assert.equal(ownership({ ...human, supersededByWorkOrderId: 'new' }).label, '已由新单接管 · 无需介入');
    assert.equal(ownership({ ...human, humanResolvedAt: 'resolved' }).label, '已归档');
  }
  const escalation = { verificationStatus: 'escalated', pendingHumanApproval: true, supersededByWorkOrderId: 'new' };
  assert.equal(ownership(escalation).kind, 'system');
  assert.equal(ownership({ ...escalation, humanResolvedAt: 'resolved' }).label, '已归档');
  assert.equal(ownership({ status: 'running', verificationStatus: 'verified' }).label, '系统已验收闭环');
});

test('live dispatch fields take precedence, including explicit clears, with top-level and summary metadata fallbacks', () => {
  const stale = { status: 'failed', verificationStatus: 'escalated', pendingHumanApproval: true,
    humanResolvedAt: 'old', supersededByWorkOrderId: 'old' };
  const live = { status: 'running', verificationStatus: '', pendingHumanApproval: false,
    humanResolvedAt: null, supersededByWorkOrderId: '' };
  assert.equal(ownership(stale, live).label, '系统自动推进中');
  assert.equal(ownership({ summary: stale }, live).label, '系统自动推进中');
  assert.equal(ownership({ summary: { verificationStatus: 'verifying' } }, { status: 'failed' }).label,
    '系统自动验收中 · 无需介入');
  assert.equal(ownership({ verificationStatus: 'verified', summary: { verificationStatus: 'escalated' } }).label,
    '系统已验收闭环');
  for (const meta of [{}, { status: 'completed' }, { status: 'failed', verificationStatus: 'unknown' },
    { pendingHumanApproval: 'true' }]) assert.equal(ownership(meta), null, 'do not invent unconfirmed handling state');
});

test('legacy snapshots keep a bounded window without promoting notification totals', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const restored = context.restoreExecutionTrace({ tools: [] }, { tools: Array.from({ length: 95 }, (_, i) => String(i)) });
  assert.equal(restored.tools.length, 80);
  assert.equal(restored.tools[0].label, '15');
  assert.equal(restored.tools[0].at, null);
  assert.equal(context.executionTraceTitle(restored), '执行轨迹（调用总数未知）');
  assert.equal(context.appendExecutionStep(restored, 'Waiting', { totalCount: 101 }).tools.length, 80);
});

test('authoritative inbox bucket overrides stale dispatch escalation and closure metadata', () => {
  const stale = { status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1,
    pendingHumanApproval: true };
  for (const [fields, label, kind] of [
    [{ bucket: 'needs_decision' }, '需你介入 · 已入待你拍板', 'human'],
    [{ bucket: 'completed_digest' }, '已归档', 'system'],
    [{ bucket: 'completed_digest', autoArchivedReason: 'superseded' }, '已由新单接管 · 无需介入', 'system'],
    [{ bucket: 'completed_digest', humanResolvedAt: 'resolved' }, '已归档', 'system'],
    [{ bucket: 'in_flight', status: 'running' }, '系统自动推进中', 'system'],
  ]) {
    const order = { ...stale, ...fields };
    for (const [meta, live] of [[order, null], [{ summary: order }, null], [stale, order]]) {
      const actual = ownership(meta, live);
      assert.equal(actual?.label, label);
      assert.equal(actual.kind, kind);
    }
  }
  assert.equal(ownership({ ...stale, bucket: 'completed_digest', humanResolvedAt: 'stale' },
    { bucket: 'needs_decision' }).kind, 'human');
});

test('reconnect merges by call ordinal and cannot roll back an outcome or resurrect an evicted row', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const row = (ordinal, revision = ordinal, status = 'running') => ({ ordinal, revision, status, label: 'read' });
  let stream = context.restoreExecutionTrace({ tools: [] }, {
    traceRevision: 100, totalCount: 100, tools: Array.from({ length: 80 }, (_, i) => row(i + 21)),
  });
  const settled = { traceRevision: 102, totalCount: 101, step: row(101, 102, 'failed') };
  stream = context.appendExecutionStep(stream, 'analysis', settled);
  stream = context.appendExecutionStep(stream, 'analysis replay', settled);
  stream = context.restoreExecutionTrace(stream, {
    traceRevision: 101, totalCount: 101, tools: [row(21), row(100), row(101)],
  });
  assert.equal(stream.tools.length, 80);
  assert.equal(stream.tools[0].ordinal, 22);
  assert.equal(stream.tools.at(-1).ordinal, 101);
  assert.equal(stream.tools.at(-1).status, 'failed');
  assert.equal(stream.totalCount, 101);
});

function traceFixture() {
  class Element {
    children = [];
    scrollTop = 0;
    attributes = {};
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || ''; }
    scrollTo({ top }) { this.scrollTop = top; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    setAttribute(name, value) { this.attributes[name] = value; }
    constructor(tagName) { this.tagName = tagName; }
  }
  const context = vm.createContext({ document: { createElement: (tag) => new Element(tag) } });
  vm.runInContext(helpers, context);
  return { context, list: new Element('ol') };
}

test('execution timestamps use local HH:MM:SS, accept epoch/ISO and reject invalid values', () => {
  const { context } = traceFixture();
  const at = new Date(2026, 11, 12, 3, 4, 5).getTime();
  assert.equal(context.formatExecutionStepTime(at), '03:04:05');
  assert.equal(context.formatExecutionStepTime(new Date(at).toISOString()), '03:04:05');
  for (const invalid of [undefined, null, '', 'invalid', NaN, Infinity, 9e15, {}, true]) {
    assert.equal(context.executionStepAt(invalid), null);
    assert.equal(context.formatExecutionStepTime(invalid), '--:--:--');
  }
  assert.equal(context.executionStepAt(0), 0);
});

test('live status notifications do not create or timestamp trace rows', () => {
  const { context } = traceFixture();
  const stream = context.appendExecutionStep({ tools: [] }, 'New', {
    at: 1234, traceRevision: 0, totalCount: 0,
  });
  assert.equal(stream.tools.length, 0);
  assert.equal(stream.totalCount, 0);
});

test('legacy reconnect replaces the snapshot without guessing matching labels or copying timestamps', () => {
  const { context } = traceFixture();
  const previous = { tools: [{ label: 'B', at: 2000 }, { label: 'B', at: 3000 }], totalCount: 3 };
  const restored = context.restoreExecutionTrace(previous, { tools: ['B', 'B'], totalCount: 30 });
  assert.deepEqual(Array.from(restored.tools, (step) => step.at), [null, null]);
  assert.equal(restored.tools.length, 2);
  assert.equal(context.executionTraceTitle(restored), '执行轨迹（调用总数未知）');
});

test('mixed timestamp traces render number, time, text in order with aligned missing-time placeholders', () => {
  const { context, list } = traceFixture();
  const at = new Date(2026, 11, 12, 10, 15, 12).getTime();
  context.renderExecutionTraceList(list, { tools: ['Legacy', { label: '<literal>', at }], totalCount: 2 });
  for (const [index, item] of list.children.entries()) {
    assert.deepEqual(item.children.map((child) => child.className),
      ['trace-step-num', 'trace-step-time', 'trace-step-text']);
    assert.equal(item.children[0].textContent, `${2 - index}.`);
    assert.equal(item.children[1].textContent, index ? '--:--:--' : '10:15:12');
    assert.equal(item.children[2].textContent, index ? 'Legacy' : '<literal>');
    assert.ok(item.children.every((child) => !child.textContent.includes('[object Object]')));
  }
  context.renderExecutionTraceList(list, { tools: [{ label: 'Old', at: null }, 'Older'], totalCount: 2 });
  assert.ok(list.children.every((item) => item.children.length === 2), 'no empty historical time column');
});

test('stream snapshots survive reload, retain old strings and isolate member/session/turn with bounded storage', () => {
  const storage = new Map();
  const state = { member: { memberId: 'owner' }, activeSessionId: 'session', sessionStreams: new Map() };
  const warnings = [];
  const context = vm.createContext({ state, console: { warn: (...args) => warnings.push(args) },
    localStorage: { getItem: (key) => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    computeMessagesRenderSignature: JSON.stringify,
  });
  vm.runInContext(helpers, context);
  vm.runInContext(app.slice(app.indexOf('  function applyActiveStreamSnapshot('),
    app.indexOf('  let liveTurnTimerInterval')), context);
  vm.runInContext(app.slice(app.indexOf('  function upsertSessionStream('),
    app.indexOf('  const SESSION_READ_STORAGE_KEY')), context);
  const original = { ordinal: 1, revision: 1, label: 'Recorded', at: 1234, status: 'running' };
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'turn',
    ...context.appendExecutionStep(s, 'Recorded', { traceRevision: 1, totalCount: 1, step: original }) }), 'turn');
  state.sessionStreams.clear();
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'turn',
    ...context.restoreExecutionTrace(s, { traceRevision: 2, totalCount: 1,
      tools: [{ ...original, revision: 2, status: 'success', durationMs: 15 }] }) }), 'turn');
  assert.deepEqual(Array.from(state.streamingTools, (step) => step.at), [1234]);
  assert.equal(state.streamingToolTotalCount, 1);
  assert.equal(state.streamingTools[0].label, 'Recorded');
  assert.equal(state.streamingTools[0].durationMs, 15);
  context.upsertSessionStream('legacy', () => ({ turnId: 'old', tools: ['Old'] }));
  const legacy = state.sessionStreams.get('legacy');
  context.upsertSessionStream('legacy', (s) => ({ ...s,
    ...context.restoreExecutionTrace(s, { tools: ['Old'] }) }), 'old');
  assert.equal(state.sessionStreams.get('legacy'), legacy, 'unchanged legacy snapshots retain stream identity');
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'other'), null);
  assert.equal(context.restoreExecutionTraceSnapshot('other', 'turn'), null);
  state.member.memberId = 'viewer';
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'turn'), null);
  state.member.memberId = 'owner';
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'next' }), 'next');
  assert.equal(state.streamingToolTotalCount, 0);
  storage.set(context.executionTraceStorageKey(), JSON.stringify([['legacy', { turnId: 'old', tools: ['Old'] }]]));
  assert.equal(context.restoreExecutionTraceSnapshot('legacy', 'old').tools[0].at, null);
  for (let i = 0; i < 85; i++) context.persistExecutionTraceSnapshot(String(i), {
    turnId: 'turn', tools: [{ label: 'Recorded', at: i }], totalCount: 1,
  });
  assert.equal(JSON.parse(storage.get(context.executionTraceStorageKey())).length, 80);
  context.persistExecutionTraceSnapshot('84', null);
  assert.equal(context.restoreExecutionTraceSnapshot('84', 'turn'), null);
  storage.set(context.executionTraceStorageKey(), 'invalid json');
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'turn'), null);
  assert.equal(warnings.length, 1, 'storage failures are surfaced');
});

test('trace rendering reverses without mutating history and uses explicit absolute number/text columns', () => {
  const { context, list } = traceFixture();
  for (const [length, totalCount] of [[0, 0], [1, 1], [12, 12], [80, 140], [999, 999], [2, 0]]) {
    const tools = Object.freeze(Array.from({ length }, (_, i) => `Step ${i + 1} <literal>`));
    context.renderExecutionTraceList(list, { tools, totalCount });
    const total = Math.max(length, totalCount);
    assert.equal(list.children.length, length);
    assert.equal(list.reversed, true);
    assert.equal(list.start, total);
    assert.equal(list.attributes.role, 'list');
    assert.equal(list.scrollTop, 0);
    for (const [index, item] of list.children.entries()) {
      assert.equal(item.tagName, 'li');
      assert.equal(item.value, total - index);
      assert.equal(item.children.length, 2);
      const [number, text] = item.children;
      assert.equal(number.tagName, 'span');
      assert.equal(number.className, 'trace-step-num');
      assert.equal(number.textContent, `${total - index}.`);
      assert.equal(number.attributes['aria-hidden'], 'true');
      assert.equal(text.className, 'trace-step-text');
      assert.equal(text.textContent, tools[length - 1 - index]);
    }
  }
});

test('trace snapshots renumber unchanged labels while preserving the reader scroll position', () => {
  const { context, list } = traceFixture();
  const tools = ['Repeated', 'Repeated'];
  context.renderExecutionTraceList(list, { tools, totalCount: 99 });
  const first = list.children[0];
  list.scrollTop = 50;
  context.renderExecutionTraceList(list, { tools: tools.slice(), totalCount: 99 });
  assert.equal(list.children[0], first);
  assert.equal(list.scrollTop, 50, 'unchanged snapshots preserve the reading position');
  context.renderExecutionTraceList(list, { tools, totalCount: 100 });
  assert.notEqual(list.children[0], first);
  assert.equal(list.children[0].children[0].textContent, '100.');
  assert.equal(list.children[1].children[0].textContent, '99.');
  assert.equal(list.scrollTop, 50, 'new steps do not pull the reader back to the top');
});

test('completed trace retention is bounded, session-scoped, opt-in and copies observed history', () => {
  const state = { activeSessionId: 'active', sessionStreams: new Map(), completedExecutionTraces: new Map(),
    retiredTraceTurns: new Set() };
  let applied = 0;
  const context = vm.createContext({ state, localStorage: { getItem() { return null; }, setItem() {} },
    applyActiveStreamSnapshot() { applied++; } });
  vm.runInContext(helpers, context);
  vm.runInContext(app.slice(app.indexOf('  function retireTraceTurn('),
    app.indexOf('  function handleHubEvent(')), context);
  const stream = { turnId: 'same-turn', tools: ['First', 'Last'], totalCount: 100 };
  for (const sessionId of ['active', 'background']) {
    state.sessionStreams.set(sessionId, stream);
    context.clearSessionStream(sessionId, { preserveTrace: true });
    const trace = state.completedExecutionTraces.get(JSON.stringify([sessionId, stream.turnId]));
    assert.equal(trace.totalCount, 100);
    assert.deepEqual(Array.from(trace.tools), stream.tools);
    assert.notEqual(trace.tools, stream.tools);
  }
  assert.equal(state.completedExecutionTraces.size, 2);
  state.sessionStreams.set('disconnected', { turnId: 'late', traceRevision: 1, totalCount: 1,
    tools: [{ ordinal: 1, revision: 1, status: 'running', label: 'read' }] });
  context.clearSessionStream('disconnected', { preserveTrace: true, expectedTurnId: 'late' });
  const key = JSON.stringify(['disconnected', 'late']);
  assert.equal(state.completedExecutionTraces.get(key).tools[0].status, 'unknown');
  assert.ok(state.retiredTraceTurns.has(key));
  assert.equal(applied, 1);
  state.sessionStreams.set('discarded', stream);
  context.clearSessionStream('discarded');
  context.clearSessionStream('missing', { preserveTrace: true });
  assert.equal(state.completedExecutionTraces.size, 3);
  for (let i = 0; i < 85; i++) {
    state.sessionStreams.set('active', { ...stream, turnId: String(i) });
    context.clearSessionStream('active', { preserveTrace: true });
  }
  assert.equal(state.completedExecutionTraces.size, 80);
  assert.equal(state.completedExecutionTraces.values().next().value.turnId, '5');
});

function versionFixture() {
  const listeners = {};
  const nodes = Object.fromEntries(['banner', 'refresh', 'dismiss'].map((key) => [key, {
    hidden: true, events: {}, classList: {
      add() { nodes[key].hidden = true; }, remove() { nodes[key].hidden = false; },
    }, addEventListener(name, callback) { this.events[name] = callback; },
  }]));
  let now = 0, remote = 'current', requests = 0, interval, replaced, pending;
  const doc = (version) => ({
    querySelector: () => version ? { getAttribute: () => '/app.js?v=' + version } : null,
  });
  const document = { ...doc('current'), visibilityState: 'visible',
    getElementById: (id) => nodes[id.split('-').at(-1)],
    addEventListener: (name, callback) => { listeners[name] = callback; },
  };
  const context = vm.createContext({
    document, URL, AbortSignal,
    window: { location: { origin: 'https://hub.example.test', href: 'https://hub.example.test/embed?site=alpha#chat',
      replace: (url) => { replaced = url; } } },
    Date: { now: () => now },
    DOMParser: class { parseFromString(text) { return doc(text); } },
    setInterval(callback, ms) { interval = { callback, ms }; },
    fetch: async (url, options) => {
      requests++;
      assert.equal(url, '/');
      assert.equal(options.cache, 'no-store');
      if (remote === 'error') throw new TypeError('offline');
      if (pending) await pending;
      return { ok: remote !== 'http-error', text: async () => remote };
    },
  });
  vm.runInContext(helpers, context);
  context.startFrontendVersionChecks();
  return { nodes, document, listeners, interval,
    advance(ms = 120000) { now += ms; },
    remote(value) { remote = value; }, pending(value) { pending = value; },
    get requests() { return requests; }, get replaced() { return replaced; },
  };
}

test('deployment checks debounce foreground/interval requests, dismiss per version and refresh without cached navigation', async () => {
  const f = versionFixture();
  assert.equal(f.interval.ms, 120000);
  await f.listeners.visibilitychange();
  assert.equal(f.nodes.banner.hidden, true);
  f.remote('new');
  await f.interval.callback();
  assert.equal(f.requests, 1, 'debounced');
  f.advance();
  await f.interval.callback();
  assert.equal(f.nodes.banner.hidden, false);
  f.nodes.dismiss.events.click();
  f.advance();
  await f.interval.callback();
  assert.equal(f.nodes.banner.hidden, true, 'same dismissed fingerprint stays quiet');
  f.remote('newer');
  f.advance();
  await f.listeners.visibilitychange();
  assert.equal(f.nodes.banner.hidden, false);
  f.nodes.refresh.events.click();
  const target = new URL(f.replaced);
  assert.ok(target.searchParams.has('_hub_refresh'));
  assert.equal(target.searchParams.get('site'), 'alpha');
  assert.equal(target.pathname, '/embed');
  assert.equal(target.hash, '#chat');
});

test('deployment discovery is silent for hidden pages, offline errors, failed responses and missing app fingerprints', async () => {
  const f = versionFixture();
  f.document.visibilityState = 'hidden';
  await f.listeners.visibilitychange();
  assert.equal(f.requests, 0);
  f.document.visibilityState = 'visible';
  for (const remote of ['error', 'http-error', '']) {
    f.remote(remote);
    f.advance();
    await f.interval.callback();
    assert.equal(f.nodes.banner.hidden, true);
  }
  f.remote('new');
  let resolve;
  f.pending(new Promise((done) => { resolve = done; }));
  f.advance();
  const request = f.interval.callback();
  f.advance();
  await f.listeners.visibilitychange();
  assert.equal(f.requests, 4, 'only one request in flight');
  resolve();
  await request;
  assert.equal(f.nodes.banner.hidden, false, 'recovers after errors');
});

test('completed execution traces attach to owning turn and skip unanchored orphans instead of duplicating under live stream', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const messages = [
    { role: 'user', turnId: 'turn-1', content: 'First prompt' },
    { role: 'assistant', turnId: 'turn-1', content: 'First reply' },
    { role: 'user', turnId: 'turn-2', content: 'Second prompt' },
    { _liveTurnAnchor: { stream: { turnId: 'turn-2' } } },
  ];
  const traces = [
    { sessionId: 's1', turnId: 'turn-1', tools: ['A', 'B'], totalCount: 2 },
    { sessionId: 's1', turnId: 'orphan-turn', tools: ['X', 'Y'], totalCount: 24 },
  ];
  const attached = context.attachCompletedExecutionTraces(messages, traces);
  assert.equal(attached.length, 5, 'orphan completed trace must not append below active live stream');
  assert.equal(attached[2]._completedExecutionTrace.turnId, 'turn-1');
  assert.equal(attached[4]._liveTurnAnchor.stream.turnId, 'turn-2');
});

test('identified trace merge preserves known step timestamps across untimed updates and late arrivals without borrowing or fabricating', async () => {
  const { ToolTrace } = await import('../../adapters/shared/tool-trace.mjs');
  const { context } = traceFixture();

  // 1. Unit-level merge invariants: equal/newer untimed update & late lower-revision timed update
  const t1 = Date.parse('2026-12-14T08:00:01.000Z');
  const t2 = Date.parse('2026-12-14T08:00:05.000Z');
  let stream = context.appendExecutionStep({ tools: [] }, 'read', {
    traceRevision: 1, totalCount: 1,
    step: { ordinal: 1, revision: 1, label: 'read', status: 'running', at: t1 },
  });
  // Same-named second call without timestamp must NOT borrow ordinal 1's timestamp
  stream = context.appendExecutionStep(stream, 'read', {
    traceRevision: 2, totalCount: 2,
    step: { ordinal: 2, revision: 2, label: 'read', status: 'running', at: null },
  });
  // Equal-revision replay and newer-revision settlement omitting `at` must keep ordinal 1's known `at`
  stream = context.restoreExecutionTrace(stream, {
    traceRevision: 3, totalCount: 2,
    tools: [
      { ordinal: 1, revision: 1, label: 'read', status: 'running', at: null },
      { ordinal: 1, revision: 3, label: 'read', status: 'success', durationMs: 400, at: null },
      { ordinal: 2, revision: 2, label: 'read', status: 'running', at: null },
    ],
  });
  assert.equal(stream.tools[0].at, t1, 'newer untimed revision keeps same-ordinal known timestamp');
  assert.equal(stream.tools[0].status, 'success');
  assert.equal(stream.tools[0].durationMs, 400);
  assert.equal(stream.tools[1].at, null, 'same-named distinct ordinal never borrows timestamp');

  // Higher-revision untimed settlement followed by late lower-revision timed start recovers `at` without rolling back status
  stream = context.restoreExecutionTrace(stream, {
    traceRevision: 5, totalCount: 3,
    tools: [{ ordinal: 3, revision: 5, label: 'grep', status: 'failed', at: null }],
  });
  assert.equal(stream.tools[2].at, null);
  stream = context.appendExecutionStep(stream, 'grep', {
    traceRevision: 4, totalCount: 3,
    step: { ordinal: 3, revision: 4, label: 'grep', status: 'running', at: t2 },
  });
  assert.equal(stream.tools[2].at, t2, 'late lower-revision event supplies missing timestamp for same ordinal');
  assert.equal(stream.tools[2].status, 'failed', 'late event must not roll back settled outcome');
  assert.equal(stream.tools[2].revision, 5, 'late event must not roll back revision');

  // 2. Dual-adapter (DSH epoch-ms + Copilot ISO-string) synthetic live -> snapshot -> reconnect across 106 steps & 3 chat modes
  const adapters = [
    { name: 'dsh', formatAt: (ms) => ms },
    { name: 'copilot', formatAt: (ms) => new Date(ms).toISOString() },
  ];
  for (const adapter of adapters) {
    const trace = new ToolTrace();
    const baseMs = Date.parse('2026-12-14T09:00:00.000Z');
    const expectedAt = new Map();
    let modeStream = { tools: [] };
    for (let i = 1; i <= 106; i++) {
      const timed = i % 10 !== 0; // mixed timed + genuinely untimed rows
      const startMs = baseMs + i * 1000;
      const step = trace.record({
        id: `${adapter.name}-call-${i}`,
        phase: 'start',
        name: i % 2 === 0 ? 'read' : 'grep',
        ...(timed ? { at: adapter.formatAt(startMs) } : {}),
      });
      expectedAt.set(i, timed ? startMs : null);
      if (i <= 90) {
        modeStream = context.appendExecutionStep(modeStream, step.label, { ...trace.summary(), step });
      }
      if (i % 3 === 0) {
        const done = trace.record({
          id: `${adapter.name}-call-${i}`,
          phase: 'finish',
          success: true,
          ...(timed ? { at: adapter.formatAt(startMs + 250) } : {}),
        });
        if (i <= 90 && done) {
          modeStream = context.appendExecutionStep(modeStream, done.label, { ...trace.summary(), step: done });
        }
      }
    }
    // Reconnect snapshot delivers the latest 80 steps (ordinals 27..106)
    const snap = trace.snapshot();
    assert.equal(snap.totalCount, 106);
    assert.equal(snap.tools.length, 80);
    // Simulate a partial/untimed revision update on already-known ordinal 90 alongside fresh steps 91..106
    const degradedSnap = {
      ...snap,
      tools: snap.tools.map((row) => (row.ordinal === 90 ? { ...row, at: null } : row)),
    };
    const merged = context.restoreExecutionTrace(modeStream, degradedSnap);
    assert.equal(merged.totalCount, 106);
    assert.equal(merged.tools.length, 80);
    assert.equal(merged.tools[0].ordinal, 27);
    assert.equal(merged.tools.at(-1).ordinal, 106);
    for (const row of merged.tools) {
      assert.equal(row.at, expectedAt.get(row.ordinal),
        `${adapter.name} ordinal ${row.ordinal} must preserve real timestamp or stay null`);
    }
  }
});
