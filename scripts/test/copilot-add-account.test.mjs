import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const composerMenusSrc = fs.readFileSync(path.join(root, 'web', 'composer-menus.js'), 'utf8');
const copilotAuthSrc = fs.readFileSync(path.join(root, 'web', 'copilot-auth.js'), 'utf8');

class FakeClassList {
  constructor(initial = '') {
    this.set = new Set(String(initial).split(/\s+/).filter(Boolean));
  }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) { this.set.add(name); return true; }
    this.set.delete(name); return false;
  }
  contains(name) { return this.set.has(name); }
  toString() { return [...this.set].join(' '); }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.attrs = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this._textContent = '';
    this.value = '';
    this.disabled = false;
    this.id = '';
    this.title = '';
    this.type = '';
    this.href = '';
    this.target = '';
    this.rel = '';
    this.classList = new FakeClassList();
  }
  get textContent() {
    if (!this.children.length) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    this.children = [];
  }
  get className() { return this.classList.toString(); }
  set className(val) { this.classList = new FakeClassList(val); }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k === 'id') this.id = String(v);
    if (k === 'class') this.className = String(v);
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { for (const n of nodes) if (n) this.children.push(n); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  click() {
    const ev = { stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
    for (const fn of this.listeners.get('click') || []) fn(ev);
    return ev;
  }
  focus() { this.focused = true; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const match = (el) => {
      if (sel.startsWith('#')) return el.id === sel.slice(1);
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
      return el.tagName.toLowerCase() === sel.toLowerCase();
    };
    const walk = (el) => {
      for (const c of el.children) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function makeDomEnv() {
  const document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    addEventListener: () => {},
  };
  const window = { document };
  return {
    window,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    URL,
    Intl,
    Date,
    Math,
    Number,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    JSON,
    RegExp,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
  };
}

function loadComposerMenus() {
  const env = makeDomEnv();
  vm.runInNewContext(composerMenusSrc, env, { filename: 'web/composer-menus.js' });
  return { env, HubComposerMenus: env.window.HubComposerMenus };
}

function loadCopilotAuth() {
  const env = makeDomEnv();
  vm.runInNewContext(copilotAuthSrc, env, { filename: 'web/copilot-auth.js' });
  return { env, CopilotAuthController: env.window.CopilotAuthController };
}

function makeQuotaDom(doc) {
  const group = doc.createElement('div');
  const arc = doc.createElement('circle');
  arc.className = 'copilot-quota-arc';
  const heading = doc.createElement('div');
  heading.id = 'copilot-quota-heading';
  const details = doc.createElement('div');
  details.className = 'copilot-quota-details';
  group.append(arc, heading, details);
  const menu = doc.createElement('div');
  menu.append(group);
  const button = doc.createElement('button');
  button.setAttribute('aria-expanded', 'true');
  return { group, details, menu, button };
}

test('composer menu renders "添加 Copilot 账号" only for online capable copilot-cli hosts and wires click', () => {
  const { env, HubComposerMenus } = loadComposerMenus();
  const { group, details, menu, button } = makeQuotaDom(env.document);
  const added = [];
  const section = HubComposerMenus.createCopilotQuotaSection({
    group,
    menu,
    button,
    onSelectAccount: async () => {},
    onAddAccount: (session, host) => added.push({ sessionId: session.sessionId, hostId: host.hostId }),
  });

  const session = { sessionId: 's-1', hostId: 'host-ci', copilotAccount: '' };
  const capableHost = {
    hostId: 'host-ci',
    displayName: 'japanest-ci-running',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { copilotAuthDeviceLogin: true },
    copilotAccounts: { activeAccount: 'cloga', accounts: [{ login: 'cloga', host: 'https://github.com' }] },
  };

  section.render({ key: 'k1', host: capableHost, session }, '执行模式：Autopilot');
  const addBtn = details.querySelector('#composer-copilot-add-account-btn');
  assert.ok(addBtn, 'capable online copilot-cli host must render add-account button');
  assert.match(addBtn.textContent, /添加 Copilot 账号/);

  const ev = addBtn.click();
  assert.equal(ev.stopped, true, 'click must stop propagation inside composer menu');
  assert.equal(menu.classList.contains('hidden'), true, 'clicking add-account must close the composer menu');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(added, [{ sessionId: 's-1', hostId: 'host-ci' }]);

  // Re-open menu and verify non-capable, offline, and DSH hosts hide the button.
  menu.classList.remove('hidden');
  for (const [label, host] of [
    ['offline', { ...capableHost, online: false }],
    ['missing capability', { ...capableHost, controlPlane: {} }],
    ['dsh adapter', { ...capableHost, adapterType: 'dsh' }],
  ]) {
    section.render({ key: 'k1', host, session }, '执行模式：Autopilot');
    assert.equal(
      details.querySelector('#composer-copilot-add-account-btn'),
      null,
      `${label} must not render add-account button`,
    );
  }
});

test('CopilotAuthController.openAddAccount starts proactive login on healthy session and survives syncFromMessages', async () => {
  const { env, CopilotAuthController } = loadCopilotAuth();
  const calls = [];
  let refreshCount = 0;
  let renderCount = 0;
  let pollResponse = {
    status: 'code_ready',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };

  const host = {
    hostId: 'host-ci',
    displayName: 'japanest-ci-running',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { copilotAuthDeviceLogin: true },
  };

  const controller = new CopilotAuthController({
    api: async (url, opts) => {
      calls.push({ url, method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/login')) {
        return { operationId: '11111111-1111-4111-8111-111111111111', expiresAt: new Date(Date.now() + 60_000).toISOString() };
      }
      if (url.includes('/operations/')) return pollResponse;
      return {};
    },
    isOwner: () => true,
    onChange: () => { renderCount += 1; },
    getHost: (id) => (id === 'host-ci' ? host : null),
    refreshHosts: async () => { refreshCount += 1; },
    pollMs: 10,
  });

  assert.equal(typeof controller.openAddAccount, 'function', 'CopilotAuthController must expose openAddAccount');
  await controller.openAddAccount({ sessionId: 's-1', hostId: 'host-ci' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/copilot-auth/hosts/host-ci/login');
  assert.deepEqual(calls[0].body, { sessionId: 's-1' });
  assert.equal(controller.hasCards('s-1'), true);

  // Wait for code_ready poll
  await new Promise((r) => setTimeout(r, 35));
  controller.syncFromMessages({ sessionId: 's-1', messages: [], sessionHostId: 'host-ci' });
  assert.equal(controller.hasCards('s-1'), true, 'proactive card must survive syncFromMessages on healthy session');

  const container = env.document.createElement('div');
  controller.renderTo(container, 's-1');
  const codeEl = container.querySelector('.github-device-code');
  assert.ok(codeEl, 'device code must render');
  assert.equal(codeEl.textContent, 'ABCD-1234');
  const subtitle = container.querySelector('.mcp-auth-card-subtitle');
  assert.ok(subtitle && !subtitle.textContent.includes('登录已失效'), 'proactive card must not claim login expired');

  // Transition to succeeded
  pollResponse = { status: 'succeeded' };
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(refreshCount >= 1, 'succeeded must refresh hosts');
  assert.ok(renderCount >= 2);

  const doneContainer = env.document.createElement('div');
  controller.renderTo(doneContainer, 's-1');
  const doneTitle = doneContainer.querySelector('.mcp-auth-card-title');
  assert.match(doneTitle.textContent, /已添加 Copilot 账号/);
  const buttons = doneContainer.querySelectorAll('button').map((b) => b.textContent);
  assert.ok(buttons.includes('刷新账号列表'), 'succeeded proactive card must offer manual refresh button');
  assert.ok(buttons.includes('关闭'));

  controller.destroy();
});

test('CopilotAuthController.openAddAccount is blocked for non-owner and retains failed card across syncFromMessages', async () => {
  const { env, CopilotAuthController } = loadCopilotAuth();
  const calls = [];
  const host = {
    hostId: 'host-ci',
    displayName: 'japanest-ci-running',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { copilotAuthDeviceLogin: true },
  };

  const nonOwner = new CopilotAuthController({
    api: async (url) => { calls.push(url); return {}; },
    isOwner: () => false,
    onChange: () => {},
    getHost: () => host,
    pollMs: 10,
  });
  await nonOwner.openAddAccount({ sessionId: 's-1', hostId: 'host-ci' });
  assert.equal(calls.length, 0);
  assert.equal(nonOwner.hasCards('s-1'), false);

  const ownerFail = new CopilotAuthController({
    api: async () => {
      const err = new Error('busy');
      err.data = { error: 'host_busy' };
      throw err;
    },
    isOwner: () => true,
    onChange: () => {},
    getHost: () => host,
    pollMs: 10,
  });
  await ownerFail.openAddAccount({ sessionId: 's-1', hostId: 'host-ci' });
  ownerFail.syncFromMessages({ sessionId: 's-1', messages: [], sessionHostId: 'host-ci' });
  assert.equal(ownerFail.hasCards('s-1'), true, 'failed proactive card must remain visible after syncFromMessages');

  const container = env.document.createElement('div');
  ownerFail.renderTo(container, 's-1');
  assert.ok(container.querySelector('.mcp-auth-card-error'), 'error message must remain visible');
  ownerFail.destroy();
});
