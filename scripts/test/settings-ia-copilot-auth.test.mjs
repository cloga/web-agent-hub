import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
const adminConsoleJs = fs.readFileSync(path.join(root, 'web', 'admin-console.js'), 'utf8');
const copilotAuthJs = fs.readFileSync(path.join(root, 'web', 'copilot-auth.js'), 'utf8');
const composerMenusJs = fs.readFileSync(path.join(root, 'web', 'composer-menus.js'), 'utf8');

function createFakeDom() {
  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...cls) { for (const c of cls) if (c) this.set.add(c); this.sync(); }
    remove(...cls) { for (const c of cls) this.set.delete(c); this.sync(); }
    toggle(c, force) {
      const on = force === undefined ? !this.set.has(c) : Boolean(force);
      if (on) this.set.add(c); else this.set.delete(c);
      this.sync();
      return on;
    }
    contains(c) { return this.set.has(c); }
    sync() { this.el._className = [...this.set].join(' '); }
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this._className = '';
      this._textContent = '';
      this.value = '';
      this.disabled = false;
      this.href = '';
      this.target = '';
      this.rel = '';
      this.id = '';
      this.type = '';
      this.title = '';
      this.tabIndex = 0;
    }
    get className() { return this._className; }
    set className(v) {
      this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
      this.classList.sync();
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') this._textContent += n;
        else if (n) { n.parentNode = this; this.children.push(n); }
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatch(type, ev = {}) {
      const event = { target: this, stopPropagation() {}, preventDefault() {}, ...ev };
      for (const fn of this.listeners.get(type) || []) await fn(event);
    }
    click() { return this.dispatch('click'); }
    findAll(pred, out = []) {
      for (const c of this.children) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
      return out;
    }
    find(pred) { return this.findAll(pred)[0] || null; }
    querySelector(sel) {
      if (sel.startsWith('#')) return this.find((el) => el.id === sel.slice(1));
      if (sel.startsWith('.')) return this.find((el) => el.classList.contains(sel.slice(1)));
      return this.find((el) => el.tagName === sel.toUpperCase());
    }
    querySelectorAll(sel) {
      if (sel.startsWith('.')) return this.findAll((el) => el.classList.contains(sel.slice(1)));
      return this.findAll((el) => el.tagName === sel.toUpperCase());
    }
  }

  const document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => { const el = new FakeElement('#text'); el._textContent = String(text); return el; },
    addEventListener() {},
  };
  return { document, FakeElement };
}

function loadCopilotAuth(document) {
  const win = { document, navigator: { clipboard: { writeText: async () => {} } } };
  const ctx = vm.createContext({
    window: win, document, navigator: win.navigator, URL, Date, Map, Set, Promise,
    setTimeout, clearTimeout, encodeURIComponent, JSON, Array, Object, String, Boolean, Number,
  });
  vm.runInContext(copilotAuthJs, ctx);
  return win;
}

function loadComposerMenus(document) {
  const win = { document };
  const ctx = vm.createContext({
    window: win, globalThis: win, document, Intl, Date, Map, Set, Promise,
    JSON, Array, Object, String, Boolean, Number, Math, RegExp,
  });
  vm.runInContext(composerMenusJs, ctx);
  return win.HubComposerMenus;
}

test('4-Tab settings modal HTML & Owner/non-Owner gating structure', () => {
  // 4 top-level tabs exist with expected labels
  assert.match(html, /id="tab-btn-appearance"[\s\S]*?外观与品牌/);
  assert.match(html, /id="tab-btn-agents"[\s\S]*?Agent 节点/);
  assert.match(html, /id="tab-btn-auth"[\s\S]*?账号与认证/);
  assert.match(html, /id="tab-btn-passkeys"[\s\S]*?成员与设备/);

  // Obsolete #admin-agent-shortcuts removed; #fleet-health-panel stays in #tab-panel-agents
  assert.doesNotMatch(html, /id="admin-agent-shortcuts"/);
  const agentsPanelMatch = html.match(/<div id="tab-panel-agents"[\s\S]*?<div id="tab-panel-auth"/);
  assert.ok(agentsPanelMatch, '#tab-panel-agents precedes #tab-panel-auth');
  assert.match(agentsPanelMatch[0], /id="fleet-health-panel"/);
  assert.match(agentsPanelMatch[0], /<details id="admin-add-agent-details" class="ws-acl-details admin-add-agent-details">/);
  assert.doesNotMatch(agentsPanelMatch[0], /<details id="admin-add-agent-details"[^>]*\bopen\b/);
  assert.match(agentsPanelMatch[0], /id="agent-onboarding-link"/);

  // Auth tab has 3 subtabs and 3 isolated pane wrappers
  const authPanelMatch = html.match(/<div id="tab-panel-auth"[\s\S]*?<div id="tab-panel-passkeys"/);
  assert.ok(authPanelMatch, '#tab-panel-auth precedes #tab-panel-passkeys');
  assert.match(authPanelMatch[0], /id="admin-auth-subtabs"[^>]*role="tablist"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-copilot"[^>]*data-auth-subtab="copilot"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-github"[^>]*data-auth-subtab="github"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-azure"[^>]*data-auth-subtab="azure"/);
  assert.match(authPanelMatch[0], /id="auth-pane-copilot"[\s\S]*?id="copilot-auth-panel"/);
  assert.match(authPanelMatch[0], /id="auth-pane-github" class="hidden"[\s\S]*?id="github-auth-panel"/);
  assert.match(authPanelMatch[0], /id="auth-pane-azure" class="hidden"[\s\S]*?id="azure-auth-panel"/);

  // Owner vs non-Owner tab gating & default Copilot account moved out of loadAdminAgents
  assert.match(adminConsoleJs, /els\.tabBtnAuth\?\.classList\.toggle\('hidden',\s*!isOwner\)/);
  assert.match(adminConsoleJs, /function switchAdminAuthSubtab\(subtab\)/);
  assert.match(adminConsoleJs, /成员与目录权限/);
  assert.doesNotMatch(adminConsoleJs, /默认 Copilot 账号（新会话继承）/);
  assert.doesNotMatch(appJs, /默认 Copilot 账号（新会话继承）/);
});

test('CopilotAuthSettingsPanel: sessionless device-code login, polling to completed, refresh, and default account PATCH', async () => {
  const { document } = createFakeDom();
  const { CopilotAuthSettingsPanel } = loadCopilotAuth(document);
  const rootEl = document.createElement('section');
  const calls = [];
  let allowComplete = false;
  let refreshCount = 0;
  const hosts = [
    {
      hostId: 'win-copilot-1', displayName: 'Win Copilot', adapterType: 'copilot-cli', online: true,
      controlPlane: { copilotAuthDeviceLogin: true },
      defaultCopilotAccount: '',
      copilotAccounts: { activeAccount: 'alice', accounts: [{ login: 'alice' }, { login: 'bob' }] },
    },
    {
      hostId: 'offline-copilot', displayName: 'Offline Box', adapterType: 'copilot-cli', online: false,
      controlPlane: { copilotAuthDeviceLogin: true },
    },
    {
      hostId: 'old-copilot', displayName: 'Old Worker', adapterType: 'copilot-cli', online: true,
      controlPlane: { copilotAuthDeviceLogin: false },
    },
    {
      hostId: 'dsh-node', displayName: 'DSH Node', adapterType: 'dsh', online: true,
    },
  ];

  const panel = new CopilotAuthSettingsPanel({
    root: rootEl,
    isOwner: () => true,
    getHosts: () => hosts,
    refreshHosts: async () => { refreshCount += 1; },
    pollMs: 10,
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url, method: opts.method || 'GET', body });
      if (url.endsWith('/login')) return { operationId: 'op-123', expiresAt: new Date(Date.now() + 60000).toISOString() };
      if (url.includes('/operations/op-123')) {
        if (!allowComplete) return { status: 'code_ready', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' };
        return { status: 'completed' };
      }
      return { ok: true };
    },
  });

  await panel.load({ focusHostId: 'win-copilot-1' });
  const cards = rootEl.querySelectorAll('.copilot-settings-card');
  assert.equal(cards.length, 3, 'renders only copilot-cli hosts, excluding DSH');
  assert.equal(cards[0].classList.contains('is-focused'), true, 'highlights focusHostId');
  assert.equal(cards[0].querySelector('.auth-status')?.dataset.state, 'positive', 'online badge uses positive green dot state');
  assert.equal(cards[1].querySelector('.auth-status')?.dataset.state, undefined, 'offline badge omits positive state');
  assert.match(cards[1].textContent, /宿主机离线，上线后可添加账号/);
  assert.match(cards[2].textContent, /请升级 Copilot Worker 以支持网页设备码登录/);

  // Test default Copilot account PATCH
  const sel = cards[0].find((el) => el.tagName === 'SELECT');
  assert.ok(sel);
  sel.value = 'bob';
  await sel.dispatch('change');
  const patchCall = calls.find((c) => c.method === 'PATCH');
  assert.ok(patchCall, 'PATCH /api/agents/manage/:id invoked');
  assert.equal(patchCall.url, '/api/agents/manage/win-copilot-1');
  assert.deepEqual(patchCall.body, { defaultCopilotAccount: 'bob' });
  assert.equal(hosts[0].defaultCopilotAccount, 'bob');

  // Test sessionless device-code login flow
  const addBtn = rootEl.querySelectorAll('.copilot-settings-card')[0]
    .find((el) => el.tagName === 'BUTTON' && el.textContent === '添加 Copilot 账号');
  assert.equal(addBtn.disabled, false);
  await addBtn.click();
  const loginCall = calls.find((c) => c.url === '/api/copilot-auth/hosts/win-copilot-1/login');
  assert.ok(loginCall, 'POST /login invoked');
  assert.deepEqual(loginCall.body, {}, 'login payload is sessionless {}');

  await new Promise((r) => setTimeout(r, 30));
  const codeEl = rootEl.find((el) => el.classList.contains('github-device-code'));
  const linkEl = rootEl.find((el) => el.tagName === 'A');
  assert.equal(codeEl?.textContent, 'ABCD-1234');
  assert.equal(linkEl?.href, 'https://github.com/login/device');

  allowComplete = true;
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(refreshCount >= 2, 'refreshHosts called on completion');
  assert.match(rootEl.textContent, /登录成功/);
  panel.destroy();
  assert.equal(rootEl.children.length, 0);
});

test('CopilotAuthSettingsPanel: rejects untrusted verificationUri and supports cancel', async () => {
  const { document } = createFakeDom();
  const { CopilotAuthSettingsPanel } = loadCopilotAuth(document);
  const rootEl = document.createElement('section');
  const cancelledUrls = [];
  let mode = 'untrusted';
  const hosts = [{
    hostId: 'h1', displayName: 'Host 1', adapterType: 'copilot-cli', online: true,
    controlPlane: { copilotAuthDeviceLogin: true },
  }];

  const panel = new CopilotAuthSettingsPanel({
    root: rootEl,
    isOwner: () => true,
    getHosts: () => hosts,
    pollMs: 10,
    api: async (url) => {
      if (url.endsWith('/login')) return { operationId: 'op-evil', expiresAt: new Date(Date.now() + 60000).toISOString() };
      if (url.endsWith('/cancel')) { cancelledUrls.push(url); return { cancelDelivered: true }; }
      if (mode === 'untrusted') return { status: 'code_ready', userCode: 'WXYZ-9999', verificationUri: 'https://evil.example/login/device' };
      return { status: 'code_ready', userCode: 'WXYZ-9999', verificationUri: 'https://github.com/login/device' };
    },
  });

  await panel.load();
  await rootEl.find((el) => el.tagName === 'BUTTON' && el.textContent === '添加 Copilot 账号').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rootEl.find((el) => el.tagName === 'A'), null, 'untrusted URI must not render anchor');
  assert.match(rootEl.textContent, /不受信任/);

  // Now test cancel flow
  mode = 'trusted';
  await rootEl.find((el) => el.tagName === 'BUTTON' && el.textContent === '添加 Copilot 账号').click();
  await new Promise((r) => setTimeout(r, 25));
  const cancelBtn = rootEl.find((el) => el.tagName === 'BUTTON' && el.textContent === '取消');
  assert.ok(cancelBtn, 'cancel button rendered while active');
  await cancelBtn.click();
  assert.deepEqual(cancelledUrls, ['/api/copilot-auth/hosts/h1/operations/op-evil/cancel']);
  assert.match(rootEl.textContent, /已取消登录/);
  panel.destroy();
});

test('Composer quota section gates 添加 / 管理 Copilot 账号 → button to Owner + copilot-cli', async () => {
  const { document } = createFakeDom();
  const { createCopilotQuotaSection } = loadComposerMenus(document);

  const makeFixture = (ownerFlag) => {
    const group = document.createElement('div');
    const arc = document.createElement('circle'); arc.className = 'copilot-quota-arc';
    const heading = document.createElement('span'); heading.id = 'copilot-quota-heading';
    const details = document.createElement('div'); details.className = 'copilot-quota-details';
    group.append(arc, heading, details);
    const menu = document.createElement('div'); // open (no hidden class)
    const button = document.createElement('button');
    let managedHost = null;
    let closed = false;
    const section = createCopilotQuotaSection({
      group, menu, button,
      isOwner: () => ownerFlag,
      closeMenus: () => { closed = true; },
      onManageAccounts: (host) => { managedHost = host; },
    });
    return { group, details, section, getResult: () => ({ managedHost, closed }) };
  };

  // Owner + copilot-cli -> shown & triggers callback + closes menu
  const f1 = makeFixture(true);
  const copilotHost = { hostId: 'cp-1', adapterType: 'copilot-cli', online: true };
  f1.section.render({ host: copilotHost, session: { sessionId: 's1' }, key: 'k1' }, 'Autopilot');
  const btn1 = f1.details.querySelector('#composer-copilot-manage-accounts-btn');
  assert.ok(btn1, 'button visible for Owner + copilot-cli');
  assert.equal(btn1.textContent, '添加 / 管理 Copilot 账号 →');
  assert.equal(btn1.classList.contains('composer-menu-option'), false, 'must stay out of .composer-menu-option typography/count');
  assert.equal(btn1.getAttribute('role'), null, 'must not carry role=menuitem inside quota group');
  await btn1.click();
  assert.deepEqual(f1.getResult(), { managedHost: copilotHost, closed: true });

  // Non-owner + copilot-cli -> hidden
  const f2 = makeFixture(false);
  f2.section.render({ host: copilotHost, session: { sessionId: 's1' }, key: 'k1' }, 'Autopilot');
  assert.equal(f2.details.querySelector('#composer-copilot-manage-accounts-btn'), null, 'hidden for non-owner');

  // Owner + DSH -> hidden when no usage observed
  const f3 = makeFixture(true);
  f3.section.render({ host: { hostId: 'dsh-1', adapterType: 'dsh', online: true }, session: { sessionId: 's1' }, key: 'k1' }, 'Autopilot');
  assert.equal(f3.group.classList.contains('hidden'), true, 'DSH section stays hidden before usage is observed');
  assert.equal(f3.details.querySelector('#composer-copilot-manage-accounts-btn'), null, 'hidden for DSH');
});

test('Composer quota section renders Session Token Usage for DSH only after usage is observed and omits Copilot quota/account UI', () => {
  const { document } = createFakeDom();
  const { createCopilotQuotaSection } = loadComposerMenus(document);

  const group = document.createElement('div');
  const arc = document.createElement('circle'); arc.className = 'copilot-quota-arc';
  const heading = document.createElement('span'); heading.id = 'copilot-quota-heading';
  const details = document.createElement('div'); details.className = 'copilot-quota-details';
  group.append(arc, heading, details);
  const menu = document.createElement('div'); // open
  const button = document.createElement('button');
  const section = createCopilotQuotaSection({
    group, menu, button,
    isOwner: () => true,
    onSelectAccount: async () => {},
    onManageAccounts: () => {},
  });

  const dshContext = {
    host: {
      hostId: 'dsh-1',
      adapterType: 'dsh',
      online: true,
      copilotAccounts: { accounts: [{ login: 'octocat' }] },
      copilotQuota: { fetchedAt: new Date().toISOString(), quotaSnapshots: { premium_interactions: { remainingPercentage: 2 } } },
    },
    session: { sessionId: 'dsh-s1' },
    key: 'dsh-key-1',
    adapterType: 'dsh',
  };

  // Before usage is observed: hidden, no More button badge
  section.render(dshContext, '执行模式：Autopilot');
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(details.children.length, 0);
  assert.equal(button.dataset.quotaState, undefined);

  // After usage is observed (even at >= 95% context fill): visible with Session Token Usage, no Copilot quota/account UI, no More alert badge
  section.remember('dsh-key-1', { currentTokens: 96000, contextLimit: 100000, inputTokens: 96000, outputTokens: 1200 }, 1000);
  section.render(dshContext, '执行模式：Autopilot');
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(heading.textContent, '会话 Token 用量');
  assert.equal(arc.getAttribute('stroke-dasharray'), '96 100');
  const texts = details.children.map((el) => el.textContent);
  assert.ok(texts.some((t) => t.includes('当前会话上下文') && t.includes('96,000 / 100,000 tokens')), `expected context line, got ${JSON.stringify(texts)}`);
  assert.ok(texts.some((t) => t.includes('最近一次模型调用') && t.includes('96,000 / 1,200 tokens')), `expected turn line, got ${JSON.stringify(texts)}`);
  assert.equal(details.querySelector('#composer-copilot-account-select'), null, 'no Copilot account select for DSH');
  assert.equal(details.querySelector('#composer-copilot-manage-accounts-btn'), null, 'no Copilot manage button for DSH');
  assert.ok(!texts.some((t) => /Premium requests|暂无配额数据|宿主离线|配额/.test(t)), `unexpected Copilot quota copy in ${JSON.stringify(texts)}`);
  assert.equal(button.dataset.quotaState, undefined, 'no false Copilot quota alert badge on More button for DSH');
  assert.equal(button.getAttribute('aria-label'), '更多 · 执行模式：Autopilot');
});
