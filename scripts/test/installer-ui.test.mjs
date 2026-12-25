import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const adminConsoleJs = fs.readFileSync(path.join(root, 'web', 'admin-console.js'), 'utf8');
const peerControlsJs = fs.readFileSync(path.join(root, 'web', 'peer-controls-ui.js'), 'utf8');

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
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this._className = '';
      this._textContent = '';
    }
    get className() { return this._className; }
    set className(v) {
      this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
      this.classList.sync();
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    appendChild(n) { n.parentNode = this; this.children.push(n); return n; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async click() {
      for (const fn of this.listeners.get('click') || []) await fn({ target: this });
    }
    find(pred) {
      for (const c of this.children) {
        if (pred(c)) return c;
        const found = c.find(pred);
        if (found) return found;
      }
      return null;
    }
    querySelector(sel) {
      if (sel.startsWith('#')) return this.find((el) => el.id === sel.slice(1));
      return null;
    }
  }

  const document = {
    createElement: (tag) => new FakeElement(tag),
  };
  return { document, FakeElement };
}

function loadAdminConsole({ userAgent = 'Mozilla/5.0 (X11; Linux x86_64)', onCopy = async () => {} } = {}) {
  const { document, FakeElement } = createFakeDom();
  const agentTokenBox = new FakeElement('div', 'agent-token-box');
  agentTokenBox.classList.add('hidden');
  const section = new FakeElement('div', 'agent-oneline-section');
  section.classList.add('hidden');
  const tabLinux = new FakeElement('button', 'agent-oneline-tab-linux');
  const tabWindows = new FakeElement('button', 'agent-oneline-tab-windows');
  const onelineCmd = new FakeElement('pre', 'agent-oneline-cmd');
  const copyBtn = new FakeElement('button', 'agent-copy-oneline-btn');
  copyBtn.textContent = '复制命令';
  section.appendChild(tabLinux);
  section.appendChild(tabWindows);
  section.appendChild(onelineCmd);
  section.appendChild(copyBtn);
  agentTokenBox.appendChild(section);

  const els = {
    agentTokenBox,
    agentTokenTitle: new FakeElement('strong', 'agent-token-title'),
    agentPromptCmd: new FakeElement('pre', 'agent-prompt-cmd'),
    agentSetupCmd: new FakeElement('pre', 'agent-setup-cmd'),
    adminError: new FakeElement('div', 'admin-error'),
  };

  const win = { document };
  const ctx = vm.createContext({
    window: win,
    document,
    navigator: {
      userAgent,
      clipboard: { writeText: onCopy },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  });
  vm.runInContext(adminConsoleJs, ctx);
  const adminConsole = win.HubAdminConsole.create({
    state: {},
    els,
    api: async () => ({}),
    roleLabel: (r) => r,
    loadHosts: async () => {},
  });
  return { adminConsole, els, section, tabLinux, tabWindows, onelineCmd, copyBtn };
}

test('web/index.html declares #agent-oneline-section with both OS tabs and zero inline styles or handlers', () => {
  const start = html.indexOf('id="agent-token-box"');
  assert.ok(start >= 0, '#agent-token-box must exist in web/index.html');
  const end = html.indexOf('id="admin-registered-agents"', start);
  assert.ok(end > start, 'agent-token-box block must precede #admin-registered-agents');
  const block = html.slice(start, end);

  assert.match(block, /id="agent-oneline-section"[^>]*class="oneline-install-section hidden"/);
  assert.match(block, /id="agent-copy-oneline-btn"[^>]*type="button"/);
  assert.match(block, /class="oneline-os-tabs"[^>]*role="tablist"/);
  assert.match(block, /id="agent-oneline-tab-linux"[^>]*data-oneline-os="linux"[^>]*role="tab"/);
  assert.match(block, /id="agent-oneline-tab-windows"[^>]*data-oneline-os="windows"[^>]*role="tab"/);
  assert.match(block, /id="agent-oneline-cmd"[^>]*class="code-block"/);
  assert.match(block, /id="agent-prompt-cmd"/);
  assert.match(block, /id="agent-setup-cmd"/);
  assert.doesNotMatch(block, /\bstyle\s*=/i, 'must not contain inline style attributes');
  assert.doesNotMatch(block, /\bon[a-z]+\s*=/i, 'must not contain inline event handlers');
});

test('showAgentTokenBox renders Linux/macOS and Windows commands, switches tabs, and copies active command', async () => {
  const copied = [];
  const { adminConsole, els, section, tabLinux, tabWindows, onelineCmd, copyBtn } = loadAdminConsole({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    onCopy: async (text) => { copied.push(text); },
  });

  const installCommands = {
    linux: 'curl -fsSL "https://hub.example/install.sh" | bash -s -- --hub "https://hub.example" --code "pair_abc"',
    windows: 'irm "https://hub.example/install.ps1" | iex; Install-WebAgentHub -Hub "https://hub.example" -Code "pair_abc"',
  };

  adminConsole.showAgentTokenBox('已创建测试节点', 'manual-setup', 'agent-prompt', installCommands);

  assert.equal(els.agentTokenBox.classList.contains('hidden'), false);
  assert.equal(section.classList.contains('hidden'), false);
  assert.equal(tabLinux.classList.contains('active'), true);
  assert.equal(tabLinux.getAttribute('aria-selected'), 'true');
  assert.equal(tabWindows.classList.contains('active'), false);
  assert.equal(tabWindows.getAttribute('aria-selected'), 'false');
  assert.equal(onelineCmd.textContent, installCommands.linux);
  assert.equal(els.agentPromptCmd.textContent, 'agent-prompt');
  assert.equal(els.agentSetupCmd.textContent, 'manual-setup');

  await tabWindows.click();
  assert.equal(tabWindows.classList.contains('active'), true);
  assert.equal(tabWindows.getAttribute('aria-selected'), 'true');
  assert.equal(tabLinux.classList.contains('active'), false);
  assert.equal(tabLinux.getAttribute('aria-selected'), 'false');
  assert.equal(onelineCmd.textContent, installCommands.windows);

  await copyBtn.click();
  assert.deepEqual(copied, [installCommands.windows]);
  assert.equal(copyBtn.textContent, '已复制 ✓');

  await tabLinux.click();
  assert.equal(onelineCmd.textContent, installCommands.linux);
});

test('showAgentTokenBox defaults to Windows tab on Windows user agents and hides section when installCommands is null', () => {
  const { adminConsole, section, tabLinux, tabWindows, onelineCmd } = loadAdminConsole({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  });
  const installCommands = {
    linux: 'curl -fsSL "https://hub.example/install.sh" | bash',
    windows: 'irm "https://hub.example/install.ps1" | iex',
  };

  adminConsole.showAgentTokenBox('Windows 节点', 'setup', 'prompt', installCommands);
  assert.equal(section.classList.contains('hidden'), false);
  assert.equal(tabWindows.classList.contains('active'), true);
  assert.equal(tabWindows.getAttribute('aria-selected'), 'true');
  assert.equal(tabLinux.classList.contains('active'), false);
  assert.equal(onelineCmd.textContent, installCommands.windows);

  adminConsole.showAgentTokenBox('自定义节点', 'setup-only', 'prompt-only', null);
  assert.equal(section.classList.contains('hidden'), true);
});

test('rotate-token and create-agent callers forward res.installCommands to showAgentTokenBox', () => {
  assert.match(adminConsoleJs, /showAgentTokenBox\([^)]*res\.installCommands\s*\|\|\s*null\)/);
  assert.match(peerControlsJs, /showAgentTokenBox\([^)]*res\.installCommands\s*\|\|\s*null\)/);
});
