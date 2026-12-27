import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeStubElement(tag = 'div') {
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; },
    replaceChildren(...items) { this.children = [...items]; },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function loadWebScript(filename) {
  const source = fs.readFileSync(path.join(__dirname, filename), 'utf8');
  const win = {
    SidebarI18n: { has: () => false, t: (k) => k, getLang: () => 'en' },
    HubGitRepoInput: { normalize: () => null, normalizeGithub: () => null },
  };
  const doc = {
    createElement: (tag) => makeStubElement(tag),
    getElementById: () => makeStubElement('div'),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const sandbox = { window: win, document: doc, console, Set, Map, URL, Date, Math, Number, Array, Object, String, Boolean };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename });
  return win;
}

test('HubProjects.evaluateHostExecutionHealth evaluates online/degraded DSH and Copilot hosts', () => {
  const win = loadWebScript('projects.js');
  const evalHealth = win.HubProjects.evaluateHostExecutionHealth;

  assert.equal(evalHealth({
    hostId: 'dsh-1', adapterType: 'dsh', online: true,
    controlPlane: { sdkAvailable: true, sdkStatus: 'available' },
  }), true);

  assert.equal(evalHealth({
    hostId: 'dsh-legacy', adapterType: 'dsh', online: true,
    models: [{ id: 'deepseek-chat' }],
  }), true);

  assert.equal(evalHealth({
    hostId: 'dsh-degraded', adapterType: 'dsh', online: true,
    models: [{ id: 'deepseek-chat' }],
    controlPlane: { sdkAvailable: false, sdkStatus: 'unavailable' },
  }), false);

  assert.equal(evalHealth({
    hostId: 'dsh-unhealthy-status', adapterType: 'dsh', online: true, health: 'unhealthy',
    controlPlane: { sdkAvailable: true },
  }), false);

  assert.equal(evalHealth({
    hostId: 'dsh-unknown', adapterType: 'dsh', online: true, models: [],
  }), null);

  assert.equal(evalHealth({
    hostId: 'dsh-offline', adapterType: 'dsh', online: false,
    controlPlane: { sdkAvailable: true },
  }), false);

  assert.equal(evalHealth({
    hostId: 'cop-1', adapterType: 'copilot-cli', online: true,
    controlPlane: { sdkAvailable: true },
  }), true);

  assert.equal(evalHealth({
    hostId: 'cop-bad', adapterType: 'copilot-cli', online: true,
    controlPlane: { sdkAvailable: false },
  }), false);
});

test('HubSuperMasterPolicyUI chiefSettingsHostReady flags degraded DSH runtimes as not ready', () => {
  const win = loadWebScript('super-master-policy-ui.js');
  const ui = win.HubSuperMasterPolicyUI.create({
    state: { hosts: [] },
    els: {},
    nav: (k) => k,
    branding: { displayRole: (r) => r },
    hostTooltip: () => '',
    getCoordinatorSettings: () => null,
  });

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'dsh-ok', adapterType: 'dsh', online: true,
    controlPlane: { sdkAvailable: true, sdkStatus: 'available' },
  }), true);

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'dsh-legacy', adapterType: 'dsh', online: true,
  }), true);

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'dsh-bad', adapterType: 'dsh', online: true,
    controlPlane: { sdkAvailable: false, sdkStatus: 'unavailable' },
  }), false);

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'dsh-status-missing', adapterType: 'dsh', online: true,
    controlPlane: { sdkStatus: 'unavailable' },
  }), false);

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'dsh-offline', adapterType: 'dsh', online: false,
    controlPlane: { sdkAvailable: true },
  }), false);

  assert.equal(ui.chiefSettingsHostReady({
    hostId: 'cop-bad', adapterType: 'copilot-cli', online: true,
    controlPlane: { sdkAvailable: false },
  }), false);
});
