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

  // Auth tab has 4 subtabs and 4 isolated pane wrappers
  const authPanelMatch = html.match(/<div id="tab-panel-auth"[\s\S]*?<div id="tab-panel-passkeys"/);
  assert.ok(authPanelMatch, '#tab-panel-auth precedes #tab-panel-passkeys');
  assert.match(authPanelMatch[0], /id="admin-auth-subtabs"[^>]*role="tablist"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-copilot"[^>]*data-auth-subtab="copilot"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-github"[^>]*data-auth-subtab="github"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-azure"[^>]*data-auth-subtab="azure"/);
  assert.match(authPanelMatch[0], /id="auth-subtab-vault"[^>]*data-auth-subtab="vault"/);
  assert.match(authPanelMatch[0], /id="auth-pane-copilot"[\s\S]*?id="copilot-auth-panel"/);
  assert.match(authPanelMatch[0], /id="auth-pane-github" class="hidden"[\s\S]*?id="github-auth-panel"/);
  assert.match(authPanelMatch[0], /id="auth-pane-azure" class="hidden"[\s\S]*?id="azure-auth-panel"/);
  assert.match(authPanelMatch[0], /id="auth-pane-vault" class="hidden"[\s\S]*?id="capability-vault-panel"/);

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

  // Owner + DSH without shared peer -> hidden (never shows manage button)
  const f3 = makeFixture(true);
  f3.section.render({ host: { hostId: 'dsh-1', adapterType: 'dsh', online: true }, session: { sessionId: 's1' }, key: 'k1' }, 'Autopilot');
  assert.equal(f3.group.classList.contains('hidden'), true, 'DSH section stays hidden without shared Copilot quota peer');
  assert.equal(f3.details.querySelector('#composer-copilot-manage-accounts-btn'), null, 'hidden for DSH');
});

test('DSH sessions reuse same-machine Copilot subscription quota for github-copilot models and omit noisy token-only panels', () => {
  const { document } = createFakeDom();
  const {
    createCopilotQuotaSection,
    isDshUsingCopilotModel,
    findSameMachineCopilotQuotaPeer,
    resolveCopilotQuotaContext,
  } = loadComposerMenus(document);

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

  const nowIso = new Date().toISOString();
  const resetIso = '2027-01-01T00:00:00.000Z';
  const dshHost = {
    hostId: 'dsh-1',
    displayName: 'Home DSH',
    adapterType: 'dsh',
    online: true,
    machineGroupId: 'mg_home_1',
    models: ['github-copilot/claude-sonnet-4', 'volcengine/doubao-1.5-pro'],
  };
  const offlinePeer = {
    hostId: 'cp-offline',
    displayName: 'Offline Copilot',
    adapterType: 'copilot-cli',
    online: false,
    machineGroupId: 'mg_home_1',
    copilotQuota: {
      fetchedAt: nowIso,
      quotaSnapshots: {
        premium_interactions: { remainingPercentage: 80, usedRequests: 60, entitlementRequests: 300, resetDate: resetIso },
      },
    },
  };
  const onlinePeer = {
    hostId: 'cp-online',
    displayName: 'Home Copilot CLI',
    adapterType: 'copilot-cli',
    online: true,
    machineGroupId: 'mg_home_1',
    copilotAccounts: { activeAccount: 'octocat', accounts: [{ login: 'octocat' }] },
    copilotQuota: {
      fetchedAt: nowIso,
      account: 'octocat',
      quotaSnapshots: {
        premium_interactions: { remainingPercentage: 4, usedRequests: 288, entitlementRequests: 300, resetDate: resetIso },
      },
    },
  };
  const otherMachinePeer = {
    hostId: 'cp-other',
    displayName: 'Other Machine Copilot',
    adapterType: 'copilot-cli',
    online: true,
    machineGroupId: 'mg_other_2',
    copilotQuota: onlinePeer.copilotQuota,
  };

  // 1. Model detection: github-copilot/* -> true, auto with github-copilot default -> true, volcengine/* / deepseek/* -> false
  assert.equal(isDshUsingCopilotModel(dshHost, { preferredModel: 'github-copilot/gpt-5' }), true);
  assert.equal(isDshUsingCopilotModel(dshHost, { chatPreferences: { model: { value: { mode: 'automatic' } } } }), true);
  assert.equal(isDshUsingCopilotModel(dshHost, { preferredModel: 'volcengine/doubao-1.5-pro' }), false);
  assert.equal(isDshUsingCopilotModel(dshHost, { chatPreferences: { model: { value: { mode: 'pinned', id: 'deepseek/deepseek-chat' } } } }), false);
  assert.equal(isDshUsingCopilotModel({ ...dshHost, models: ['volcengine/doubao-1.5-pro', 'github-copilot/gpt-5'] }, {}), false);

  // 2. Same-machine peer selection prefers online peer and ignores other machines / missing quota
  assert.equal(findSameMachineCopilotQuotaPeer(dshHost, [dshHost, offlinePeer, onlinePeer, otherMachinePeer]), onlinePeer);
  assert.equal(findSameMachineCopilotQuotaPeer(dshHost, [dshHost, otherMachinePeer]), null);
  assert.equal(findSameMachineCopilotQuotaPeer(dshHost, [dshHost, { ...onlinePeer, copilotQuota: null }]), null);
  assert.equal(resolveCopilotQuotaContext({
    session: { sessionId: 'dsh-s1', hostId: 'dsh-1', preferredModel: 'github-copilot/gpt-5' },
    host: dshHost, hosts: [dshHost, offlinePeer, onlinePeer], memberId: 'm1', selectedModel: '',
  })?.sharedQuotaPeer, onlinePeer);
  assert.equal(resolveCopilotQuotaContext({
    session: { sessionId: 'dsh-s1', hostId: 'dsh-1', preferredModel: 'volcengine/doubao-1.5-pro' },
    host: dshHost, hosts: [dshHost, onlinePeer], memberId: 'm1', selectedModel: '',
  }), null);

  // 3. DSH + github-copilot/* + online same-machine peer -> renders shared Copilot subscription quota + More alert, no account switcher/manage button
  section.remember('dsh-key-1', { currentTokens: 96000, contextLimit: 100000, inputTokens: 96000, outputTokens: 1200 }, 1000);
  section.render({
    host: dshHost,
    session: { sessionId: 'dsh-s1', preferredModel: 'github-copilot/claude-sonnet-4' },
    key: 'dsh-key-1',
    adapterType: 'dsh',
    sharedQuotaPeer: onlinePeer,
  }, '执行模式：Autopilot');
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(heading.textContent, 'Copilot 配额 · 同机共享（Home Copilot CLI）');
  assert.equal(group.dataset.quotaState, 'critical');
  assert.equal(arc.getAttribute('stroke-dasharray'), '96 100');
  assert.equal(button.dataset.quotaState, 'critical', 'More button shows low/exhausted alert for shared Copilot quota');
  assert.ok(button.getAttribute('aria-label').includes('即将用尽'), `expected alert in aria-label, got ${button.getAttribute('aria-label')}`);
  const sharedTexts = details.children.map((el) => el.textContent);
  assert.ok(sharedTexts.some((t) => t.includes('Premium requests') && t.includes('剩余 4%') && t.includes('288 / 300 次') && t.includes('重置 ')),
    `expected real subscription quota line, got ${JSON.stringify(sharedTexts)}`);
  assert.ok(!sharedTexts.some((t) => t.includes('当前会话上下文') || t.includes('最近一次模型调用')),
    `DSH shared quota should not show noisy token-only lines: ${JSON.stringify(sharedTexts)}`);
  assert.equal(details.querySelector('#composer-copilot-account-select'), null, 'no Copilot account select for DSH');
  assert.equal(details.querySelector('#composer-copilot-manage-accounts-btn'), null, 'no Copilot manage button for DSH');

  // 4. DSH without shared peer (or non-Copilot model -> null context): stays hidden even when session token usage was remembered
  section.render({
    host: dshHost,
    session: { sessionId: 'dsh-s1', preferredModel: 'volcengine/doubao-1.5-pro' },
    key: 'dsh-key-1',
    adapterType: 'dsh',
  }, '执行模式：Autopilot');
  assert.equal(group.classList.contains('hidden'), true, 'no noisy token-only panel when DSH has no shared Copilot quota');
  assert.equal(details.children.length, 0);
  assert.equal(button.dataset.quotaState, undefined);
  assert.equal(button.getAttribute('aria-label'), '更多 · 执行模式：Autopilot');

  // 5. copilot-cli session remains 100% intact (subscription quota + account switcher + manage button + token usage lines)
  section.remember('cp-key-1', { currentTokens: 12000, tokenLimit: 128000, inputTokens: 8000, outputTokens: 500 }, 2000);
  section.render({
    host: onlinePeer,
    session: { sessionId: 'cp-s1' },
    key: 'cp-key-1',
    adapterType: 'copilot-cli',
  }, '执行模式：Autopilot');
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(heading.textContent, 'Copilot 配额 · @octocat');
  assert.ok(details.querySelector('#composer-copilot-account-select'), 'copilot-cli keeps account switcher');
  assert.ok(details.querySelector('#composer-copilot-manage-accounts-btn'), 'copilot-cli keeps manage accounts button');
  const cpTexts = details.children.map((el) => el.textContent);
  assert.ok(cpTexts.some((t) => t.includes('Premium requests') && t.includes('288 / 300 次')), `expected quota line for copilot-cli: ${JSON.stringify(cpTexts)}`);
  assert.ok(cpTexts.some((t) => t.includes('当前会话上下文') && t.includes('12,000 / 128,000 tokens')), `copilot-cli keeps session usage lines: ${JSON.stringify(cpTexts)}`);
});

test('Composer quota section never borrows another account quota or red alert when effective account snapshot is missing (#1340)', () => {
  const { document } = createFakeDom();
  const { createCopilotQuotaSection } = loadComposerMenus(document);
  const group = document.createElement('div');
  const arc = document.createElement('circle'); arc.className = 'copilot-quota-arc';
  const heading = document.createElement('span'); heading.id = 'copilot-quota-heading';
  const details = document.createElement('div'); details.className = 'copilot-quota-details';
  group.append(arc, heading, details);
  const menu = document.createElement('div');
  const button = document.createElement('button');
  const section = createCopilotQuotaSection({
    group, menu, button, isOwner: () => true, onSelectAccount: async () => {}, onManageAccounts: () => {},
  });

  const nowIso = new Date().toISOString();
  const multiHostMissingSecondary = {
    hostId: 'home-copilot',
    adapterType: 'copilot-cli',
    online: true,
    copilotAccounts: {
      activeAccount: 'cloga',
      accounts: [{ login: 'cloga' }, { login: 'lochen_microsoft' }],
    },
    copilotQuota: {
      fetchedAt: nowIso,
      account: 'cloga',
      quotaSnapshots: {
        premium_interactions: { remainingPercentage: 4, usedRequests: 960000, entitlementRequests: 1000000 },
      },
      byAccount: {
        cloga: {
          fetchedAt: nowIso,
          quotaSnapshots: {
            premium_interactions: { remainingPercentage: 4, usedRequests: 960000, entitlementRequests: 1000000 },
          },
        },
      },
    },
  };

  // 1. Session pinned to @lochen_microsoft while only @cloga (4% critical) is fetched -> unknown state, NO critical red alert, NO 960,000 number
  section.render({
    host: multiHostMissingSecondary,
    session: { sessionId: 's-ms', copilotAccount: 'lochen_microsoft' },
    key: 'k-ms',
    adapterType: 'copilot-cli',
  }, '执行模式：Autopilot');
  assert.equal(heading.textContent, 'Copilot 配额 · @lochen_microsoft');
  assert.equal(group.dataset.quotaState, 'unknown');
  assert.equal(button.dataset.quotaState, undefined, 'must not show critical red alert from @cloga on @lochen_microsoft session');
  assert.equal(arc.getAttribute('stroke-dasharray'), '0 100');
  const missingTexts = details.children.map((el) => el.textContent);
  assert.ok(missingTexts.some((t) => t.includes('暂未拉取到 @lochen_microsoft 配额')));
  assert.ok(!missingTexts.some((t) => t.includes('960,000') || t.includes('剩余 4%')), `must not borrow @cloga quota numbers: ${JSON.stringify(missingTexts)}`);

  // 2. When only @lochen_microsoft succeeded (quota.account === 'lochen_microsoft'), default @cloga session must NOT show @lochen_microsoft's 17.7%
  const coldStartHost = {
    ...multiHostMissingSecondary,
    copilotQuota: {
      fetchedAt: nowIso,
      account: 'lochen_microsoft',
      quotaSnapshots: {
        premium_interactions: { remainingPercentage: 17.7, usedRequests: 823000, entitlementRequests: 1000000 },
      },
      byAccount: {
        lochen_microsoft: {
          fetchedAt: nowIso,
          quotaSnapshots: {
            premium_interactions: { remainingPercentage: 17.7, usedRequests: 823000, entitlementRequests: 1000000 },
          },
        },
      },
    },
  };
  section.render({
    host: coldStartHost,
    session: { sessionId: 's-cloga' },
    key: 'k-cloga',
    adapterType: 'copilot-cli',
  }, '执行模式：Autopilot');
  assert.equal(heading.textContent, 'Copilot 配额 · @cloga');
  assert.equal(group.dataset.quotaState, 'unknown');
  const clogaTexts = details.children.map((el) => el.textContent);
  assert.ok(clogaTexts.some((t) => t.includes('暂未拉取到 @cloga 配额')));
  assert.ok(!clogaTexts.some((t) => t.includes('823,000') || t.includes('17.7%')));

  // 3. Same host on @lochen_microsoft session renders @lochen_microsoft's real 17.7% quota
  section.render({
    host: coldStartHost,
    session: { sessionId: 's-ms', copilotAccount: 'lochen_microsoft' },
    key: 'k-ms',
    adapterType: 'copilot-cli',
  }, '执行模式：Autopilot');
  assert.equal(group.dataset.quotaState, 'warning');
  const msTexts = details.children.map((el) => el.textContent);
  assert.ok(msTexts.some((t) => t.includes('剩余 17.7%') && t.includes('823,000 / 1,000,000 次')));
});
