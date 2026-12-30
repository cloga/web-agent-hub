import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ui = require('./integrations-ui.js');

function createMockDom() {
  class MockClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._sync(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._sync(); }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); this._sync(); return false; }
        this._set.add(name); this._sync(); return true;
      }
      if (force) this._set.add(name); else this._set.delete(name);
      this._sync();
      return Boolean(force);
    }
    contains(name) { return this._set.has(name); }
    _sync() { this._el._className = [...this._set].join(' '); }
  }

  class MockElement {
    constructor(tagName, ns = null) {
      this.tagName = String(tagName).toUpperCase();
      this.namespaceURI = ns;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.classList = new MockClassList(this);
      this._textContent = '';
      this._className = '';
      this.disabled = false;
      this.value = '';
      this.type = '';
      this.src = '';
      this.alt = '';
      this.placeholder = '';
    }
    get className() { return this._className; }
    set className(val) {
      this.classList._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
      this._className = [...this.classList._set].join(' ');
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(val) { this.children = []; this._textContent = String(val ?? ''); }
    appendChild(child) { if (child) this.children.push(child); return child; }
    append(...nodes) { for (const n of nodes) if (n) this.children.push(n); }
    replaceChildren(...nodes) { this.children = []; this._textContent = ''; this.append(...nodes); }
    setAttribute(name, value) {
      if (name === 'style' || /^on/i.test(name)) {
        throw new Error(`CSP violation: forbidden attribute ${name}`);
      }
      if (name === 'class') this.className = value;
      this.attributes.set(name, String(value));
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      this.listeners.set(type, list.filter((f) => f !== fn));
    }
    dispatchEvent(type, evt = {}) {
      const list = this.listeners.get(type) || [];
      for (const fn of list) fn({ preventDefault() {}, target: this, ...evt });
    }
    click() { this.dispatchEvent('click'); }
    focus() {}
  }

  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  }

  const byId = new Map();
  const makeId = (id, tag = 'div', cls = '') => {
    const el = new MockElement(tag);
    el.id = id;
    if (cls) el.className = cls;
    byId.set(id, el);
    return el;
  };
  makeId('app-view', 'div', 'app-shell');
  makeId('integrations-entry-btn', 'button', 'integrations-entry-btn');
  makeId('integrations-entry-dot', 'span', 'integrations-entry-dot hidden');
  makeId('integrations-modal-backdrop', 'div', 'modal-backdrop hidden');
  makeId('integrations-modal', 'section', 'modal-card');
  makeId('integrations-modal-subtitle', 'p', 'integrations-modal-subtitle');
  makeId('integrations-refresh-btn', 'button', 'integrations-icon-btn');
  makeId('integrations-close-btn', 'button', 'integrations-icon-btn');
  makeId('integrations-modal-body', 'div', 'integrations-modal-body');

  const docListeners = new Map();
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return new MockElement(tag); },
    createElementNS(ns, tag) { return new MockElement(tag, ns); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((f) => f !== fn));
    },
  };

  return { doc, byId, findAll };
}

test('web/integrations-ui.js has zero forbidden HTML/inline-style sinks', () => {
  const src = fs.readFileSync(path.join(__dirname, 'integrations-ui.js'), 'utf8');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false);
  assert.equal(/\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i.test(src), false);
  assert.ok(src.split(/\r?\n/).length <= 800, 'integrations-ui.js must stay within 800-line ratchet');
});

test('isSafeQrDataUrl accepts only base64 raster data:image/ URLs', () => {
  assert.equal(ui.isSafeQrDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(ui.isSafeQrDataUrl('data:image/jpeg;base64,/9j/4AAQ'), true);
  assert.equal(ui.isSafeQrDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(ui.isSafeQrDataUrl('javascript:alert(1)'), false);
  assert.equal(ui.isSafeQrDataUrl('https://evil.example/qr.png'), false);
  assert.equal(ui.isSafeQrDataUrl(''), false);
});

test('selectTargetDevice prefers online stackchan and computeSidebarDotState reflects connector status', () => {
  const devices = [
    { deviceId: 'cam-1', kind: 'camera', online: true },
    { deviceId: 'sc-off', kind: 'stackchan', online: false },
    {
      deviceId: 'sc-1',
      kind: 'stackchan',
      online: true,
      diagnostics: { smartHome: { configured: true, enabled: true }, netease: { enabled: true, loggedIn: false } },
    },
  ];
  const target = ui.selectTargetDevice(devices);
  assert.equal(target.deviceId, 'sc-1');
  assert.equal(ui.computeSidebarDotState(target), 'attention');
  assert.equal(ui.computeSidebarDotState({
    online: true,
    diagnostics: { smartHome: { configured: true }, netease: { enabled: true, loggedIn: true } },
  }), 'connected');
  assert.equal(ui.computeSidebarDotState(null), 'hidden');
});

test('renders Xiaomi Home devices, toggles via async command polling, and disables unavailable devices', async () => {
  const { doc, byId, findAll } = createMockDom();
  const commands = new Map();
  let seq = 0;

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          devices: [{ deviceId: 'sc-1', kind: 'stackchan', displayName: '客厅小栈', online: true }],
        }),
      };
    }
    if (url === '/api/devices/sc-1/command') {
      const body = JSON.parse(init.body);
      const id = `cmd_${++seq}`;
      if (body.action === 'smart_home_status') {
        commands.set(id, { status: 'completed', result: { ok: true, data: { ok: true, configured: true, enabled: true } } });
      } else if (body.action === 'smart_home_list') {
        commands.set(id, {
          status: 'completed',
          result: {
            ok: true,
            count: 2,
            devices: [
              { entityId: 'light.living', domain: 'light', name: '客厅吸顶灯', state: 'off', protected: false },
              { entityId: 'fan.bedroom', domain: 'fan', name: '卧室风扇', state: 'unavailable', protected: false },
            ],
          },
        });
      } else if (body.action === 'smart_home_control') {
        assert.equal(body.payload.entityId, 'light.living');
        assert.equal(body.payload.action, 'turn_on');
        commands.set(id, { status: 'completed', result: { ok: true, entityId: 'light.living', service: 'turn_on' } });
      } else if (body.action === 'netease_status') {
        commands.set(id, { status: 'completed', result: { ok: true, auth: { enabled: true, loggedIn: false } } });
      } else if (body.action === 'music_control') {
        commands.set(id, { status: 'completed', result: { ok: true, state: 'idle', track: '' } });
      }
      return { ok: true, status: 202, json: async () => ({ ok: true, command: { commandId: id } }) };
    }
    if (url.startsWith('/api/devices/sc-1/commands/')) {
      const id = url.split('/').pop();
      return { ok: true, status: 200, json: async () => commands.get(id) };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const ctrl = ui.createIntegrationsController({
    doc,
    fetchFn,
    commandPollIntervalMs: 1,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  ctrl.open();
  await ctrl.refresh();

  const body = byId.get('integrations-modal-body');
  const rows = findAll(body, (n) => n.classList.contains('integration-device-row'));
  assert.equal(rows.length, 2);

  const lightBtn = findAll(rows[0], (n) => n.tagName === 'BUTTON')[0];
  const fanBtn = findAll(rows[1], (n) => n.tagName === 'BUTTON')[0];
  assert.equal(lightBtn.textContent, '开');
  assert.equal(lightBtn.disabled, false);
  assert.equal(fanBtn.disabled, true);

  await ctrl.toggleSmartHomeDevice(ctrl.getState().smartHome.devices[0]);
  const updatedRows = findAll(body, (n) => n.classList.contains('integration-device-row'));
  assert.equal(findAll(updatedRows[0], (n) => n.tagName === 'BUTTON')[0].textContent, '关');
  ctrl.destroy();
});

test('Netease QR login validates data:image/, updates on confirmed, and cleans up timer on close', async () => {
  const { doc, byId, findAll } = createMockDom();
  let intervalId = 10;
  const activeTimers = new Map();
  let qrCheckCount = 0;
  let badQrMode = false;

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-1', kind: 'stackchan', online: true }] }) };
    }
    if (url === '/api/devices/sc-1/command') {
      const { action } = JSON.parse(init.body);
      if (action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
      if (action === 'netease_status') return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: true, loggedIn: false } }) };
      if (action === 'music_control') return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', track: '' }) };
      if (action === 'netease_qr_start') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            key: 'qr-key-1',
            qrimg: badQrMode ? 'javascript:alert(1)' : 'data:image/png;base64,iVBORw0KGgo=',
          }),
        };
      }
      if (action === 'netease_qr_check') {
        qrCheckCount += 1;
        if (qrCheckCount === 1) {
          return { ok: true, status: 200, json: async () => ({ ok: true, status: 'scanned', message: '已扫码' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            status: 'confirmed',
            auth: { enabled: true, loggedIn: true, nickname: '小栈主人', isVip: true },
          }),
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const ctrl = ui.createIntegrationsController({
    doc,
    fetchFn,
    setIntervalFn: (fn) => { const id = ++intervalId; activeTimers.set(id, fn); return id; },
    clearIntervalFn: (id) => { activeTimers.delete(id); },
  });
  ctrl.open();
  await ctrl.refresh();

  // Reject unsafe QR URL
  badQrMode = true;
  await ctrl.startQrLogin();
  assert.equal(ctrl.hasActiveQrTimer(), false);
  assert.equal(findAll(byId.get('integrations-modal-body'), (n) => n.tagName === 'IMG').length, 0);

  // Accept valid data:image/ QR URL and clean up timer on close
  badQrMode = false;
  await ctrl.startQrLogin();
  assert.equal(ctrl.hasActiveQrTimer(), true);
  assert.equal(activeTimers.size, 1);
  const imgs = findAll(byId.get('integrations-modal-body'), (n) => n.tagName === 'IMG');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].src, 'data:image/png;base64,iVBORw0KGgo=');

  ctrl.close();
  assert.equal(ctrl.hasActiveQrTimer(), false);
  assert.equal(activeTimers.size, 0);

  // Re-open, start QR, poll to confirmed -> timer stops and VIP badge renders
  ctrl.open();
  await ctrl.startQrLogin();
  await ctrl.pollQrOnce();
  assert.equal(ctrl.getState().qr.status, 'scanned');
  assert.equal(ctrl.hasActiveQrTimer(), true);
  await ctrl.pollQrOnce();
  assert.equal(ctrl.hasActiveQrTimer(), false);
  assert.equal(ctrl.getState().netease.loggedIn, true);
  assert.ok(byId.get('integrations-modal-body').textContent.includes('已登录：小栈主人 (VIP)'));
  ctrl.destroy();
});

test('extracts object-shaped music_control track.name cleanly and does not leak qrTimer if modal closes while netease_qr_start is pending', async () => {
  const { doc, byId } = createMockDom();
  const activeTimers = new Map();
  let intervalId = 0;
  let resolveQrStart;
  const fetchFn = async (url, init) => {
    if (url === '/api/devices') {
      return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-1', kind: 'stackchan', online: true }] }) };
    }
    const { action } = JSON.parse(init.body);
    if (action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
    if (action === 'netease_status') return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: true, loggedIn: true, nickname: '主人', isVip: true } }) };
    if (action === 'music_control') {
      return { ok: true, status: 200, json: async () => ({ ok: true, state: 'playing', track: { kind: 'url', source: 'netease', name: '晴天 - 周杰伦' } }) };
    }
    if (action === 'netease_qr_start') {
      return await new Promise((resolve) => {
        resolveQrStart = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, key: 'k_late', qrimg: 'data:image/png;base64,iVBORw0KGgo=' }) });
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const ctrl = ui.createIntegrationsController({
    doc,
    fetchFn,
    setIntervalFn: (fn) => { const id = ++intervalId; activeTimers.set(id, fn); return id; },
    clearIntervalFn: (id) => { activeTimers.delete(id); },
  });
  ctrl.open();
  await ctrl.refresh();
  assert.equal(ctrl.getState().music.track, '晴天 - 周杰伦');
  assert.ok(byId.get('integrations-modal-body').textContent.includes('晴天 - 周杰伦'));
  assert.equal(byId.get('integrations-modal-body').textContent.includes('[object Object]'), false);

  await ctrl.runMusicAction('play', '晴天');
  assert.equal(ctrl.getState().music.track, '晴天 - 周杰伦');
  assert.equal(byId.get('integrations-modal-body').textContent.includes('[object Object]'), false);

  // Start QR login, close modal BEFORE RPC resolves, then resolve RPC -> zero leaked timer!
  const pendingQr = ctrl.startQrLogin();
  ctrl.close();
  resolveQrStart();
  await pendingQr;
  assert.equal(ctrl.hasActiveQrTimer(), false);
  assert.equal(activeTimers.size, 0);
  ctrl.destroy();
});

test('degrades gracefully when no gateway is online or RPC is unsupported', async () => {
  const { doc, byId } = createMockDom();
  const offlineCtrl = ui.createIntegrationsController({
    doc,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ devices: [] }) }),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  offlineCtrl.open();
  await offlineCtrl.refresh();
  assert.ok(byId.get('integrations-modal-body').textContent.includes('暂无在线家庭网关设备'));
  offlineCtrl.destroy();

  const unsupportedCtrl = ui.createIntegrationsController({
    doc,
    fetchFn: async (url) => {
      if (url === '/api/devices') {
        return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-old', kind: 'stackchan', online: true }] }) };
      }
      return { ok: false, status: 400, json: async () => ({ error: 'Invalid action' }) };
    },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  unsupportedCtrl.open();
  await unsupportedCtrl.refresh();
  assert.ok(byId.get('integrations-modal-body').textContent.includes('暂不支持'));
  unsupportedCtrl.destroy();
});
