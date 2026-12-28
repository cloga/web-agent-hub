import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const jsSrc = fs.readFileSync(path.join(root, 'web', 'human-decisions-ui.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(root, 'web', 'human-decisions-ui.css'), 'utf8');
const stylesCss = fs.readFileSync(path.join(root, 'web', 'styles.css'), 'utf8');

function createMockElement(tagName, id = '') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: String(tagName).toUpperCase(),
    id,
    textContent: '',
    disabled: false,
    type: '',
    parentNode: null,
    childNodes: children,
    get firstChild() {
      return children[0] || null;
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add(...tokens) {
        for (const t of tokens) if (t) classes.add(t);
      },
      remove(...tokens) {
        for (const t of tokens) classes.delete(t);
      },
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) { classes.delete(token); return false; }
          classes.add(token);
          return true;
        }
        if (force) classes.add(token);
        else classes.delete(token);
        return Boolean(force);
      },
      contains(token) {
        return classes.has(token);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name === 'id') el.id = String(value);
      if (name === 'class') el.className = String(value);
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
    click() {
      el.dispatchEvent({ type: 'click', target: el });
    },
    findAll(predicate) {
      const out = [];
      function walk(node) {
        if (predicate(node)) out.push(node);
        for (const child of node.childNodes) walk(child);
      }
      walk(el);
      return out;
    },
  };
  return el;
}

function createHarness(fetchImpl, { appVisible = true } = {}) {
  const byId = new Map();
  const appView = createMockElement('div', 'app-view');
  if (!appVisible) appView.classList.add('hidden');
  byId.set('app-view', appView);

  const btn = createMockElement('button', 'human-decisions-btn');
  btn.className = 'topbar-icon-btn';
  byId.set('human-decisions-btn', btn);

  const badge = createMockElement('span', 'human-decisions-badge');
  badge.className = 'sm-topbar-badge hd-topbar-badge hidden';
  badge.textContent = '0';
  byId.set('human-decisions-badge', badge);

  const body = createMockElement('body');
  const docListeners = new Map();
  const dispatchedWindowEvents = [];
  const sidebarSessionClicks = [];

  const documentObj = {
    readyState: 'complete',
    visibilityState: 'visible',
    body,
    getElementById(id) {
      return byId.get(id) || body.findAll((n) => n.id === id)[0] || null;
    },
    createElement(tag) {
      return createMockElement(tag);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    },
    querySelector(selector) {
      const m = selector.match(/^\[data-session-id="(.+)"\]$/);
      if (m) {
        return {
          click() {
            sidebarSessionClicks.push(m[1]);
          },
        };
      }
      return null;
    },
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const intervals = [];
  const timeouts = [];
  const windowObj = {
    fetch: fetchImpl,
    CustomEvent: MockCustomEvent,
    dispatchEvent(event) {
      dispatchedWindowEvents.push(event);
    },
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    setInterval(fn, ms) {
      const id = intervals.length + 1;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      const item = intervals.find((x) => x.id === id);
      if (item) item.cleared = true;
    },
    setTimeout(fn, ms) {
      const id = timeouts.length + 1;
      timeouts.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const item = timeouts.find((x) => x.id === id);
      if (item) item.cleared = true;
    },
    Promise,
    Date,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    encodeURIComponent,
  });

  vm.runInContext(jsSrc, context, { filename: 'web/human-decisions-ui.js' });

  return {
    api: context.window.HumanDecisionsUi,
    btn,
    badge,
    body,
    documentObj,
    dispatchedWindowEvents,
    sidebarSessionClicks,
    intervals,
  };
}

test('web/index.html loads human-decisions-ui assets cleanly without ?v=, removes Today Digest trigger, and includes topbar elements', () => {
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/human-decisions-ui\.css"\s*\/>/);
  assert.match(html, /<script\s+src="\/human-decisions-ui\.js"\s+defer><\/script>/);
  assert.doesNotMatch(html, /human-decisions-ui\.(?:css|js)\?v=/);
  assert.match(html, /id="human-decisions-btn"/);
  assert.match(html, /id="human-decisions-badge"/);
  assert.doesNotMatch(html, /id="today-digest-open"/);
  assert.doesNotMatch(html, /\/today-view\.(?:js|css)/);
});

test('web/human-decisions-ui.js has zero HTML sinks and CSS tokens are all defined in :root', () => {
  assert.doesNotMatch(jsSrc, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.doesNotMatch(jsSrc, /\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i);

  const definedVars = new Set();
  for (const m of stylesCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedVars.add(m[1]);
  }
  for (const m of cssSrc.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,|\))/g)) {
    assert.ok(definedVars.has(m[1]), `Undefined CSS token ${m[1]} in web/human-decisions-ui.css`);
  }
});

test('HumanDecisionsUi renders pending badge, opens drawer, jumps to session, and resolves/dismisses via POST', async () => {
  const requests = [];
  const sampleDecisions = [
    {
      decisionId: 'dec_1',
      title: 'Approve L3 PR merge',
      summary: 'Protected path changed in PR #123.',
      category: 'l3_merge',
      sourceSessionId: 's_origin_1',
      sourceSessionTitle: 'Release Coordinator',
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/123',
      prNumber: 123,
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      options: [
        { id: 'approve', label: '批准合并', style: 'primary' },
        { id: 'reject', label: '退回修改', style: 'danger' },
      ],
      status: 'pending',
    },
    {
      decisionId: 'dec_2',
      title: 'Unsafe URL check',
      summary: 'Should not render javascript: link.',
      sourceSessionId: 's_origin_2',
      prUrl: 'javascript:alert(1)',
      prNumber: 999,
      options: [{ id: 'ok', label: '确认', style: 'primary' }],
      status: 'pending',
    },
  ];

  const fetchMock = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        async json() {
          return { ok: true, pendingCount: 2, decisions: sampleDecisions };
        },
      };
    }
    if (url === '/api/decisions/dec_1/resolve') {
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            writeBackOk: true,
            decision: { ...sampleDecisions[0], status: 'resolved', chosenOption: { id: 'approve', label: '批准合并', style: 'primary' } },
          };
        },
      };
    }
    if (url === '/api/decisions/dec_2/resolve') {
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            writeBackOk: true,
            decision: { ...sampleDecisions[1], status: 'dismissed', chosenOption: null },
          };
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const h = createHarness(fetchMock);
  await h.api.refresh();

  assert.equal(h.badge.textContent, '2');
  assert.equal(h.badge.classList.contains('hidden'), false);
  assert.equal(h.btn.classList.contains('has-pending'), true);

  h.api.open();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().open, true);

  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  assert.ok(backdrop, 'drawer backdrop should be appended to document.body');
  assert.equal(backdrop.classList.contains('hidden'), false);

  const prLinks = backdrop.findAll((n) => n.tagName === 'A');
  assert.equal(prLinks.length, 1, 'only safe https:// PR URL should render as anchor');
  assert.equal(prLinks[0].textContent, 'PR #123');
  assert.equal(prLinks[0].getAttribute('rel'), 'noopener noreferrer');

  const shaChips = backdrop.findAll((n) => n.classList.contains('hd-chip-sha'));
  assert.equal(shaChips.length, 1);
  assert.equal(shaChips[0].textContent, 'abcdef12');

  const approveBtn = backdrop.findAll((n) => n.getAttribute('data-option-id') === 'approve')[0];
  assert.ok(approveBtn, 'approve option button should be rendered');
  approveBtn.click();
  await new Promise((r) => setImmediate(r));

  const resolveReq = requests.find((r) => r.url === '/api/decisions/dec_1/resolve');
  assert.ok(resolveReq, 'POST /api/decisions/dec_1/resolve should be called');
  assert.equal(resolveReq.method, 'POST');
  assert.deepEqual(resolveReq.body, { optionId: 'approve', note: '', action: 'resolve' });
  assert.equal(h.badge.textContent, '1');
  assert.equal(h.api.getState().pendingCount, 1);

  const dismissBtn = backdrop.findAll((n) => n.getAttribute('data-action') === 'dismiss')[0];
  assert.ok(dismissBtn, 'dismiss button should be rendered for remaining pending card');
  dismissBtn.click();
  await new Promise((r) => setImmediate(r));

  const dismissReq = requests.find((r) => r.url === '/api/decisions/dec_2/resolve');
  assert.ok(dismissReq);
  assert.deepEqual(dismissReq.body, { optionId: null, note: '', action: 'dismiss' });
  assert.equal(h.badge.classList.contains('hidden'), true);
  assert.equal(h.btn.classList.contains('has-pending'), false);

  // Switch to resolved tab and test source session jump
  const tabs = backdrop.findAll((n) => n.classList.contains('hd-tab'));
  tabs[1].click();
  const jumpBtn = backdrop.findAll((n) => n.classList.contains('hd-chip-btn'))[0];
  assert.ok(jumpBtn, 'source session jump button should be present');
  jumpBtn.click();
  assert.equal(h.dispatchedWindowEvents.length, 1);
  assert.equal(h.dispatchedWindowEvents[0].type, 'wah:select-session');
  assert.equal(h.dispatchedWindowEvents[0].detail.sessionId, 's_origin_1');
  assert.deepEqual(h.sidebarSessionClicks, ['s_origin_1']);
  assert.equal(h.api.getState().open, false);

  // Reopen and close via Escape
  h.api.open();
  assert.equal(h.api.getState().open, true);
  h.documentObj.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(h.api.getState().open, false);
});

test('HumanDecisionsUi caps badge text at 99+ when pendingCount > 99', async () => {
  const h = createHarness(async () => ({
    ok: true,
    async json() {
      return { ok: true, pendingCount: 142, decisions: [] };
    },
  }));
  await h.api.refresh();
  assert.equal(h.badge.textContent, '99+');
  assert.equal(h.badge.classList.contains('hidden'), false);
});
