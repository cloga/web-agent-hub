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

  // 1. work_order_l3 mergeDispatch.dispatched === false -> error feedback with reason (never false green success)
  backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'wo_l3_disp')[0]
    .findAll((n) => n.getAttribute('data-option-id') === 'approve')[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.api.getState().feedback?.type, 'error');
  assert.match(h.api.getState().feedback?.text || '', /no_capable_merge_host/);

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

test('HumanDecisionsUi renders 1-2 sentence descriptions up to 5 lines and sets title tooltip only for long summaries (#1335)', async () => {
  const css = fs.readFileSync(path.join(root, 'web', 'human-decisions-ui.css'), 'utf8');
  assert.match(css, /\.hd-card-summary\s*\{[^}]*-webkit-line-clamp:\s*5\s*;/s);

  const longSummary = '在 cloga/web-agent-hub 中为 StackChan 屏幕实现低侵入的 Wi-Fi 信号强度（0–4 格 + RSSI）与连接状态角标显示，兼顾设备主屏与伴随屏（/stage），零额外网络轮询与语音延迟影响。 PR #1325 命中 L3 风险，等待人工批准。';
  const shortSummary = 'PR #101 命中 L3 风险，等待人工批准。';
  const h = createHarness(async (url) => {
    if (url === '/api/decisions?status=all') {
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            pendingCount: 2,
            decisions: [
              { decisionId: 'dec_long', status: 'pending', category: 'l3_merge', title: 'Wi-Fi badge PR #1325', summary: longSummary, options: [] },
              { decisionId: 'dec_short', status: 'pending', category: 'l3_merge', title: 'PR #101', summary: shortSummary, options: [] },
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
  const longEl = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_long')[0]
    .findAll((n) => n.classList.contains('hd-card-summary'))[0];
  const shortEl = backdrop.findAll((n) => n.getAttribute('data-decision-id') === 'dec_short')[0]
    .findAll((n) => n.classList.contains('hd-card-summary'))[0];
  assert.equal(longEl.textContent, longSummary);
  assert.equal(longEl.getAttribute('title'), longSummary);
  assert.equal(shortEl.textContent, shortSummary);
  assert.equal(shortEl.getAttribute('title'), null);
});


