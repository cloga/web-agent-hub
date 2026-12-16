import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.events = {};
    this.attributes = {};
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.title = '';
    this.type = '';
    this.disabled = false;
    this.focused = false;
    this.classList = new FakeClassList();
  }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, fn) {
    if (!this.events[name]) this.events[name] = [];
    this.events[name].push(fn);
  }
  emit(name, event = {}) {
    for (const fn of this.events[name] || []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...event });
  }
  focus() { this.focused = true; }
}

const all = (root) => [root, ...root.children.flatMap(all)];

function createFixture(overrides = {}) {
  const source = fs.readFileSync(new URL('../../web/mcp-settings.js', import.meta.url), 'utf8');
  const timers = [];
  let nextTimerId = 1;
  const docEvents = {};
  const els = {
    mcpNoticeBar: new FakeElement('div'),
    mcpSettingsModal: new FakeElement('div'),
    mcpSettingsHostBadge: new FakeElement('span'),
    mcpSettingsClose: new FakeElement('button'),
    mcpSettingsRefreshBtn: new FakeElement('button'),
    mcpSettingsList: new FakeElement('div'),
    mcpSettingsError: new FakeElement('p'),
    mcpSettingsHint: new FakeElement('p'),
  };
  els.mcpNoticeBar.classList.add('hidden');
  els.mcpSettingsModal.classList.add('hidden');

  const state = {
    activeSessionId: 'sess-1',
    selectedHostId: 'host-1',
    hosts: [{ hostId: 'host-1', displayName: 'Dev PC', online: true }],
    sessions: [{ sessionId: 'sess-1', hostId: 'host-1', title: 'Direct chat' }],
    messages: [{ role: 'user', content: 'Check calendar' }],
    lastMessagesRenderKey: 'stale-key',
    mcpStatusBySession: new Map(),
    mcpDismissedBySession: new Map(),
    mcpConnectedAutoClearTimers: new Map(),
    mcpPendingOAuthLaunch: new Map(),
    mcpLoopbackDraftByKey: new Map(),
    mcpLoopbackErrorByKey: new Map(),
    mcpSettingsModalOpen: false,
    mcpSettingsLoading: false,
    mcpSettingsError: '',
    mcpSettingsData: null,
    mcpSettingsPendingToggle: new Set(),
    ...overrides.state,
  };

  const calls = { hostCommands: [], api: [], dispatched: [], renders: 0, openedUrls: [] };
  const sandbox = {
    window: {
      open: (url) => { calls.openedUrls.push(url); return {}; },
    },
    document: {
      activeElement: null,
      createElement: (tag) => new FakeElement(tag),
      createElementNS: (_, tag) => new FakeElement(tag),
      addEventListener: (name, fn) => {
        if (!docEvents[name]) docEvents[name] = [];
        docEvents[name].push(fn);
      },
    },
    URL,
    Date,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  assert.equal(typeof sandbox.McpSettingsController, 'function');

  const controller = new sandbox.McpSettingsController({
    state,
    els,
    api: async (route, options) => {
      calls.api.push({ route, options });
      return { ok: true };
    },
    sendHostCommand: async (cmd) => { calls.hostCommands.push(cmd); },
    dispatchTurn: async (opts) => { calls.dispatched.push(opts); },
    getActiveSession: () => state.sessions.find((s) => s.sessionId === state.activeSessionId) || null,
    isRoomSession: (sess) => Boolean(sess && sess.kind === 'room'),
    hostTooltip: (h) => `${h.displayName} (${h.hostId})`,
    computeMessagesRenderSignature: (val) => JSON.stringify(val),
    renderMessages: () => { calls.renders += 1; },
  });

  return { controller, state, els, calls, timers, docEvents };
}

test('validateLoopbackCallbackInput rejects non-loopback or malformed URLs and accepts localhost/127.0.0.1 callbacks', () => {
  const { controller } = createFixture();
  assert.equal(controller.validateLoopbackCallbackInput('').ok, false);
  assert.equal(controller.validateLoopbackCallbackInput('https://evil.example.com/cb?code=1').ok, false);
  assert.equal(controller.validateLoopbackCallbackInput('http://user:pass@127.0.0.1:4321/cb').ok, false);
  assert.equal(controller.validateLoopbackCallbackInput('http://127.0.0.1/cb').ok, false);
  const ok = controller.validateLoopbackCallbackInput('http://127.0.0.1:49152/callback?code=abc');
  assert.equal(ok.ok, true);
  assert.equal(ok.url, 'http://127.0.0.1:49152/callback?code=abc');
});

test('handleMcpStatusEvent renders non-blocking notice bar, blocking inline card, and auto-clears after connected', () => {
  const { controller, state, els, calls, timers } = createFixture();
  controller.handleMcpStatusEvent('sess-1', {
    serverId: 'workiq',
    displayName: 'Work IQ',
    status: 'auth_required',
    blocking: false,
    error: 'Token expired',
  }, 'host-1');

  assert.equal(els.mcpNoticeBar.classList.contains('hidden'), false);
  assert.ok(all(els.mcpNoticeBar).some((el) => el.textContent.includes('Work IQ')));

  controller.handleMcpStatusEvent('sess-1', {
    serverId: 'workiq',
    displayName: 'Work IQ',
    status: 'auth_required',
    blocking: true,
    error: 'Token expired',
  }, 'host-1');
  assert.equal(els.mcpNoticeBar.classList.contains('hidden'), true);
  assert.ok(calls.renders >= 1);

  const inlineHost = new FakeElement('div');
  controller.renderMcpInlineCardsTo(inlineHost);
  assert.ok(all(inlineHost).some((el) => el.textContent.includes('Work IQ needs you to sign in again')));

  controller.handleMcpStatusEvent('sess-1', {
    serverId: 'workiq',
    status: 'connected',
    blocking: false,
  }, 'host-1');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 10000);
  timers[0].fn();
  const entry = state.mcpStatusBySession.get('sess-1')?.get('workiq');
  assert.equal(entry?.inlinePromoted, false);
  assert.equal(entry?.blocking, false);
  assert.equal(els.mcpNoticeBar.classList.contains('hidden'), true);
});

test('modal lifecycle opens, refreshes mcp.list, renders mcp.servers, toggles server, and closes on Escape', async () => {
  const { controller, state, els, calls, docEvents } = createFixture();
  controller.bindModalEvents();
  const opener = new FakeElement('button');
  controller.openMcpSettingsModal(opener);
  assert.equal(state.mcpSettingsModalOpen, true);
  assert.equal(els.mcpSettingsModal.classList.contains('hidden'), false);
  assert.equal(els.mcpSettingsHostBadge.textContent, 'Dev PC');
  assert.equal(calls.hostCommands.length, 1);
  assert.equal(calls.hostCommands[0].type, 'mcp.list');

  controller.handleMcpServersEvent('sess-1', {
    servers: [
      { serverId: 'workiq', displayName: 'Work IQ', enabled: true, status: 'auth_required', error: 'Sign in required' },
      { serverId: 'github', displayName: 'GitHub', enabled: true, status: 'connected' },
    ],
  }, 'host-1');
  assert.equal(state.mcpSettingsLoading, false);
  assert.ok(all(els.mcpSettingsList).some((el) => el.textContent === 'Work IQ'));
  assert.equal(state.mcpStatusBySession.get('sess-1')?.has('workiq'), true);

  await controller.toggleMcpServer('github', false);
  assert.equal(calls.api.length, 1);
  assert.equal(calls.api[0].route, '/api/sessions/sess-1/mcp/toggle');
  assert.deepEqual(JSON.parse(calls.api[0].options.body), { serverId: 'github', enabled: false, hostId: 'host-1' });

  for (const fn of docEvents.keydown || []) fn({ key: 'Escape', preventDefault() {} });
  assert.equal(state.mcpSettingsModalOpen, false);
  assert.equal(els.mcpSettingsModal.classList.contains('hidden'), true);
  assert.equal(opener.focused, true);
});
