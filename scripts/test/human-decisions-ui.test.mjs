import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const filterJsSrc = fs.readFileSync(path.join(root, 'web', 'human-decisions-filters.js'), 'utf8');
const woJsSrc = fs.readFileSync(path.join(root, 'web', 'human-decisions-workorders.js'), 'utf8');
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
    value: '',
    placeholder: '',
    rows: 0,
    maxLength: 0,
    disabled: false,
    type: '',
    parentNode: null,
    childNodes: children,
    hasAttribute(name) { return attrs.has(name); },
    focus() {},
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
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    encodeURIComponent,
  });

  vm.runInContext(filterJsSrc, context, { filename: 'web/human-decisions-filters.js' });
  vm.runInContext(woJsSrc, context, { filename: 'web/human-decisions-workorders.js' });
  vm.runInContext(jsSrc, context, { filename: 'web/human-decisions-ui.js' });

  return {
    api: context.window.HumanDecisionsUi,
    woApi: context.window.HumanDecisionsWorkOrders,
    filterApi: context.window.HumanDecisionsFilters,
    btn,
    badge,
    body,
    documentObj,
    windowObj,
    dispatchedWindowEvents,
    sidebarSessionClicks,
    intervals,
  };
}

test('web/index.html loads human-decisions-ui assets cleanly without ?v=, removes Today Digest trigger, and includes topbar elements', () => {
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/human-decisions-ui\.css"\s*\/>/);
  assert.match(html, /<script\s+src="\/human-decisions-workorders\.js"\s+defer><\/script>\s*<script\s+src="\/human-decisions-ui\.js"\s+defer><\/script>/);
  assert.doesNotMatch(html, /human-decisions-(?:ui|workorders|filters)\.(?:css|js)\?v=/);
  assert.match(html, /<script\s+src="\/human-decisions-filters\.js"\s+defer><\/script>/);
  assert.match(html, /id="human-decisions-btn"/);
  assert.match(html, /id="human-decisions-badge"/);
  assert.doesNotMatch(html, /id="today-digest-open"/);
  assert.doesNotMatch(html, /\/today-view\.(?:js|css)/);
});

test('web/human-decisions-ui.js has zero HTML sinks and CSS tokens are all defined in :root', () => {
  for (const src of [jsSrc, woJsSrc, filterJsSrc]) {
    assert.doesNotMatch(src, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    assert.doesNotMatch(src, /\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i);
  }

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

test('HumanDecisionsUi handles work_order_l3 one-click SHA-bound approval, conflict refresh, and readOnlyActions jump', async () => {
  const requests = [];
  const fullSha = '1234567890abcdef1234567890abcdef12345678';
  let currentDecisions = [
    {
      decisionId: 'wo_dec_1',
      title: 'L3 Merge Approval for PR #1102',
      summary: 'Protected path touched; requires SHA-bound owner approval.',
      category: 'l3_merge',
      sourceSessionId: 's_chief_room',
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/1102',
      prNumber: 1102,
      headSha: fullSha,
      status: 'pending',
      options: [
        { id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' },
        { id: 'rework', label: '退回修改', style: 'danger' },
      ],
      actionTarget: {
        kind: 'work_order_l3',
        workOrderId: 'wo_42',
        roomId: 'room_chief_1',
        headSha: fullSha,
        expectedUpdatedAt: '2026-12-28T14:00:00.000Z',
        expectedDecisionVersion: 3,
      },
    },
    {
      decisionId: 'ro_dec_1',
      title: 'Read-only derived decision',
      summary: 'Needs interactive handling inside source session.',
      category: 'host_action',
      sourceSessionId: 's_readonly_origin',
      status: 'pending',
      readOnlyActions: true,
      options: [{ id: 'confirm', label: '确认', style: 'primary' }],
    },
  ];

  let nextDecisionResponse = { ok: true, status: 200, body: { ok: true } };

  const fetchMock = async (url, init = {}) => {
    const req = { url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    requests.push(req);
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        async json() {
          const pendingCount = currentDecisions.filter((d) => d.status === 'pending').length;
          return { ok: true, pendingCount, decisions: currentDecisions };
        },
      };
    }
    if (url === '/api/super-master/work-orders/wo_42/decision') {
      const resp = nextDecisionResponse;
      if (resp.ok) {
        currentDecisions = currentDecisions.map((d) => (
          d.decisionId === 'wo_dec_1' ? { ...d, status: 'resolved', chosenOption: { id: 'approve', label: '批准合并 (绑定 SHA)' } } : d
        ));
      }
      return {
        ok: resp.ok,
        status: resp.status,
        async json() {
          return resp.body;
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const h = createHarness(fetchMock);
  h.api.open();
  await new Promise((r) => setImmediate(r));

  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const woCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_dec_1')[0];
  assert.ok(woCard, 'work_order_l3 card should be rendered');

  const woApproveBtn = woCard.findAll((n) => n.getAttribute('data-option-id') === 'approve')[0];
  const woReworkBtn = woCard.findAll((n) => n.getAttribute('data-option-id') === 'rework')[0];
  const woJumpBtn = woCard.findAll((n) => n.getAttribute('data-action') === 'jump-session')[0];
  const woDismissBtns = woCard.findAll((n) => n.getAttribute('data-action') === 'dismiss');
  assert.ok(woApproveBtn, 'approve button should be rendered');
  assert.ok(woReworkBtn, 'rework button should be rendered');
  assert.ok(woJumpBtn, 'secondary jump button should be rendered for work_order_l3');
  assert.equal(woJumpBtn.textContent, '前往会话');
  assert.equal(woDismissBtns.length, 0, 'work_order_l3 card must not render standalone dismiss button');

  // Verify HTTP 409 error shows server error and refreshes inbox
  nextDecisionResponse = {
    ok: false,
    status: 409,
    body: { ok: false, error: 'SHA mismatch: PR head has moved' },
  };
  const refreshesBefore409 = requests.filter((r) => r.url === '/api/decisions?status=all').length;
  woReworkBtn.click();
  await new Promise((r) => setImmediate(r));

  const reworkReq = requests.find((r) => r.url === '/api/super-master/work-orders/wo_42/decision');
  assert.ok(reworkReq, 'POST to work-order decision endpoint should be sent');
  assert.equal(reworkReq.method, 'POST');
  assert.equal(reworkReq.body.action, 'reject_rework');
  assert.equal(reworkReq.body.approvedHeadSha, undefined);
  assert.equal(reworkReq.body.roomId, 'room_chief_1');
  assert.equal(reworkReq.body.expectedUpdatedAt, '2026-12-28T14:00:00.000Z');
  assert.equal(reworkReq.body.expectedDecisionVersion, 3);
  assert.equal(reworkReq.body.note, '在待你拍板中退回修改');
  assert.ok(reworkReq.body.note.length > 0, 'reject_rework must include a non-empty note');
  assert.ok(reworkReq.body.idempotencyKey.length <= 80);
  assert.match(reworkReq.body.idempotencyKey, /^[\w-]{8,80}$/);
  assert.match(reworkReq.body.idempotencyKey, /^hd_wo_42_rwk_\d+$/);
  assert.equal(h.api.getState().feedback?.type, 'error');
  assert.equal(h.api.getState().feedback?.text, 'SHA mismatch: PR head has moved');
  assert.ok(
    requests.filter((r) => r.url === '/api/decisions?status=all').length > refreshesBefore409,
    'inbox should refresh after 409 conflict'
  );

  // Verify successful approve posts 40-char SHA and refreshes inbox
  nextDecisionResponse = { ok: true, status: 200, body: { ok: true } };
  const woCardAfter409 = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_dec_1')[0];
  const approveBtnAfter409 = woCardAfter409.findAll((n) => n.getAttribute('data-option-id') === 'approve')[0];
  const refreshesBeforeApprove = requests.filter((r) => r.url === '/api/decisions?status=all').length;
  approveBtnAfter409.click();
  await new Promise((r) => setImmediate(r));

  const decisionPosts = requests.filter((r) => r.url === '/api/super-master/work-orders/wo_42/decision');
  assert.equal(decisionPosts.length, 2);
  const approveReq = decisionPosts[1];
  assert.equal(approveReq.body.roomId, 'room_chief_1');
  assert.equal(approveReq.body.action, 'approve');
  assert.equal(approveReq.body.approvedHeadSha, fullSha);
  assert.equal(approveReq.body.approvedHeadSha.length, 40);
  assert.equal(approveReq.body.expectedUpdatedAt, '2026-12-28T14:00:00.000Z');
  assert.equal(approveReq.body.expectedDecisionVersion, 3);
  assert.ok(approveReq.body.idempotencyKey.length <= 80);
  assert.match(approveReq.body.idempotencyKey, /^[\w-]{8,80}$/);
  assert.match(approveReq.body.idempotencyKey, /^hd_wo_42_app_\d+$/);
  assert.equal(approveReq.body.note, '');
  assert.equal(h.api.getState().feedback?.type, 'success');
  assert.equal(h.api.getState().feedback?.text, '已批准 L3 合并（SHA 校验通过）');
  assert.ok(
    requests.filter((r) => r.url === '/api/decisions?status=all').length > refreshesBeforeApprove,
    'inbox should refresh after approval'
  );
  assert.equal(h.api.getState().pendingCount, 1);

  // Verify readOnlyActions: true item renders 前往会话处理 and jumps to sourceSessionId
  const roCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'ro_dec_1')[0];
  assert.ok(roCard, 'readOnlyActions card should be rendered');
  assert.equal(roCard.findAll((n) => n.getAttribute('data-action') === 'dismiss').length, 0);
  const roGoBtn = roCard.findAll((n) => n.getAttribute('data-action') === 'jump-session')[0];
  assert.ok(roGoBtn, '前往会话处理 button should be rendered');
  assert.equal(roGoBtn.textContent, '前往会话处理');
  roGoBtn.click();
  assert.equal(h.dispatchedWindowEvents.at(-1).type, 'wah:select-session');
  assert.equal(h.dispatchedWindowEvents.at(-1).detail.sessionId, 's_readonly_origin');
  assert.deepEqual(h.sidebarSessionClicks.at(-1), 's_readonly_origin');
  assert.equal(h.api.getState().open, false);
});

test('web/app.js triggers immediate HumanDecisionsUi refresh in showApp() and reset in showLogin()', () => {
  const appSrc = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
  const showAppMatch = appSrc.match(/function showApp\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(showAppMatch, 'showApp() should exist in web/app.js');
  assert.match(showAppMatch[0], /if\s*\(!embedMode\)\s*\{\s*globalThis\.HumanDecisionsUi\?\.refresh\?\.\(\{\s*silent:\s*true\s*\}\);/);

  const showLoginMatch = appSrc.match(/function showLogin\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(showLoginMatch, 'showLogin() should exist in web/app.js');
  assert.match(showLoginMatch[0], /globalThis\.HumanDecisionsUi\?\.reset\?\.\(\);/);
});

test('HumanDecisionsUi skips hidden/embed refresh, loads immediately when app becomes visible, discards stale refresh after reset, and shows wake feedback', async () => {
  let fetchCount = 0;
  let resolveDeferredFetch = null;
  let mode = 'immediate';
  const resolvePayloads = new Map([
    ['dec_wake', { ok: true, writeBackOk: true, turnDispatched: true, sessionWakeStatus: 'dispatched', decision: { decisionId: 'dec_wake', status: 'resolved' } }],
    ['dec_queue', { ok: true, writeBackOk: true, turnQueued: true, sessionWakeStatus: 'queued', decision: { decisionId: 'dec_queue', status: 'resolved' } }],
    ['dec_fallback', { ok: true, writeBackOk: true, turnDispatched: false, sessionWakeStatus: 'write_back_only', decision: { decisionId: 'dec_fallback', status: 'resolved' } }],
  ]);

  const h = createHarness(async (url) => {
    fetchCount += 1;
    if (url === '/api/decisions?status=all') {
      if (mode === 'deferred') {
        return new Promise((resolve) => {
          resolveDeferredFetch = () => resolve({
            ok: true,
            status: 200,
            async json() {
              return { ok: true, pendingCount: 9, decisions: [{ decisionId: 'stale', status: 'pending', title: 'Stale' }] };
            },
          });
        });
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            pendingCount: 3,
            decisions: [
              { decisionId: 'dec_wake', title: 'Wake', summary: 'Idle session', status: 'pending', options: [{ id: 'approve', label: '确认批准', style: 'primary' }] },
              { decisionId: 'dec_queue', title: 'Queue', summary: 'Busy session', status: 'pending', options: [{ id: 'approve', label: '允许继续', style: 'primary' }] },
              { decisionId: 'dec_fallback', title: 'Fallback', summary: 'Write-back only', status: 'pending', options: [{ id: 'approve', label: '仅记录', style: 'primary' }] },
            ],
          };
        },
      };
    }
    const m = String(url).match(/^\/api\/decisions\/([^/]+)\/resolve$/);
    if (m && resolvePayloads.has(m[1])) {
      return { ok: true, status: 200, async json() { return resolvePayloads.get(m[1]); } };
    }
    return { ok: false, status: 404, async json() { return { error: 'Not found' }; } };
  }, { appVisible: false });

  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCount, 0, 'must not fetch while #app-view is hidden before login');

  // Embed mode stays silent even if #app-view is visible
  const appView = h.documentObj.getElementById('app-view');
  appView.classList.remove('hidden');
  h.body.classList.add('embed-mode');
  await h.api.refresh({ silent: true });
  assert.equal(fetchCount, 0, 'must not fetch in embed mode');

  // Normal post-login showApp(): immediately fetches and paints topbar badge
  h.body.classList.remove('embed-mode');
  await h.api.refresh({ silent: true });
  assert.equal(fetchCount, 1);
  assert.equal(h.badge.textContent, '3');
  assert.equal(h.badge.classList.contains('hidden'), false);
  assert.equal(h.btn.classList.contains('has-pending'), true);

  // Open drawer and verify wake status feedback copy across dispatched / queued / write_back_only
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_wake')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.text, '已提交决策：确认批准，已自动唤醒原会话 Agent');

  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_queue')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.text, '已提交决策：允许继续，已排入原会话队列等待 Agent 处理');

  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_fallback')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.text, '已提交决策：仅记录（已写入原会话，未自动唤醒）');

  // In-flight refresh resolved AFTER reset() (logout) must be discarded cleanly
  mode = 'deferred';
  const inflight = h.api.refresh({ silent: true });
  assert.ok(resolveDeferredFetch, 'deferred fetch should be in flight');
  appView.classList.add('hidden');
  h.api.reset();
  assert.equal(h.api.getState().open, false);
  assert.equal(h.api.getState().pendingCount, 0);
  assert.equal(h.badge.classList.contains('hidden'), true);

  resolveDeferredFetch();
  await inflight;
  assert.equal(h.api.getState().pendingCount, 0, 'stale pre-logout response must not overwrite reset state');
  assert.equal(h.api.getState().decisions.length, 0);
});

test('HumanDecisionsUi clears state.loading when a silent refresh supersedes an in-flight non-silent refresh', async () => {
  const resolvers = [];
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    }
    return { ok: false, status: 404, async json() { return {}; } };
  }, { appVisible: false });

  const appView = h.documentObj.getElementById('app-view');
  appView.classList.remove('hidden');

  // Non-silent open() starts seq=1 (sets state.loading = true)
  h.api.open();
  assert.equal(h.api.getState().loading, true);
  assert.equal(resolvers.length, 1);

  // Overlapping silent refresh starts seq=2 while seq=1 is still in flight
  const silentPromise = h.api.refresh({ silent: true });
  assert.equal(resolvers.length, 2);

  // Resolve seq=1 first, then seq=2 (empty list)
  resolvers[0]({ ok: true, status: 200, async json() { return { ok: true, pendingCount: 1, decisions: [{ decisionId: 'old', status: 'pending', title: 'Old' }] }; } });
  resolvers[1]({ ok: true, status: 200, async json() { return { ok: true, pendingCount: 0, decisions: [] }; } });
  await silentPromise;
  await new Promise((r) => setImmediate(r));

  assert.equal(h.api.getState().loading, false, 'state.loading must clear when superseding silent refresh completes');
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const emptyNode = backdrop.findAll((n) => n.classList.contains('hd-empty'))[0];
  assert.ok(emptyNode, 'empty state placeholder should render');
  assert.equal(emptyNode.textContent, '当前没有待你拍板的事项');
});

test('HumanDecisionsUi surfaces work_order_l3 mergeDispatch status, persisted execution chips, and retry_wake recovery button', async () => {
  const requests = [];
  const fullSha = 'abcdef1234567890abcdef1234567890abcdef12';
  let decisions = [
    {
      decisionId: 'wo_l3_disp',
      title: 'L3 Merge PR #1200',
      summary: 'Protected workflow',
      category: 'l3_merge',
      sourceSessionId: 's_chief',
      headSha: fullSha,
      status: 'pending',
      options: [{ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }],
      actionTarget: {
        kind: 'work_order_l3',
        workOrderId: 'wo_1200',
        roomId: 's_chief',
        headSha: fullSha,
        expectedUpdatedAt: '2026-12-29T10:00:00.000Z',
        expectedDecisionVersion: 1,
      },
    },
    {
      decisionId: 'dec_retry_me',
      title: 'L3 Merge PR #1161',
      summary: 'Workflow auto-release',
      category: 'l3_merge',
      sourceSessionId: 's_user',
      status: 'resolved',
      chosenOption: { id: 'approve', label: '同意合并' },
      wakeStatus: 'write_back_only',
      wakeError: 'Temporary queue outage',
    },
    {
      decisionId: 'dec_ok_done',
      title: 'Design choice',
      summary: 'Done',
      category: 'design_choice',
      sourceSessionId: 's_user',
      status: 'resolved',
      chosenOption: { id: 'opt_1', label: '方案 A' },
      wakeStatus: 'dispatched',
    },
  ];
  let nextWoResponse = { ok: true, mergeDispatch: { dispatched: false, reason: 'no_capable_merge_host', hostId: '' } };

  const h = createHarness(async (url, init = {}) => {
    const req = { url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    requests.push(req);
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: decisions.filter((d) => d.status === 'pending').length, decisions }; } };
    }
    if (url === '/api/super-master/work-orders/wo_1200/decision') {
      return { ok: true, status: 200, async json() { return nextWoResponse; } };
    }
    if (url === '/api/decisions/dec_retry_me/resolve') {
      decisions = decisions.map((d) => (d.decisionId === 'dec_retry_me'
        ? { ...d, wakeStatus: 'dispatched', wakeError: '', wakeTurnId: 't_retry_1' }
        : d));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            retried: true,
            turnDispatched: true,
            sessionWakeStatus: 'dispatched',
            wakeTurnId: 't_retry_1',
            decision: decisions.find((d) => d.decisionId === 'dec_retry_me'),
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. work_order_l3 mergeDispatch.dispatched === false -> non-success localized warning (never false green success or raw snake_case code)
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_l3_disp')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'warning');
  assert.match(h.api.getState().feedback?.text || '', /暂无在线且具备合并权限的宿主机/);
  assert.equal(/no_capable_merge_host/.test(h.api.getState().feedback?.text || ''), false);

  // 2. work_order_l3 mergeDispatch.dispatched === true -> success feedback naming target host
  nextWoResponse = { ok: true, mergeDispatch: { dispatched: true, hostId: 'home-copilot', requestId: 'mr_1' } };
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_l3_disp')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'success');
  assert.match(h.api.getState().feedback?.text || '', /home-copilot/);

  // 3. Resolved tab renders persisted execution chips, wakeError, and retry-wake button that clears failure on retry
  const tabs = backdrop.findAll((n) => n.getAttribute('role') === 'tab');
  tabs[1].click();
  const okCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_ok_done')[0];
  assert.ok(okCard.findAll((n) => n.classList.contains('hd-chip-exec') && n.textContent === '已唤醒 Agent').length === 1);
  assert.equal(okCard.findAll((n) => n.getAttribute('data-action') === 'retry-wake').length, 0);

  const retryCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_retry_me')[0];
  assert.ok(retryCard.findAll((n) => n.classList.contains('hd-chip-exec') && n.textContent === '未唤醒 Agent').length === 1);
  assert.ok(retryCard.findAll((n) => n.classList.contains('hd-card-wake-error') && n.textContent === 'Temporary queue outage').length === 1);
  const retryBtn = retryCard.findAll((n) => n.getAttribute('data-action') === 'retry-wake')[0];
  assert.ok(retryBtn);
  assert.equal(retryBtn.textContent, '重新唤醒 Agent');

  retryBtn.click();
  await new Promise((r) => setImmediate(r));
  const retryReq = requests.find((r) => r.url === '/api/decisions/dec_retry_me/resolve');
  assert.deepEqual(retryReq.body, { action: 'retry_wake' });
  assert.equal(h.api.getState().feedback?.type, 'success');
  assert.equal(h.api.getState().feedback?.text, '已重新唤醒原会话 Agent');

  const afterRetryCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_retry_me')[0];
  assert.ok(afterRetryCard.findAll((n) => n.classList.contains('hd-chip-exec') && n.textContent === '已唤醒 Agent').length === 1);
  assert.equal(afterRetryCard.findAll((n) => n.getAttribute('data-action') === 'retry-wake').length, 0);

  // 4. Stale pending card already resolved in chat (host_synced + alreadyResolved: true + sessionWakeStatus: skipped) shows green success, NOT false amber warning
  const hStale = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            pendingCount: 1,
            decisions: [{
              decisionId: 'dec_stale_sync',
              title: 'Stale approval',
              summary: 'Already handled in chat',
              sourceSessionId: 's_chat',
              approvalId: 'apr_stale',
              status: 'pending',
              options: [{ id: 'allowed-once', label: '允许本次', style: 'primary' }],
            }],
          };
        },
      };
    }
    if (url === '/api/decisions/dec_stale_sync/resolve') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            alreadyResolved: true,
            sessionWakeStatus: 'skipped',
            decision: {
              decisionId: 'dec_stale_sync',
              sourceSessionId: 's_chat',
              approvalId: 'apr_stale',
              status: 'resolved',
              chosenOption: { id: 'allowed-once', label: '允许本次' },
              wakeStatus: 'host_synced',
            },
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  hStale.api.open();
  await new Promise((r) => setImmediate(r));
  const staleBackdrop = hStale.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  staleBackdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_stale_sync')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'allowed-once')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(hStale.api.getState().feedback?.type, 'success');
  assert.equal(hStale.api.getState().feedback?.text, '该事项已在原会话处理');

  // 5. Legacy alreadyResolved decision with NO wakeStatus MUST NOT stamp synthetic 'skipped' or render false retry button
  const hLegacy = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            pendingCount: 1,
            decisions: [{
              decisionId: 'dec_legacy_done',
              title: 'Legacy decision',
              summary: 'Resolved before wakeStatus existed',
              sourceSessionId: 's_legacy',
              status: 'pending',
              options: [{ id: 'approve', label: '确认批准', style: 'primary' }],
            }],
          };
        },
      };
    }
    if (url === '/api/decisions/dec_legacy_done/resolve') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            alreadyResolved: true,
            sessionWakeStatus: 'skipped',
            decision: {
              decisionId: 'dec_legacy_done',
              sourceSessionId: 's_legacy',
              status: 'resolved',
              chosenOption: { id: 'approve', label: '确认批准' },
            },
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  hLegacy.api.open();
  await new Promise((r) => setImmediate(r));
  const legacyBackdrop = hLegacy.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  legacyBackdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_legacy_done')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(hLegacy.api.getState().feedback?.type, 'success');
  assert.equal(hLegacy.api.getState().feedback?.text, '该事项已处理');
  const legacyItem = hLegacy.api.getState().decisions.find((d) => d.decisionId === 'dec_legacy_done');
  assert.equal(legacyItem.wakeStatus, undefined, 'must not inject synthetic skipped onto legacy alreadyResolved card');
  legacyBackdrop.findAll((n) => n.getAttribute('role') === 'tab')[1].click();
  const legacyCard = legacyBackdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_legacy_done')[0];
  assert.equal(legacyCard.findAll((n) => n.classList.contains('hd-chip-exec')).length, 0);
  assert.equal(legacyCard.findAll((n) => n.getAttribute('data-action') === 'retry-wake').length, 0);
});

test('HumanDecisionsUi.applyApprovalDecision clears matching active/inactive approval state and refreshes inbox (#1234)', async () => {
  let refreshes = 0;
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      refreshes += 1;
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: 0, decisions: [] }; } };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  });
  await new Promise((r) => setImmediate(r));
  const before = refreshes;

  const appState = {
    pendingApproval: { approvalId: 'apr_hac_1', turnId: 't_1' },
    pendingQuestion: null,
    sessionAttention: new Map([['s_1', { kind: 'approval', label: '待确认审批' }], ['s_bg', { kind: 'approval', label: '待确认审批' }]]),
  };

  // Mismatched approvalId does not clear active banner
  let clearedCount = 0;
  assert.equal(h.api.applyApprovalDecision(appState, { payload: { approvalId: 'apr_other' } }, 's_1', { active: true, onCleared: () => { clearedCount += 1; } }), false);
  assert.ok(appState.pendingApproval);
  assert.equal(clearedCount, 0);

  // Matching approvalId clears active banner + attention and calls onCleared
  assert.equal(h.api.applyApprovalDecision(appState, { payload: { approvalId: 'apr_hac_1' } }, 's_1', { active: true, onCleared: () => { clearedCount += 1; } }), true);
  assert.equal(appState.pendingApproval, null);
  assert.equal(appState.sessionAttention.has('s_1'), false);
  assert.equal(clearedCount, 1);

  // Background session attention clears when approval decision arrives
  assert.equal(h.api.applyApprovalDecision(appState, { payload: { approvalId: 'apr_hac_2' } }, 's_bg', { active: false }), true);
  assert.equal(appState.sessionAttention.has('s_bg'), false);
  await new Promise((r) => setImmediate(r));
  assert.ok(refreshes > before, 'inbox should refresh on approval decision');
});

test('HumanDecisionsUi.setSessionHandler invokes registered navigator once with sourceTurnId and survives reset (#1290)', async () => {
  const decisions = [
    {
      decisionId: 'dec_resolved_host_action',
      title: '跨机执行 · home-dell-7400-copilot',
      category: 'host_action',
      sourceSessionId: 's_host_action_src',
      sourceTurnId: 't_host_action_1',
      status: 'resolved',
      chosenOption: { id: 'allowed-once', label: '批准执行' },
    },
    {
      decisionId: 'dec_ro_pending',
      title: 'Read-only jump',
      sourceSessionId: 's_ro_src',
      sourceTurnId: 't_ro_2',
      status: 'pending',
      readOnlyActions: true,
    },
    {
      decisionId: 'dec_wo_l3',
      title: 'L3 merge',
      sourceSessionId: 's_l3_src',
      sourceTurnId: 't_l3_3',
      status: 'pending',
      options: [{ id: 'approve', label: '批准合并', style: 'primary' }],
      actionTarget: { kind: 'work_order_l3', workOrderId: 'wo_1', roomId: 's_l3_src' },
    },
  ];
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, pendingCount: 2, decisions };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const handledCalls = [];
  h.api.setSessionHandler((sessionId, opts) => {
    handledCalls.push({ sessionId, turnId: opts?.turnId || '' });
  });

  // Handler must survive logout/login reset()
  h.api.reset();
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. Resolved tab: 跳回原会话
  backdrop.findAll((n) => n.getAttribute('role') === 'tab')[1].click();
  const resolvedCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_resolved_host_action')[0];
  resolvedCard.findAll((n) => n.classList.contains('hd-chip-btn'))[0].click();
  assert.deepEqual(handledCalls, [{ sessionId: 's_host_action_src', turnId: 't_host_action_1' }]);
  assert.deepEqual(h.sidebarSessionClicks, [], 'DOM fallback must not fire when sessionHandler handled navigation');
  assert.equal(h.dispatchedWindowEvents.at(-1).type, 'wah:select-session');
  assert.deepEqual({ ...h.dispatchedWindowEvents.at(-1).detail }, {
    sessionId: 's_host_action_src',
    turnId: 't_host_action_1',
    handled: true,
  });
  assert.equal(h.api.getState().open, false);

  // 2. Pending tab: 前往会话处理 (readOnlyActions) & 前往会话 (work_order_l3)
  h.api.open();
  await new Promise((r) => setImmediate(r));
  backdrop.findAll((n) => n.getAttribute('role') === 'tab')[0].click();
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_ro_pending')[0]
    .findAll((n) => n.getAttribute('data-action') === 'jump-session')[0].click();
  h.api.open();
  await new Promise((r) => setImmediate(r));
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_wo_l3')[0]
    .findAll((n) => n.getAttribute('data-action') === 'jump-session')[0].click();

  assert.deepEqual(handledCalls, [
    { sessionId: 's_host_action_src', turnId: 't_host_action_1' },
    { sessionId: 's_ro_src', turnId: 't_ro_2' },
    { sessionId: 's_l3_src', turnId: 't_l3_3' },
  ]);
  assert.deepEqual(h.sidebarSessionClicks, []);

  // 3. web/app.js wires HumanDecisionsUi.bindAppNavigation
  const appSrc = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
  assert.match(appSrc, /window\.HumanDecisionsUi\?\.bindAppNavigation\?\.\(/);
});

test('HumanDecisionsUi.bindAppNavigation recovers cleanly on dual network failure, sessionless error, mid-flight manual switch, and room workorders tab (#1290)', async () => {
  const h = createHarness(async () => ({ ok: true, status: 200, async json() { return { ok: true, pendingCount: 0, decisions: [] }; } }));
  const events = [];
  const makeState = (extra = {}) => ({
    activeSessionId: 's_prev',
    sessions: [{ sessionId: 's_prev', title: 'Prev' }, { sessionId: 's_target', title: 'Target' }],
    messages: [{ messageId: 'm_prev_1', content: 'Previous message' }],
    loadingSession: false,
    pendingScrollMessageId: '',
    pendingScrollTurnId: '',
    roomActiveTab: 'discussion',
    activeWorkOrderId: '',
    ...extra,
  });

  // Case A: Dual network failure (both target and fallback selectSession reject) restores prevMessages, clears loading, and calls renderMessages
  {
    const appState = makeState();
    let renderCount = 0;
    let loading = false;
    const previews = [];
    const nav = h.api.bindAppNavigation({
      state: appState,
      selectSession: async (sid) => {
        appState.activeSessionId = sid;
        appState.messages = [];
        loading = true;
        throw new Error('Failed to fetch');
      },
      setSessionLoading: (v) => { loading = v; },
      renderMessages: () => { renderCount += 1; },
      showTurnRailPreview: (title, text, _ms, opts) => { previews.push({ title, text, tone: opts?.tone }); },
    });
    await nav('s_target');
    assert.equal(appState.activeSessionId, 's_prev');
    assert.equal(loading, false, 'loading must clear even when recovery selectSession rejects');
    assert.equal(renderCount, 1, 'renderMessages must clear stuck loading DOM');
    assert.equal(appState.messages.length, 1);
    assert.equal(appState.messages[0].messageId, 'm_prev_1');
    assert.equal(previews[0]?.title, '无法跳回原会话');
    assert.equal(previews[0]?.tone, 'error');
  }

  // Case B: Sessionless failure (prevSessionId === '') resets activeSessionId to null and clears loading
  {
    const appState = makeState({ activeSessionId: '', messages: [] });
    let renderCount = 0;
    let loading = false;
    const nav = h.api.bindAppNavigation({
      state: appState,
      selectSession: async (sid) => {
        appState.activeSessionId = sid;
        loading = true;
        throw new Error('404');
      },
      setSessionLoading: (v) => { loading = v; },
      renderMessages: () => { renderCount += 1; },
      showTurnRailPreview: () => {},
    });
    await nav('s_missing');
    assert.equal(appState.activeSessionId, null);
    assert.equal(loading, false);
    assert.equal(renderCount, 1);
  }

  // Case C: Manual session switch to s_manual while failing jump is in flight is not clobbered by catch
  {
    const appState = makeState();
    let rejectTarget;
    let loadingCalls = 0;
    const previews = [];
    const nav = h.api.bindAppNavigation({
      state: appState,
      selectSession: (sid) => new Promise((_res, rej) => {
        appState.activeSessionId = sid;
        rejectTarget = rej;
      }),
      setSessionLoading: () => { loadingCalls += 1; },
      renderMessages: () => {},
      showTurnRailPreview: (title) => { previews.push(title); },
    });
    const p = nav('s_target');
    appState.activeSessionId = 's_manual';
    rejectTarget(new Error('network'));
    await p;
    assert.equal(appState.activeSessionId, 's_manual');
    assert.equal(loadingCalls, 0);
    assert.deepEqual(previews, []);
  }

  // Case D: Same-session jump from Group Chat room workorders sub-tab resets to discussion without redundant toast, and calls closeAdminModal
  {
    const appState = makeState({ roomActiveTab: 'workorders', activeWorkOrderId: 'wo_1' });
    const adminModal = h.documentObj.createElement('div');
    let adminClosed = 0;
    const previews = [];
    const nav = h.api.bindAppNavigation({
      state: appState,
      els: { adminModal },
      closeAdminModal: () => { adminClosed += 1; adminModal.classList.add('hidden'); },
      selectSession: async () => { events.push(appState.roomActiveTab); },
      showTurnRailPreview: (title) => { previews.push(title); },
    });
    await nav('s_prev');
    assert.equal(appState.roomActiveTab, 'discussion');
    assert.equal(appState.activeWorkOrderId, '');
    assert.equal(events[0], 'discussion', 'roomActiveTab must reset before selectSession runs syncRoomSubviewUI');
    assert.equal(adminClosed, 1);
    assert.deepEqual(previews, [], 'dismissing workorders/admin overlay should not emit redundant 已在原会话 toast');
  }
});

test('HumanDecisionsUi renders decisionBrief and executes in-place work_order_decision recheck, rework, continuation, chat_retry, and resolve (#1335, #1338)', async () => {
  assert.match(cssSrc, /\.hd-card-summary\s*\{[^}]*-webkit-line-clamp:\s*5\s*;/s);
  const requests = [];
  const recheckCalls = [];
  const chatRetryCalls = [];
  const updatedOrders = [];
  let reworkShouldRequireContinuation = false;

  let currentDecisions = [
    {
      decisionId: 'wo_att_auth',
      workOrderId: 'wo_auth',
      status: 'pending',
      category: 'other',
      title: 'DOA telemetry work order',
      summary: '新增双麦 DOA 遥测与语音/视觉转头仲裁能力，并把固件清单溯源写入缓存，零额外轮询开销且兼容旧固件版本安全降级。'.repeat(3),
      sourceSessionId: 's_chief_old',
      sourceSessionTitle: 'Chief',
      decisionBrief: {
        decisionKind: 'auth_or_credential',
        badgeLabel: '需要认证',
        whatHappened: '执行遇到了需要人工完成的登录或凭据验证。',
        whyNeedYou: '受控 GitHub OAuth 缺少 workflow scope，推送 workflow 被拒。',
        whatToDo: '在可信的宿主机界面完成认证，再提交重检；不要在聊天中发送凭据。',
        recommendedAction: 'recheck',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_old',
        workOrderId: 'wo_auth',
        recheckSessionId: 's_chief_live',
        projectRepo: 'cloga/web-agent-hub',
        title: 'DOA telemetry work order',
        expectedUpdatedAt: '2026-12-30T12:00:00.000Z',
        expectedDecisionVersion: 1,
        decisionKind: 'auth_or_credential',
        recommendedAction: 'recheck',
        canApprove: false,
        canRework: false,
        canResolve: true,
        canRecheck: true,
        canChatRetry: false,
      },
    },
    {
      decisionId: 'wo_att_cb',
      workOrderId: 'wo_cb',
      status: 'pending',
      category: 'other',
      title: 'Circuit breaker order',
      summary: '重构音频缓冲队列，避免并发写入导致丢帧。',
      sourceSessionId: 's_chief_live',
      decisionBrief: {
        decisionKind: 'circuit_breaker',
        badgeLabel: '自动恢复已暂停',
        whatHappened: '最近一轮审校拦下 1 个 P1，自动返工已暂停。',
        whyNeedYou: '首要阻塞：缓冲区边界竞态未覆盖。',
        whatToDo: '决定要修哪一处并提交返工意见；若不继续，关闭记录。',
        recommendedAction: 'reject_rework',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_live',
        workOrderId: 'wo_cb',
        recheckSessionId: 's_chief_live',
        title: 'Circuit breaker order',
        expectedUpdatedAt: '2026-12-30T12:01:00.000Z',
        expectedDecisionVersion: 0,
        decisionKind: 'circuit_breaker',
        recommendedAction: 'reject_rework',
        canApprove: false,
        canRework: true,
        canResolve: true,
        canRecheck: false,
        canChatRetry: false,
      },
    },
    {
      decisionId: 'wo_att_timeout',
      workOrderId: 'wo_timeout',
      status: 'pending',
      category: 'other',
      title: 'Timeout order',
      summary: '拆分前端状态模块。',
      sourceSessionId: 's_chief_live',
      decisionBrief: {
        decisionKind: 'timeout_retry',
        badgeLabel: '执行超时 · 待重派',
        whatHappened: '执行因超时中断，已有交付仍需重新核对。',
        whyNeedYou: 'Timed out after 2400s',
        whatToDo: '回到会话核对现有交付，再决定重派、拆单或关闭。',
        recommendedAction: 'chat_retry',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_live',
        workOrderId: 'wo_timeout',
        recheckSessionId: 's_chief_live',
        title: 'Timeout order',
        expectedUpdatedAt: '2026-12-30T12:02:00.000Z',
        expectedDecisionVersion: 0,
        decisionKind: 'timeout_retry',
        recommendedAction: 'chat_retry',
        canApprove: false,
        canRework: false,
        canResolve: true,
        canRecheck: false,
        canChatRetry: true,
      },
    },
  ];

  const h = createHarness(async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method: init.method || 'GET', body });
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: currentDecisions.filter((d) => d.status === 'pending').length, decisions: currentDecisions }; } };
    }
    if (url === '/api/super-master/work-orders/wo_cb/decision') {
      if (reworkShouldRequireContinuation) {
        return { ok: false, status: 409, async json() { return { ok: false, error: 'Cannot append to retired session', continuation: { required: true } }; } };
      }
      currentDecisions = currentDecisions.filter((d) => d.workOrderId !== 'wo_cb');
      return { ok: true, status: 200, async json() { return { ok: true, workOrder: { roomId: 's_chief_live', workOrderId: 'wo_cb', status: 'running' } }; } };
    }
    if (url === '/api/super-master/work-orders/wo_auth/decision') {
      currentDecisions = currentDecisions.filter((d) => d.workOrderId !== 'wo_auth');
      return { ok: true, status: 200, async json() { return { ok: true, workOrder: { roomId: 's_chief_old', workOrderId: 'wo_auth', humanResolvedAt: '2026-12-30T12:10:00.000Z' } }; } };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const selectedSessions = [];
  h.api.bindAppNavigation({
    state: { activeSessionId: 's_other', sessions: [{ sessionId: 's_other' }] },
    selectSession: async (sid) => { selectedSessions.push(sid); },
    recheckWorkOrder: async (target, prompt) => {
      recheckCalls.push({ target, prompt });
      return { sessionId: target.recheckSessionId, sessionTitle: 'Chief' };
    },
    chatRetryWorkOrder: async (target, prompt) => {
      chatRetryCalls.push({ target, prompt });
    },
    onWorkOrderUpdated: (wo) => { updatedOrders.push(wo); },
  });

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. Auth card renders badgeLabel (without raw 'other'), decisionBrief, long-summary title tooltip, and in-place recheck without navigating away
  const authCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_auth')[0];
  const authSummary = authCard.findAll((n) => n.classList.contains('hd-card-summary'))[0];
  assert.ok(authSummary.getAttribute('title'), 'long summary sets full-text title tooltip');
  const authChips = authCard.findAll((n) => n.classList.contains('hd-chip')).map((n) => n.textContent);
  assert.ok(authChips.includes('需要认证'));
  assert.equal(authChips.includes('other'), false, 'raw other chip should be replaced by badgeLabel');
  const briefText = authCard.findAll((n) => n.classList.contains('hd-brief'))[0]
    .findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(briefText, /卡在哪里：/);
  assert.match(briefText, /workflow scope/);
  assert.match(briefText, /需要你做什么：/);

  const recheckBtn = authCard.findAll((n) => n.getAttribute('data-action') === 'wo-recheck')[0];
  assert.equal(recheckBtn.textContent, '我已完成登录，重检');
  recheckBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(recheckCalls.length, 1);
  assert.equal(recheckCalls[0].target.recheckSessionId, 's_chief_live');
  assert.match(recheckCalls[0].prompt, /continuationOf: s_chief_old\/wo_auth/);
  assert.deepEqual(selectedSessions, [], 'in-place recheck must NOT navigate away from current session');
  assert.equal(h.api.getState().open, true, 'drawer stays open with confirmation feedback after in-place recheck');
  assert.match(h.api.getState().feedback.text, /已提交重检.*无需切回会话/);
  const recheckBtnAfter = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_auth')[0]
    .findAll((n) => n.getAttribute('data-action') === 'wo-recheck')[0];
  assert.equal(recheckBtnAfter.disabled, true);
  assert.equal(recheckBtnAfter.textContent, '已提交重检（后台核查中）');

  // Resolve ('暂不配置，忽略') calls /decision with action: 'resolve'
  const ignoreBtn = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_auth')[0]
    .findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.equal(ignoreBtn.textContent, '暂不配置，忽略');
  ignoreBtn.click();
  await new Promise((r) => setImmediate(r));
  const resolveReq = requests.find((r) => r.url === '/api/super-master/work-orders/wo_auth/decision');
  assert.equal(resolveReq.body.action, 'resolve');
  assert.equal(resolveReq.body.roomId, 's_chief_old');
  assert.equal(updatedOrders.length, 1);

  // 2. Circuit breaker inline rework rejects empty note, handles continuation.required, and submits reject_rework with note
  const cbCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_cb')[0];
  cbCard.findAll((n) => n.getAttribute('data-action') === 'wo-write-direction')[0].click();
  const cbCardOpen = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_cb')[0];
  cbCardOpen.findAll((n) => n.getAttribute('data-action') === 'wo-submit-rework')[0].click();
  assert.match(h.api.getState().feedback.text, /请先填写具体返工意见/);
  assert.equal(requests.filter((r) => r.url.includes('/wo_cb/decision')).length, 0);

  const textarea = cbCardOpen.findAll((n) => n.getAttribute('data-hd-rework-input') === 'wo_att_cb')[0];
  textarea.value = '补上 ring buffer 互斥锁并加并发单测';
  textarea.dispatchEvent({ type: 'input', target: textarea });
  reworkShouldRequireContinuation = true;
  cbCardOpen.findAll((n) => n.getAttribute('data-action') === 'wo-submit-rework')[0].click();
  await new Promise((r) => setImmediate(r));
  const cbWithCont = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_cb')[0];
  const contBtn = cbWithCont.findAll((n) => n.getAttribute('data-action') === 'wo-continuation')[0];
  assert.ok(contBtn, 'continuation button appears when server requires continuation');

  reworkShouldRequireContinuation = false;
  cbWithCont.findAll((n) => n.getAttribute('data-action') === 'wo-submit-rework')[0].click();
  await new Promise((r) => setImmediate(r));
  const reworkReqs = requests.filter((r) => r.url === '/api/super-master/work-orders/wo_cb/decision');
  assert.equal(reworkReqs.at(-1).body.action, 'reject_rework');
  assert.equal(reworkReqs.at(-1).body.note, '补上 ring buffer 互斥锁并加并发单测');

  // 3. Timeout card chat_retry invokes chatRetryWorkOrder and closes drawer
  const timeoutCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_timeout')[0];
  const retryBtn = timeoutCard.findAll((n) => n.getAttribute('data-action') === 'wo-chat-retry')[0];
  assert.equal(retryBtn.textContent, '去聊天重派/拆单');
  retryBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(chatRetryCalls.length, 1);
  assert.match(chatRetryCalls[0].prompt, /continuationOf: s_chief_live\/wo_timeout/);
  assert.equal(h.api.getState().open, false);

  // 4. createAppWorkOrderActions resolves rolled-over Super Master session, respects project isolation, handles automatic phaseChange, and keeps project updates out of Chief cache
  const appended = [];
  const accepted = [];
  const chiefUpserts = [];
  let projectRefreshes = 0;
  const appState = {
    activeSessionId: 's_normal_chat',
    executionMode: 'autopilot',
    sessions: [
      { sessionId: 's_chief_old', isSuperMaster: true, rolloverTargetId: 's_chief_live', title: 'Old Chief' },
      { sessionId: 's_chief_live', isSuperMaster: true, title: 'Chief' },
      { sessionId: 's_proj_old', sessionRole: 'project_coordinator', projectId: 'proj_alpha', archivedAt: '2026-12-30T11:00:00Z', nextSessionId: 's_proj_phase2', title: 'Alpha Old' },
    ],
  };
  let nextTurnResponse = { queued: true, sessionId: 's_chief_live', queuedTurns: [], queueVersion: 2 };
  const actions = h.woApi.createAppWorkOrderActions({
    state: appState,
    els: { promptInput: { value: '', focus() {} } },
    api: async (url, opts) => { appended.push({ url, body: JSON.parse(opts.body) }); return nextTurnResponse; },
    serverQueue: {
      append: async (sid, payload, post) => post({ ...payload, clientItemId: 'c_1' }),
      accept: (snap, sid) => accepted.push({ snap, sid }),
    },
    isQueueSnapshot: (snap, sid) => Boolean(snap && snap.sessionId === sid),
    isWritableSuperMasterSession: (s) => Boolean(s?.isSuperMaster && !s.rolloverTargetId && !s.nextSessionId && !s.archivedAt),
    getCurrentSuperMasterSession: () => appState.sessions[1],
    isRoomSession: () => false,
    isReadonlyWatchSession: () => false,
    selectSession: async () => { throw new Error('recheckWorkOrder must not call selectSession'); },
    upsertSuperMasterWorkOrder: (rid, wo) => chiefUpserts.push({ rid, wo }),
    refreshProjectLedger: () => { projectRefreshes += 1; },
  });
  const info = await actions.recheckWorkOrder({ roomId: 's_chief_old', recheckSessionId: 's_chief_old' }, 'recheck prompt');
  assert.equal(info.sessionId, 's_chief_live');
  assert.equal(appState.activeSessionId, 's_normal_chat');
  assert.equal(appended[0].url, '/api/sessions/s_chief_live/turns');
  assert.equal(accepted[0].sid, 's_chief_live');

  // 4b. Project Lead work order with server-resolved recheckSessionId not yet cached in appState.sessions must NOT fall back to Chief
  nextTurnResponse = { queued: true, sessionId: 's_proj_phase3', phaseChange: { sessionId: 's_proj_phase3' }, queuedTurns: [], queueVersion: 1 };
  const projInfo = await actions.recheckWorkOrder(
    { roomId: 's_proj_old', projectId: 'proj_alpha', recheckSessionId: 's_proj_phase2' },
    'project recheck prompt',
  );
  assert.equal(appended[1].url, '/api/sessions/s_proj_phase2/turns', 'must target Project Lead recheckSessionId, never Chief');
  assert.equal(projInfo.sessionId, 's_proj_phase3', 'must honor automatic phaseChange.sessionId');
  assert.equal(accepted[1].sid, 's_proj_phase3', 'serverQueue.accept must bind to phaseChange.sessionId');

  // 4c. Project workOrder update refreshes project ledger without polluting Chief cache
  actions.onWorkOrderUpdated({ roomId: 's_proj_old', workOrderId: 'wo_p1', projectId: 'proj_alpha' });
  assert.equal(projectRefreshes, 1);
  assert.equal(chiefUpserts.length, 0);
  actions.onWorkOrderUpdated({ roomId: 's_chief_live', workOrderId: 'wo_c1' });
  assert.equal(chiefUpserts.length, 1);
});

test('HumanDecisionsUi renders relative/stale timestamps, context header, exact message/workOrder/turn navigation with earlier-page backfill, work-order detail button, and no duplicate jump button (#1341)', async () => {
  const now = Date.now();
  const fiveMinAgo = new Date(now - 5 * 60 * 1000).toISOString();
  const fourDaysAgo = new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString();
  const fullSha = '5209c475abcdef1234567890abcdef1234567890';
  const decisions = [
    {
      decisionId: 'wo_att_fresh',
      workOrderId: 'wo_fresh',
      status: 'pending',
      category: 'other',
      title: 'Fix audio buffer race',
      summary: '修复音频缓冲并发竞态。',
      projectRepo: 'cloga/web-agent-hub',
      targetHostLabel: 'home-dell-7400',
      headSha: fullSha,
      sourceSessionId: 's_chief',
      sourceSessionTitle: 'Chief',
      sourceMessageId: 'm_user_99',
      sourceTurnId: 't_turn_99',
      createdAt: fiveMinAgo,
      updatedAt: fiveMinAgo,
      decisionBrief: {
        decisionKind: 'manual_review',
        badgeLabel: '需要人工复核',
        whatHappened: '任务未能自动完成。',
        whyNeedYou: 'assertion failed',
        whatToDo: '查看详情后说明下一步。',
        recommendedAction: 'reject_rework',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief',
        workOrderId: 'wo_fresh',
        recheckSessionId: 's_chief',
        title: 'Fix audio buffer race',
        expectedUpdatedAt: fiveMinAgo,
        expectedDecisionVersion: 0,
        decisionKind: 'manual_review',
        recommendedAction: 'reject_rework',
        canRework: true,
        canResolve: true,
      },
    },
    {
      decisionId: 'wo_att_old_ro',
      workOrderId: 'wo_old_ro',
      status: 'pending',
      category: 'other',
      title: 'Old read-only card',
      summary: '旧任务摘要。',
      sourceSessionId: 's_chief_old',
      sourceSessionTitle: 'Chief Phase 1',
      sourceMessageId: 'm_old_1',
      sourceTurnId: 't_old_1',
      createdAt: fourDaysAgo,
      updatedAt: fourDaysAgo,
      readOnlyActions: true,
      options: [],
    },
  ];

  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: 2, decisions }; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const detailOpens = [];
  const loadedPages = [];
  const previews = [];
  const appState = {
    activeSessionId: 's_other',
    sessions: [{ sessionId: 's_other', title: 'Other' }, { sessionId: 's_chief', title: 'Chief' }, { sessionId: 's_chief_old', title: 'Chief Phase 1' }],
    messages: [],
    messagePaging: { hasMore: true, nextBeforeCursor: 'c_1', loading: false },
    pendingScrollWorkOrderId: '',
    pendingScrollMessageId: '',
    pendingScrollTurnId: '',
    roomActiveTab: 'discussion',
    activeWorkOrderId: '',
  };
  let scrollAttempt = 0;
  let foundOnAttempt = 3;
  h.api.bindAppNavigation({
    state: appState,
    selectSession: async (sid) => {
      appState.activeSessionId = sid;
      appState.messages = [{ messageId: 'm_latest', content: 'latest' }];
      appState.messagePaging = { hasMore: true, nextBeforeCursor: 'c_1', loading: false };
      scrollAttempt = 0;
    },
    loadEarlierMessages: async () => {
      loadedPages.push(appState.messagePaging.nextBeforeCursor);
      appState.messages.unshift({ messageId: `m_page_${loadedPages.length}` });
      appState.messagePaging.hasMore = loadedPages.length < 4;
      appState.messagePaging.nextBeforeCursor = appState.messagePaging.hasMore ? `c_${loadedPages.length + 1}` : null;
    },
    maybeScrollToPendingTurn: () => {
      scrollAttempt += 1;
      if (scrollAttempt >= foundOnAttempt) {
        appState.pendingScrollWorkOrderId = '';
        appState.pendingScrollMessageId = '';
        appState.pendingScrollTurnId = '';
        return true;
      }
      return false;
    },
    openWorkOrderDetail: (woId) => detailOpens.push(woId),
    showTurnRailPreview: (title, text) => previews.push({ title, text }),
  });

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. Fresh work-order card: renders context header + relative time, hides bare non-L3 SHA, exposes 工单详情 button
  const freshCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_fresh')[0];
  const freshHead = freshCard.findAll((n) => n.classList.contains('hd-card-head'))[0];
  assert.ok(freshHead, 'card should render context+timestamp header');
  const freshContext = freshCard.findAll((n) => n.classList.contains('hd-card-context'))[0];
  assert.match(freshContext.textContent, /web-agent-hub/);
  assert.match(freshContext.textContent, /home-dell-7400/);
  const freshTime = freshCard.findAll((n) => n.classList.contains('hd-card-time'))[0];
  assert.ok(freshTime, 'card must render a timestamp');
  assert.match(freshTime.textContent, /分钟前/);
  assert.ok(freshTime.getAttribute('title'), 'timestamp exposes exact formatted date in title');
  assert.equal(freshTime.classList.contains('is-stale'), false);
  assert.equal(freshCard.findAll((n) => n.classList.contains('hd-chip-sha')).length, 0, 'non-L3 card without PR must hide bare headSha');

  const detailBtn = freshCard.findAll((n) => n.getAttribute('data-action') === 'open-work-order-detail')[0];
  assert.ok(detailBtn, 'work-order card should render direct 工单详情 button when handler is wired');
  detailBtn.click();
  assert.deepEqual(detailOpens, ['wo_fresh']);
  assert.equal(h.api.getState().open, false);

  // 2. Old readOnlyActions card: renders stale age warning ('较早 · 4天前') and does NOT duplicate 跳回原会话 chip alongside 前往会话处理
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const oldCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_old_ro')[0];
  const oldTime = oldCard.findAll((n) => n.classList.contains('hd-card-time'))[0];
  assert.ok(oldTime.classList.contains('is-stale'), 'pending decision >= 24h old must carry is-stale cue');
  assert.match(oldTime.textContent, /较早.*4天前/);
  assert.equal(oldCard.findAll((n) => n.classList.contains('hd-chip-btn')).length, 0, 'readOnlyActions pending card must not duplicate 跳回原会话 chip above 前往会话处理');
  assert.equal(oldCard.findAll((n) => n.getAttribute('data-action') === 'jump-session').length, 1);

  // 3. Clicking 跳回原会话 on fresh card passes workOrderId+messageId+turnId and backfills earlier pages until found
  const freshJump = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_fresh')[0]
    .findAll((n) => n.classList.contains('hd-chip-btn'))[0];
  freshJump.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(appState.activeSessionId, 's_chief');
  assert.deepEqual(loadedPages, ['c_1', 'c_2'], 'should load earlier pages until maybeScrollToPendingTurn succeeds on attempt 3');
  assert.deepEqual(previews, [], 'successful scroll must not show fallback warning');

  // 4. When anchor is still missing after exhausting earlier pages, show honest fallback toast
  foundOnAttempt = 99;
  loadedPages.length = 0;
  h.api.open();
  await new Promise((r) => setImmediate(r));
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_old_ro')[0]
    .findAll((n) => n.getAttribute('data-action') === 'jump-session')[0].click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(loadedPages.length, 4, 'stops once hasMore becomes false');
  assert.equal(previews.length, 1);
  assert.match(previews[0].text, /未在最近.*找到/);
});

test('HumanDecisionsUi renders primary 一键继续 button that queues background continuation in place without leaving chat, while preserving 去聊天重派/拆单 (#1346)', async () => {
  const continueCalls = [];
  const chatRetryCalls = [];
  const selectedSessions = [];
  const decisions = [
    {
      decisionId: 'wo_att_cont_1',
      workOrderId: 'wo_cont_1',
      status: 'pending',
      category: 'other',
      title: '开放式角色扮演沙盒方案 A (MVP)',
      summary: '基于已推送分支收尾上线并核对生产部署证据。',
      sourceSessionId: 's_chief_old',
      sourceSessionTitle: 'Chief',
      createdAt: '2026-12-31T02:00:00.000Z',
      updatedAt: '2026-12-31T02:00:00.000Z',
      decisionBrief: {
        decisionKind: 'timeout_retry',
        badgeLabel: '执行中断 · 待重派',
        whatHappened: '执行在完成前中断，需要检查当前进度。',
        whyNeedYou: '原交接提交来源及生产部署证据缺失。',
        whatToDo: '点击「一键继续」直接核对已有交付并续跑。',
        recommendedAction: 'chat_retry',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_old',
        workOrderId: 'wo_cont_1',
        recheckSessionId: 's_chief_live',
        projectRepo: 'cloga/web-agent-hub',
        title: '开放式角色扮演沙盒方案 A (MVP)',
        expectedUpdatedAt: '2026-12-31T02:00:00.000Z',
        expectedDecisionVersion: 0,
        decisionKind: 'timeout_retry',
        recommendedAction: 'chat_retry',
        canContinue: true,
        canChatRetry: true,
        canResolve: false,
      },
    },
    {
      decisionId: 'wo_att_offline_1',
      workOrderId: 'wo_offline_1',
      status: 'pending',
      category: 'other',
      title: 'Host offline retry',
      summary: '恢复宿主机后继续构建。',
      sourceSessionId: 's_chief_live',
      sourceSessionTitle: 'Chief',
      createdAt: '2026-12-31T02:05:00.000Z',
      updatedAt: '2026-12-31T02:05:00.000Z',
      decisionBrief: {
        decisionKind: 'host_offline',
        badgeLabel: '宿主机不可达',
        whatHappened: '执行所需的宿主机当前无法连接。',
        whyNeedYou: '节点离线。',
        whatToDo: '确认宿主机在线后点「一键继续」自动重检续跑。',
        recommendedAction: 'chat_retry',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_live',
        workOrderId: 'wo_offline_1',
        recheckSessionId: 's_chief_live',
        title: 'Host offline retry',
        expectedUpdatedAt: '2026-12-31T02:05:00.000Z',
        expectedDecisionVersion: 0,
        decisionKind: 'host_offline',
        recommendedAction: 'chat_retry',
        canContinue: true,
        canChatRetry: true,
        canResolve: true,
      },
    },
  ];

  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: 2, decisions }; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  h.api.bindAppNavigation({
    state: { activeSessionId: 's_user_chat', sessions: [{ sessionId: 's_user_chat' }] },
    selectSession: async (sid) => { selectedSessions.push(sid); },
    continueWorkOrder: async (target, prompt) => {
      continueCalls.push({ target, prompt });
      return { sessionId: target.recheckSessionId, sessionTitle: 'Chief' };
    },
    chatRetryWorkOrder: async (target, prompt) => {
      chatRetryCalls.push({ target, prompt });
    },
  });

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const card1 = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_cont_1')[0];
  const contBtn = card1.findAll((n) => n.getAttribute('data-action') === 'wo-continue')[0];
  assert.ok(contBtn, 'primary 一键继续 button must render');
  assert.equal(contBtn.textContent, '一键继续');
  assert.equal(contBtn.classList.contains('hd-btn-primary'), true);

  const secondaryChatBtn = card1.findAll((n) => n.getAttribute('data-action') === 'wo-chat-retry')[0];
  assert.ok(secondaryChatBtn, 'secondary 去聊天重派/拆单 button stays available');
  assert.equal(secondaryChatBtn.classList.contains('hd-btn-primary'), false, 'secondary draft button must not compete with primary 一键继续');
  assert.equal(card1.findAll((n) => n.getAttribute('data-action') === 'wo-resolve').length, 0, 'canResolve: false omits close button');

  // Click 一键继续 -> submits in place without switching sessions or closing drawer, then locks button
  contBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(continueCalls.length, 1);
  assert.equal(continueCalls[0].target.recheckSessionId, 's_chief_live');
  assert.match(continueCalls[0].prompt, /continuationOf: s_chief_old\/wo_cont_1/);
  assert.deepEqual(selectedSessions, [], 'one-click continue must NOT leave current chat');
  assert.equal(h.api.getState().open, true, 'drawer stays open showing inline confirmation feedback');
  assert.match(h.api.getState().feedback?.text || '', /已提交继续.*Chief/);
  const contBtnAfter = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_cont_1')[0]
    .findAll((n) => n.getAttribute('data-action') === 'wo-continue')[0];
  assert.equal(contBtnAfter.disabled, true);
  assert.equal(contBtnAfter.textContent, '已提交继续（后台推进中）');

  // Host offline card uses host-check continuation wording
  const card2 = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_offline_1')[0];
  card2.findAll((n) => n.getAttribute('data-action') === 'wo-continue')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(continueCalls.length, 2);
  assert.match(continueCalls[1].prompt, /核查原执行节点及同类在线节点状态/);
  assert.equal(chatRetryCalls.length, 0);
});

test('HumanDecisionsUi renders titleTags, relatedMergedPr hint, collapsible evidence, dynamic filter pills, and safe two-step bulk cleanup (#1349)', async () => {
  const now = Date.now();
  const staleIso = new Date(now - 3 * 86_400_000).toISOString();
  const freshIso = new Date(now - 10 * 60_000).toISOString();
  const fullSha = 'abcdef1234567890abcdef1234567890abcdef12';
  const requests = [];

  let decisions = [
    {
      decisionId: 'wo_att_merged_hint',
      workOrderId: 'wo_merged_hint',
      status: 'pending',
      category: 'other',
      title: 'feat(stackchan): add dual-mic DOA telemetry (#1319)',
      titleTags: ['自治改派'],
      summary: '双麦 DOA 遥测与视线仲裁。',
      sourceSessionId: 's_chief',
      createdAt: freshIso,
      updatedAt: freshIso,
      relatedMergedPr: { issueNumber: 1319, prNumber: 1334, prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334', workOrderId: 'wo_m_1334' },
      evidenceLines: ['[P0] Missing auth check on /control/doa', '节点 desktop-corp：doa-telemetry.test.mjs exited 1'],
      decisionBrief: {
        decisionKind: 'circuit_breaker',
        badgeLabel: '自动恢复已暂停',
        whatHappened: '审校拦下 1 个 P0。',
        whyNeedYou: '连续两轮复核未通过。',
        whatToDo: '查看证据后决定修改或关闭。',
        recommendedAction: 'reject_rework',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief',
        workOrderId: 'wo_merged_hint',
        recheckSessionId: 's_chief',
        expectedUpdatedAt: freshIso,
        expectedDecisionVersion: 0,
        decisionKind: 'circuit_breaker',
        canRework: true,
        canResolve: true,
      },
    },
    {
      decisionId: 'dec_stale_design',
      status: 'pending',
      category: 'design_choice',
      title: 'Old design choice',
      summary: '3 天前的方案选择。',
      sourceSessionId: 's_chat',
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [{ id: 'a', label: '方案 A', style: 'primary' }],
    },
    {
      decisionId: 'dec_stale_host_action',
      status: 'pending',
      category: 'host_action',
      title: 'Stale standalone host_action approval',
      summary: 'Standalone approval without approvalId must NEVER be bulk-dismissed.',
      sourceSessionId: 's_chat',
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [{ id: 'go', label: '批准执行', style: 'primary' }],
    },
    {
      decisionId: 'dec_stale_chief_handoff',
      status: 'pending',
      category: 'chief_handoff',
      title: 'Stale chief handoff approval',
      summary: 'Standalone chief_handoff must NEVER be bulk-dismissed.',
      sourceSessionId: 's_chat',
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [{ id: 'allowed-once', label: '批准转交', style: 'primary' }],
    },
    {
      decisionId: 'wo_l3_protected',
      workOrderId: 'wo_l3_prot',
      status: 'pending',
      category: 'l3_merge',
      title: 'Old L3 Merge PR #1299',
      summary: 'Protected L3 approval must NEVER be included in bulk cleanup.',
      sourceSessionId: 's_chief',
      prNumber: 1299,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/1299',
      headSha: fullSha,
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [{ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }],
      actionTarget: {
        kind: 'work_order_l3',
        roomId: 's_chief',
        workOrderId: 'wo_l3_prot',
        headSha: fullSha,
        expectedUpdatedAt: staleIso,
        expectedDecisionVersion: 0,
      },
    },
  ];

  const h = createHarness(async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method: init.method || 'GET', body });
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: decisions.filter((d) => d.status === 'pending').length, decisions }; } };
    }
    if (url === '/api/super-master/work-orders/wo_merged_hint/decision') {
      decisions = decisions.filter((d) => d.workOrderId !== 'wo_merged_hint');
      return { ok: true, status: 200, async json() { return { ok: true, workOrder: { roomId: 's_chief', workOrderId: 'wo_merged_hint', humanResolvedAt: freshIso } }; } };
    }
    if (url === '/api/decisions/dec_stale_design/resolve') {
      decisions = decisions.map((d) => (d.decisionId === 'dec_stale_design' ? { ...d, status: 'dismissed' } : d));
      return { ok: true, status: 200, async json() { return { ok: true, decision: decisions.find((d) => d.decisionId === 'dec_stale_design') }; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. Renders titleTags, relatedMergedPr banner, and collapsible <details class="hd-evidence">
  const mergedCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_merged_hint')[0];
  assert.ok(mergedCard.findAll((n) => n.classList.contains('hd-chip-tag') && n.textContent === '自治改派').length === 1);
  const mergedHint = mergedCard.findAll((n) => n.classList.contains('hd-merged-hint'))[0];
  assert.ok(mergedHint, 'relatedMergedPr banner must render');
  assert.match(mergedHint.findAll(() => true).map((n) => n.textContent).join(' '), /#1319.*PR #1334/);
  const evidenceEl = mergedCard.findAll((n) => n.classList.contains('hd-evidence'))[0];
  assert.ok(evidenceEl && evidenceEl.tagName === 'DETAILS', 'evidence must render inside native <details>');
  const evidenceItems = evidenceEl.findAll((n) => n.tagName === 'LI').map((n) => n.textContent);
  assert.equal(evidenceItems.length, 2);
  assert.match(evidenceItems[0], /Missing auth check/);

  // 2. Quick filter pills filter pending list cleanly
  const filters = backdrop.findAll((n) => n.classList.contains('hd-filter-pill'));
  assert.ok(filters.length >= 3, 'filter bar renders dynamic non-empty filter pills');
  const mergedFilter = filters.find((n) => n.getAttribute('data-hd-filter') === 'merged');
  assert.ok(mergedFilter);
  mergedFilter.click();
  assert.deepEqual(
    backdrop.findAll((n) => n.classList.contains('hd-card')).map((n) => n.getAttribute('data-decision-id')),
    ['wo_att_merged_hint'],
  );
  backdrop.findAll((n) => n.getAttribute('data-hd-filter') === 'all')[0].click();

  // 3. Two-step bulk cleanup targets ONLY stale/merged non-approval candidates (2 items) and strictly protects L3 approval
  const bulkBtn = backdrop.findAll((n) => n.getAttribute('data-action') === 'hd-bulk-cleanup')[0];
  assert.ok(bulkBtn, 'bulk cleanup button renders when closable stale/merged candidates exist');
  assert.match(bulkBtn.textContent, /2/);
  bulkBtn.click();
  const confirmBtn = backdrop.findAll((n) => n.getAttribute('data-action') === 'hd-bulk-cleanup-confirm')[0];
  assert.ok(confirmBtn, 'two-step inline confirmation appears before any write');
  confirmBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(requests.some((r) => r.url === '/api/super-master/work-orders/wo_merged_hint/decision' && r.body.action === 'resolve'));
  assert.ok(requests.some((r) => r.url === '/api/decisions/dec_stale_design/resolve' && r.body.action === 'dismiss'));
  assert.equal(requests.some((r) => r.url.includes('wo_l3_prot')), false, 'L3 merge approval MUST NEVER be touched by bulk cleanup');
  assert.equal(requests.some((r) => r.url.includes('dec_stale_host_action')), false, 'standalone host_action approval MUST NEVER be bulk-dismissed');
  assert.equal(requests.some((r) => r.url.includes('dec_stale_chief_handoff')), false, 'standalone chief_handoff approval MUST NEVER be bulk-dismissed');
  assert.equal(h.api.getState().pendingCount, 3);
  assert.match(h.api.getState().feedback?.text || '', /已关闭 2/);

  // 4. executeBulkCleanup locks submittingIds during in-flight writes, rejects unfiltered non-closable items, skips already-submitting IDs, and counts alreadyResolved: true as skipped
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const inFlightSubmittingSnapshots = [];
  const bulkCtxSubmitting = new Set(['dec_already_in_flight']);
  const feedbacks = [];
  const bulkPromise = h.filterApi.executeBulkCleanup([
    { decisionId: 'dec_stale_1', status: 'pending', category: 'design_choice', createdAt: staleIso, updatedAt: staleIso },
    { decisionId: 'dec_stale_already_done', status: 'pending', category: 'design_choice', createdAt: staleIso, updatedAt: staleIso },
    { decisionId: 'dec_already_in_flight', status: 'pending', category: 'design_choice', createdAt: staleIso, updatedAt: staleIso },
    { decisionId: 'dec_unfiltered_host_action', status: 'pending', category: 'host_action', createdAt: staleIso, updatedAt: staleIso },
  ], {
    submittingIds: bulkCtxSubmitting,
    renderDrawer: () => {},
    postJson: async (url) => {
      inFlightSubmittingSnapshots.push([...bulkCtxSubmitting]);
      if (url.includes('dec_stale_1')) {
        await firstGate;
        return { res: { ok: true }, data: { ok: true, decision: { decisionId: 'dec_stale_1', status: 'dismissed' } } };
      }
      if (url.includes('dec_stale_already_done')) {
        return { res: { ok: true }, data: { ok: true, alreadyResolved: true } };
      }
      throw new Error(`Must not post protected/busy item: ${url}`);
    },
    setFeedback: (type, text) => feedbacks.push({ type, text }),
    refresh: async () => {},
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(inFlightSubmittingSnapshots[0].includes('dec_stale_1') && inFlightSubmittingSnapshots[0].includes('dec_stale_already_done'),
    'all eligible candidate IDs must be locked in submittingIds while batch is running');
  releaseFirst();
  const bulkRes = await bulkPromise;
  assert.deepEqual({ ...bulkRes }, { closed: 1, skipped: 3 }, 'alreadyResolved, in-flight, and protected items must all count as skipped');
  assert.equal(bulkCtxSubmitting.has('dec_stale_1'), false, 'batch locks must clear on completion');
  assert.equal(bulkCtxSubmitting.has('dec_already_in_flight'), true, 'pre-existing external lock must not be clobbered');
  assert.equal(feedbacks.at(-1)?.type, 'warning');
  assert.match(feedbacks.at(-1)?.text || '', /已关闭 1 条.*3 条/);
});

test('HumanDecisionsUi renders durable ignore/close button on every pending card type (blocked without coordinator, L3 with/without SHA, session_attention) and keeps L3/session out of bulk cleanup (#1357)', async () => {
  const requests = [];
  const fullSha = 'abcdef1234567890abcdef1234567890abcdef12';
  const staleIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  let decisions = [
    {
      decisionId: 'wo_att_blocked_ops',
      workOrderId: 'wo_blocked_ops',
      status: 'pending',
      category: 'other',
      title: '升级 dell-7400 stackchan-gateway 至最新 main',
      titleTags: ['Host Ops'],
      summary: '请在当前 Ubuntu 主机 dell-7400 上升级常驻服务。',
      sourceSessionId: 's_chief_old',
      createdAt: staleIso,
      updatedAt: staleIso,
      decisionBrief: {
        decisionKind: 'timeout_retry',
        badgeLabel: '执行中断 · 待重派',
        whatHappened: '执行在完成前中断，需要检查当前进度。',
        whyNeedYou: '阻塞源于验收合同冲突。',
        whatToDo: '回到会话核对现有交付，再决定重派、拆单或关闭。',
      },
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'work_order_decision',
        roomId: 's_chief_old',
        workOrderId: 'wo_blocked_ops',
        expectedUpdatedAt: staleIso,
        expectedDecisionVersion: 0,
        decisionKind: 'timeout_retry',
        canApprove: false,
        canRework: false,
        canResolve: true,
        canRecheck: false,
        canContinue: false,
        canChatRetry: false,
      },
    },
    {
      decisionId: 'wo_att_l3_full',
      workOrderId: 'wo_l3_full',
      status: 'pending',
      category: 'l3_merge',
      title: 'L3 Merge PR #1299',
      summary: 'Requires SHA-bound approval',
      sourceSessionId: 's_chief',
      prNumber: 1299,
      headSha: fullSha,
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [
        { id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' },
        { id: 'rework', label: '退回修改', style: 'danger' },
      ],
      actionTarget: {
        kind: 'work_order_l3',
        roomId: 's_chief',
        workOrderId: 'wo_l3_full',
        headSha: fullSha,
        expectedUpdatedAt: staleIso,
        expectedDecisionVersion: 1,
        canResolve: true,
      },
    },
    {
      decisionId: 'wo_att_l3_short',
      workOrderId: 'wo_l3_short',
      status: 'pending',
      category: 'l3_merge',
      title: 'L3 Merge PR #1300 (short SHA)',
      summary: 'Missing full SHA',
      sourceSessionId: 's_chief',
      createdAt: staleIso,
      updatedAt: staleIso,
      options: [],
      actionTarget: {
        kind: 'work_order_l3',
        roomId: 's_chief',
        workOrderId: 'wo_l3_short',
        expectedUpdatedAt: staleIso,
        expectedDecisionVersion: 0,
        canResolve: true,
      },
    },
    {
      decisionId: 'sess_att_s_live',
      id: 'sess_att_s_live',
      status: 'pending',
      category: 'host_action',
      title: '待审批：Local Shell',
      summary: '该会话有待确认的工具/操作审批，请前往原会话处理。',
      sourceSessionId: 's_live',
      sourceTurnId: 't_live_1',
      sourceKind: 'session',
      createdAt: staleIso,
      updatedAt: staleIso,
      readOnlyActions: false,
      options: [],
      actionTarget: {
        kind: 'session_attention',
        sessionId: 's_live',
        canDismiss: true,
      },
    },
  ];

  const h = createHarness(async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method: init.method || 'GET', body });
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: decisions.filter((d) => d.status === 'pending').length, decisions }; } };
    }
    if (url.startsWith('/api/super-master/work-orders/') && url.endsWith('/decision')) {
      const woId = url.split('/')[4];
      decisions = decisions.filter((d) => d.workOrderId !== woId);
      return { ok: true, status: 200, async json() { return { ok: true, workOrder: { roomId: 's_chief', workOrderId: woId, humanResolvedAt: new Date().toISOString() } }; } };
    }
    if (url === '/api/decisions/sess_att_s_live/resolve') {
      decisions = decisions.map((d) => (d.decisionId === 'sess_att_s_live' ? { ...d, status: 'dismissed' } : d));
      return { ok: true, status: 200, async json() { return { ok: true, decision: decisions.find((d) => d.decisionId === 'sess_att_s_live'), sessionWakeStatus: 'dismissed' }; } };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  // Bulk cleanup includes stale non-approval blocked order ONLY — strictly excludes L3 (full/short) and session_attention
  assert.equal(h.filterApi.isBulkClosable(decisions[0]), true);
  assert.equal(h.filterApi.isBulkClosable(decisions[1]), false);
  assert.equal(h.filterApi.isBulkClosable(decisions[2]), false);
  assert.equal(h.filterApi.isBulkClosable(decisions[3]), false);

  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. Blocked order without writable coordinator renders 前往会话处理 + ignore/close button (and no duplicate 跳回原会话 chip)
  const blockedCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_blocked_ops')[0];
  assert.equal(blockedCard.findAll((n) => n.classList.contains('hd-chip-btn')).length, 0, 'must not duplicate jump chip when action row has 前往会话处理');
  assert.equal(blockedCard.findAll((n) => n.getAttribute('data-action') === 'jump-session').length, 1);
  const blockedResolveBtn = blockedCard.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.ok(blockedResolveBtn, 'blocked order must render wo-resolve ignore/close button');
  assert.match(blockedResolveBtn.textContent, /忽略/);

  // 2. work_order_l3 (with 40-char SHA) renders 忽略 via wo-resolve (never standalone dismiss)
  const l3FullCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_l3_full')[0];
  assert.equal(l3FullCard.findAll((n) => n.getAttribute('data-action') === 'dismiss').length, 0);
  const l3FullResolveBtn = l3FullCard.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.ok(l3FullResolveBtn, 'work_order_l3 with canResolve must render wo-resolve ignore button');
  assert.equal(l3FullResolveBtn.textContent, '忽略');

  // 3. work_order_l3 (without 40-char SHA) renders 前往会话处理 + 忽略 (no approve/rework)
  const l3ShortCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_l3_short')[0];
  assert.equal(l3ShortCard.findAll((n) => n.getAttribute('data-option-id')).length, 0);
  assert.equal(l3ShortCard.findAll((n) => n.getAttribute('data-action') === 'jump-session')[0]?.textContent, '前往会话处理');
  const l3ShortResolveBtn = l3ShortCard.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.ok(l3ShortResolveBtn);
  assert.equal(l3ShortResolveBtn.textContent, '忽略');

  // 4. session_attention renders 前往会话处理 + 忽略 (and no duplicate 跳回原会话 chip)
  const sessCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'sess_att_s_live')[0];
  assert.equal(sessCard.findAll((n) => n.classList.contains('hd-chip-btn')).length, 0);
  assert.equal(sessCard.findAll((n) => n.getAttribute('data-action') === 'jump-session')[0]?.textContent, '前往会话处理');
  const sessDismissBtn = sessCard.findAll((n) => n.getAttribute('data-action') === 'dismiss')[0];
  assert.ok(sessDismissBtn);
  assert.equal(sessDismissBtn.textContent, '忽略');

  // Clicking ignore on each card executes durable resolve/dismiss
  blockedResolveBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.ok(requests.some((r) => r.url === '/api/super-master/work-orders/wo_blocked_ops/decision' && r.body.action === 'resolve'));

  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_l3_full')[0]
    .findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.ok(requests.some((r) => r.url === '/api/super-master/work-orders/wo_l3_full/decision' && r.body.action === 'resolve'));

  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'sess_att_s_live')[0]
    .findAll((n) => n.getAttribute('data-action') === 'dismiss')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.ok(requests.some((r) => r.url === '/api/decisions/sess_att_s_live/resolve' && r.body.action === 'dismiss'));
  assert.equal(h.api.getState().pendingCount, 1);
});

test('HumanDecisionsUi handles concurrent 409 DECISION_NOT_REQUIRED on wo-resolve with localized warning and refreshes list (#1377)', async () => {
  const iso = new Date(Date.now() - 3600_000).toISOString();
  let decisions = [{
    decisionId: 'wo_att_raced',
    workOrderId: 'wo_raced',
    status: 'pending',
    category: 'other',
    title: 'Raced superseded order',
    summary: 'Just superseded by a newer run.',
    sourceSessionId: 's_chief',
    createdAt: iso,
    updatedAt: iso,
    decisionBrief: { decisionKind: 'auth_or_credential', badgeLabel: '需要认证', whatHappened: 'x', whyNeedYou: 'y', whatToDo: 'z' },
    readOnlyActions: false,
    options: [],
    actionTarget: {
      kind: 'work_order_decision',
      roomId: 's_chief',
      workOrderId: 'wo_raced',
      expectedUpdatedAt: iso,
      expectedDecisionVersion: 0,
      decisionKind: 'auth_or_credential',
      canResolve: true,
    },
  }];
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: decisions.length, decisions }; } };
    }
    if (url === '/api/super-master/work-orders/wo_raced/decision') {
      decisions = [];
      return {
        ok: false,
        status: 409,
        async json() { return { code: 'DECISION_NOT_REQUIRED', error: 'This work order is not awaiting a human decision.' }; },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  backdrop.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'warning');
  assert.match(h.api.getState().feedback?.text || '', /已无需拍板|替代|完结/);
  assert.equal(h.api.getState().pendingCount, 0);
});

test('HumanDecisionsUi humanizes internal PR-gate jargon and promotes close CTA on merged or non-code gap cards (#1404)', async () => {
  const h = createHarness(async (url) => {
      if (url.startsWith('/api/decisions')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              decisions: [
                {
                  id: 'wo_att_ops_gate',
                  decisionId: 'wo_att_ops_gate',
                  status: 'pending',
                  category: 'other',
                  sourceKind: 'work_order',
                  workOrderId: 'wo_ops_1',
                  title: '排查恢复 dell-7400 Home Assistant 小米之家集成',
                  titleTags: ['Host Ops'],
                  decisionBrief: {
                    decisionKind: 'timeout_retry',
                    whyNeedYou: '原工单禁止修改仓库代码，但验收策略为 hub_unified_premerge，因缺少 pr_ready 被拒。',
                    whatToDo: '不再需要则关闭。',
                  },
                  actionTarget: { kind: 'work_order_decision', workOrderId: 'wo_ops_1', roomId: 'r_1', decisionKind: 'timeout_retry', canContinue: true, canChatRetry: true, canResolve: true },
                },
                {
                  id: 'wo_att_merged_doa',
                  decisionId: 'wo_att_merged_doa',
                  status: 'pending',
                  category: 'other',
                  sourceKind: 'work_order',
                  workOrderId: 'wo_doa_1',
                  title: 'feat(stackchan): add dual-mic DOA telemetry',
                  titleTags: ['自治改派'],
                  relatedMergedPr: { issueNumber: 1319, prNumber: 1334, prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334', workOrderId: 'wo_m_1334' },
                  decisionBrief: { decisionKind: 'manual_review', whyNeedYou: '仅本机隔离 worktree 提交', whatToDo: '请核对。' },
                  actionTarget: { kind: 'work_order_decision', workOrderId: 'wo_doa_1', roomId: 'r_1', decisionKind: 'manual_review', canRework: true, canResolve: true },
                },
              ],
            };
          },
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
  });
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  const opsCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_ops_gate')[0];
  const opsText = opsCard.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.equal(/hub_unified_premerge|pr_ready/.test(opsText), false, 'raw internal jargon must be humanized');
  assert.match(opsText, /无需修改代码或提 PR/);
  const opsContinue = opsCard.findAll((n) => n.getAttribute('data-action') === 'wo-continue')[0];
  const opsClose = opsCard.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.equal(opsContinue.classList.contains('hd-btn-primary'), false, 'continue CTA must be demoted on non-code contract gap');
  assert.equal(opsClose.classList.contains('hd-btn-primary'), true, 'close CTA must be primary on non-code contract gap');
  assert.equal(opsClose.textContent, '确认结论并关闭');

  const doaCard = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_merged_doa')[0];
  const doaRework = doaCard.findAll((n) => n.getAttribute('data-action') === 'wo-write-direction')[0];
  const doaClose = doaCard.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.equal(doaRework.classList.contains('hd-btn-primary'), false, 'rework CTA must be demoted when relatedMergedPr exists');
  assert.equal(doaClose.classList.contains('hd-btn-primary'), true, 'close CTA must be primary when relatedMergedPr exists');
  assert.equal(doaClose.textContent, '确认已完结并关闭');
});

test('HumanDecisionsUi humanizes EXECUTION_MODE_ESCALATION_BLOCKED and demotes dead-end rework CTA (#1553)', async () => {
  const h = createHarness(async (url) => {
    if (url.startsWith('/api/decisions')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            decisions: [{
              id: 'wo_att_esc_blocked',
              decisionId: 'wo_att_esc_blocked',
              status: 'pending',
              category: 'other',
              sourceKind: 'work_order',
              workOrderId: 'wo_esc_1',
              title: 'ops(home-dell-7400): verify Xiaomi TV ADB foreground app',
              decisionBrief: {
                decisionKind: 'approval_or_choice',
                whyNeedYou: '绑定为 executionMode=readonly，Hub 门禁禁止在 continuation 中提权为 autopilot (EXECUTION_MODE_ESCALATION_BLOCKED)，且 LEAD_TRIAGE_HANDBACK_SCOPE_DENIED。',
                whatToDo: '请查看交付详情。',
              },
              actionTarget: { kind: 'work_order_decision', workOrderId: 'wo_esc_1', roomId: 'r1', decisionKind: 'approval_or_choice', canRework: true, canResolve: true },
            }],
          };
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const card = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_att_esc_blocked')[0];
  const text = card.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.equal(/EXECUTION_MODE_ESCALATION_BLOCKED|LEAD_TRIAGE_HANDBACK_SCOPE_DENIED/.test(text), false, 'raw internal error codes must be humanized');
  assert.match(text, /只读模式派发.*允许执行/);
  const reworkBtn = card.findAll((n) => n.getAttribute('data-action') === 'wo-write-direction')[0];
  const closeBtn = card.findAll((n) => n.getAttribute('data-action') === 'wo-resolve')[0];
  assert.equal(reworkBtn.classList.contains('hd-btn-primary'), false, 'dead-end rework button must be demoted');
  assert.equal(closeBtn.classList.contains('hd-btn-primary'), true, 'close button must be primary');
});

test('HumanDecisionsUi renders clear type pills, prioritizes PR/design decisions above stale/merged noise, and marks low-priority cards (#1409)', async () => {
  const staleIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  const nowIso = new Date().toISOString();
  const h = createHarness(async (url) => {
    if (url.startsWith('/api/decisions')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            decisions: [
              {
                id: 'wo_merged_noise',
                decisionId: 'wo_merged_noise',
                status: 'pending',
                category: 'other',
                sourceKind: 'work_order',
                workOrderId: 'wo_n1',
                title: 'Old DOA attempt',
                relatedMergedPr: { issueNumber: 1319, prNumber: 1334, workOrderId: 'wo_m1' },
                updatedAt: nowIso,
                actionTarget: { kind: 'work_order_decision', workOrderId: 'wo_n1', roomId: 'r1', canResolve: true },
              },
              {
                id: 'wo_audit_card',
                decisionId: 'wo_audit_card',
                status: 'pending',
                category: 'other',
                sourceKind: 'work_order',
                workOrderId: 'wo_a1',
                title: '核查 stackchan 日志',
                titleTags: ['Readonly Audit'],
                updatedAt: nowIso,
                actionTarget: { kind: 'work_order_decision', workOrderId: 'wo_a1', roomId: 'r1', canResolve: true },
              },
              {
                id: 'dec_design_1',
                decisionId: 'dec_design_1',
                status: 'pending',
                category: 'design_choice',
                title: '选择摄像头 UI 方案',
                options: [{ id: 'a', label: '方案 A', style: 'primary' }],
                updatedAt: nowIso,
              },
              {
                id: 'wo_l3_top',
                decisionId: 'wo_l3_top',
                status: 'pending',
                category: 'l3_merge',
                sourceKind: 'work_order',
                workOrderId: 'wo_l3',
                prNumber: 1410,
                headSha: 'abcdef1234567890',
                title: 'Approve L3 merge',
                updatedAt: staleIso,
                actionTarget: { kind: 'work_order_l3', workOrderId: 'wo_l3', roomId: 'r1', headSha: 'abcdef1234567890', canResolve: true },
              },
            ],
          };
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const cards = backdrop.findAll((n) => n.classList.contains('hd-card'));
  assert.deepEqual(
    cards.map((c) => c.getAttribute('data-decision-id')),
    ['wo_l3_top', 'dec_design_1', 'wo_audit_card', 'wo_merged_noise'],
  );
  const pillKinds = cards.map((c) => c.findAll((n) => n.classList.contains('hd-type-pill'))[0]?.getAttribute('data-hd-type-kind'));
  assert.deepEqual(pillKinds, ['pr_merge', 'design', 'readonly_audit', 'work_order']);
  assert.equal(cards[0].findAll((n) => n.classList.contains('hd-type-pill'))[0].textContent, 'PR 合并 #1410');
  assert.equal(cards[1].findAll((n) => n.classList.contains('hd-type-pill'))[0].textContent, '方案拍板');
  assert.equal(cards[2].findAll((n) => n.classList.contains('hd-type-pill'))[0].textContent, '只读审计');
  assert.equal(cards[0].classList.contains('is-low-priority'), false, 'L3 merge approval must never be marked low-priority even if older than 24h');
  assert.equal(cards[3].classList.contains('is-low-priority'), true, 'already-merged noise card must be marked low-priority');
});

test('HumanDecisionsUi renders 复制内容 button on Chief handoff cards and copies full untruncated prompt (#1430)', async () => {
  const copied = [];
  const h = createHarness(async (url) => {
    if (url.startsWith('/api/decisions')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            decisions: [{
              id: 'dec_chh_copy',
              decisionId: 'dec_chh_copy',
              status: 'pending',
              category: 'chief_handoff',
              chiefHandoffRunId: 'chh_demo_1',
              title: '转交 Chief · 修复电视音量语音控制',
              summary: '来源：StackChan · 需由已登录 Hub 账号批准后派发给 Chief 执行\n\n截断预览…',
              copyText: '完整排查上下文：1. smart_home_control 需支持 volume_up/volume_down；2. button.press 校验。',
              options: [
                { id: 'allowed-once', label: '批准转交 Chief', style: 'primary' },
                { id: 'rejected', label: '拒绝', style: 'danger' },
              ],
            }],
          };
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  h.windowObj.navigator = { clipboard: { writeText: async (txt) => { copied.push(txt); } } };
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];
  const copyBtn = backdrop.findAll((n) => n.getAttribute('data-action') === 'copy-decision')[0];
  assert.ok(copyBtn, '复制内容 button must render on Chief handoff card');
  assert.equal(copyBtn.textContent, '复制内容');
  copyBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(copied, ['完整排查上下文：1. smart_home_control 需支持 volume_up/volume_down；2. button.press 校验。']);
  assert.equal(h.api.getState().feedback?.type, 'success');
  assert.match(h.api.getState().feedback?.text || '', /已复制内容/);
  assert.equal(h.api.getState().pendingCount, 1, 'copying must not dismiss or mutate the pending decision');
});

test('executeBulkCleanup surfaces localized warning on 409 DECISION_NOT_REQUIRED and concrete error reasons on 409 STALE/504 timeout (#1413)', async () => {
  const h = createHarness(async () => ({ ok: true, status: 200, async json() { return { ok: true, decisions: [] }; } }));
  const staleIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  const makeCandidate = (id) => ({
    decisionId: `wo_att_${id}`,
    workOrderId: id,
    status: 'pending',
    category: 'other',
    createdAt: staleIso,
    updatedAt: staleIso,
    actionTarget: {
      kind: 'work_order_decision',
      roomId: 's_old',
      workOrderId: id,
      expectedUpdatedAt: staleIso,
      expectedDecisionVersion: 0,
      canResolve: true,
    },
  });

  // 1. 409 DECISION_NOT_REQUIRED -> clear warning (already closed/superseded), not opaque error
  const fb1 = [];
  const r1 = await h.filterApi.executeBulkCleanup([makeCandidate('wo_done')], {
    submittingIds: new Set(),
    renderDrawer: () => {},
    postJson: async () => ({ res: { ok: false, status: 409 }, data: { code: 'DECISION_NOT_REQUIRED', error: 'This work order is not awaiting a human decision.' } }),
    setFeedback: (type, text) => fb1.push({ type, text }),
    refresh: async () => {},
  });
  assert.deepEqual({ ...r1 }, { closed: 0, skipped: 1 });
  assert.equal(fb1[0]?.type, 'warning');
  assert.match(fb1[0]?.text || '', /已无需拍板/);

  // 2. 504 timeout -> concrete localized timeout error
  const fb2 = [];
  const r2 = await h.filterApi.executeBulkCleanup([makeCandidate('wo_timeout')], {
    submittingIds: new Set(),
    renderDrawer: () => {},
    postJson: async () => ({ res: { ok: false, status: 504 }, data: null }),
    setFeedback: (type, text) => fb2.push({ type, text }),
    refresh: async () => {},
  });
  assert.deepEqual({ ...r2 }, { closed: 0, skipped: 1 });
  assert.equal(fb2[0]?.type, 'error');
  assert.match(fb2[0]?.text || '', /繁忙或超时/);

  // 3. 409 STALE_HUMAN_DECISION -> concrete stale reason
  const fb3 = [];
  await h.filterApi.executeBulkCleanup([makeCandidate('wo_stale')], {
    submittingIds: new Set(),
    renderDrawer: () => {},
    postJson: async () => ({ res: { ok: false, status: 409 }, data: { code: 'STALE_HUMAN_DECISION' } }),
    setFeedback: (type, text) => fb3.push({ type, text }),
    refresh: async () => {},
  });
  assert.equal(fb3[0]?.type, 'error');
  assert.match(fb3[0]?.text || '', /状态刚发生变化/);
});

test('HumanDecisionsUi localizes stale_review_base and already_merged mergeDispatch feedback without leaking raw reason codes (#1419)', async () => {
  const fullSha = 'a'.repeat(40);
  const updatedAt = '2026-12-31T01:00:00.000Z';
  const decisions = [{
    decisionId: 'wo_l3_stale_1',
    workOrderId: 'wo_l3_stale_1',
    status: 'pending',
    category: 'l3_merge',
    title: 'L3 Merge PR #1376',
    summary: 'Approve PR #1376',
    sourceSessionId: 's_chief',
    prNumber: 1376,
    headSha: fullSha,
    createdAt: updatedAt,
    updatedAt,
    options: [{ id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' }],
    actionTarget: {
      kind: 'work_order_l3',
      roomId: 's_chief',
      workOrderId: 'wo_l3_stale_1',
      headSha: fullSha,
      expectedUpdatedAt: updatedAt,
      expectedDecisionVersion: 1,
      canResolve: true,
    },
  }];
  let nextResponse = {
    ok: true,
    workOrder: { roomId: 's_chief', workOrderId: 'wo_l3_stale_1', verificationStatus: 'verifying' },
    mergeDispatch: { dispatched: false, reason: 'stale_review_base', reverificationTriggered: true, verificationStatus: 'verifying' },
  };
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return { ok: true, status: 200, async json() { return { ok: true, pendingCount: decisions.length, decisions }; } };
    }
    if (url === '/api/super-master/work-orders/wo_l3_stale_1/decision') {
      return { ok: true, status: 200, async json() { return nextResponse; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  h.api.open();
  await new Promise((r) => setImmediate(r));
  const backdrop = h.body.findAll((n) => n.id === 'human-decisions-drawer-backdrop')[0];

  // 1. stale_review_base with reverificationTriggered -> warning tone, clear Chinese copy, zero raw snake_case code
  backdrop.findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'warning');
  assert.match(h.api.getState().feedback?.text || '', /目标分支已有新提交.*重新发起.*独立审校/);
  assert.equal(/stale_review_base/.test(h.api.getState().feedback?.text || ''), false);

  // 2. already_merged / reconciledExternalMerge -> success tone
  nextResponse = {
    ok: true,
    workOrder: { roomId: 's_chief', workOrderId: 'wo_l3_stale_1', verificationStatus: 'merged_externally' },
    mergeDispatch: { dispatched: false, reason: 'already_merged', reconciledExternalMerge: true },
  };
  backdrop.findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'success');
  assert.match(h.api.getState().feedback?.text || '', /已在 GitHub 合并.*无需重复合并/);
  assert.equal(/already_merged/.test(h.api.getState().feedback?.text || ''), false);

  // 3. Direct helper check for other internal reasons and P1-2 non-verifying statuses
  const hostUnavailable = h.filterApi.formatMergeDispatchFeedback(
    { dispatched: false, reason: 'no_capable_merge_host' },
    { verificationStatus: 'escalated' },
    { isL3: true },
  );
  assert.equal(hostUnavailable.tone, 'warning');
  assert.equal(/no_capable_merge_host/.test(hostUnavailable.text), false);

  for (const reason of ['stale_review_base', 'missing_independent_review_for_base']) {
    for (const payload of [
      { dispatched: false, reason, verificationStatus: 'rejected' },
      { dispatched: false, reason, reworkTriggered: true, verificationStatus: 'pending_delivery' },
      { dispatched: false, reason, reworkTriggered: true },
    ]) {
      const rejectedFb = h.filterApi.formatMergeDispatchFeedback(
        payload,
        { verificationStatus: payload.verificationStatus || '' },
        { isL3: true },
      );
      assert.equal(rejectedFb.tone, 'warning');
      assert.match(rejectedFb.text, /转入返工处理/);
      assert.equal(/重新发起.*独立审校|排入最新基线重审队列/.test(rejectedFb.text), false);
    }

    const triageFb = h.filterApi.formatMergeDispatchFeedback(
      { dispatched: false, reason, verificationStatus: 'needs_lead_triage' },
      { verificationStatus: 'needs_lead_triage' },
      { isL3: true },
    );
    assert.equal(triageFb.tone, 'warning');
    assert.match(triageFb.text, /异常排查队列/);
    assert.equal(/重新发起.*独立审校/.test(triageFb.text), false);

    const verifyingFb = h.filterApi.formatMergeDispatchFeedback(
      { dispatched: false, reason, reverificationTriggered: true, verificationStatus: 'verifying' },
      { verificationStatus: 'verifying' },
      { isL3: true },
    );
    assert.equal(verifyingFb.tone, 'warning');
    assert.match(verifyingFb.text, /重新发起基于最新基线的独立审校/);
  }
});
