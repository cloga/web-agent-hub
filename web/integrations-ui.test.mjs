import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mediaCard = require('./integrations-media-card.js');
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
    removeAttribute(name) { this.attributes.delete(name); }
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
  makeId('integrations-view', 'section', 'workspace-pane integrations-view hidden');
  makeId('integrations-view-subtitle', 'p', 'workspace-pane-subtitle');
  makeId('integrations-refresh-btn', 'button', 'integrations-icon-btn');
  makeId('integrations-close-btn', 'button', 'integrations-icon-btn');
  makeId('integrations-view-body', 'div', 'workspace-pane-body integrations-pane-body');
  makeId('messages-stage', 'div', 'messages-stage');
  makeId('composer-wrap', 'div', 'composer-wrap');
  const chatMain = makeId('chat-main', 'main', 'chat-main');
  chatMain.dataset = {};

  const docListeners = new Map();
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) {
      if (sel === '.chat-main') return chatMain;
      return null;
    },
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

test('web/integrations-ui.js, media-card, bilibili-card, and smart-home-card have zero forbidden HTML/inline-style sinks', () => {
  for (const file of ['integrations-ui.js', 'integrations-media-card.js', 'integrations-bilibili-card.js', 'integrations-smart-home-card.js']) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `${file} must not use HTML sinks`);
    assert.equal(/\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i.test(src), false, `${file} must not set inline style/event attributes`);
    assert.ok(src.split(/\r?\n/).length <= 800, `${file} must stay within 800-line ratchet`);
  }
});

test('isSafeHttpUrl accepts only http(s) URLs and rejects javascript/data schemes', () => {
  assert.equal(mediaCard.isSafeHttpUrl('http://192.168.1.20:8095'), true);
  assert.equal(mediaCard.isSafeHttpUrl('https://ma.home.local:8095/'), true);
  assert.equal(mediaCard.isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(mediaCard.isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(mediaCard.isSafeHttpUrl(''), false);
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
      } else if (body.action === 'music_assistant_status') {
        commands.set(id, { status: 'completed', result: { ok: true, configured: false, enabled: false } });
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

  const body = byId.get('integrations-view-body');
  // Offline fan is collapsed by default; online light renders immediately
  const initialRows = findAll(body, (n) => n.classList.contains('integration-device-row'));
  assert.equal(initialRows.length, 1);
  assert.equal(initialRows[0].getAttribute('data-entity-id'), 'light.living');

  const lightBtn = findAll(initialRows[0], (n) => n.tagName === 'BUTTON')[0];
  assert.equal(lightBtn.textContent, '开');
  assert.equal(lightBtn.disabled, false);

  // Expanding offline section reveals the disabled offline fan row
  const offlineToggle = findAll(body, (n) => n.getAttribute('data-action') === 'toggle-offline')[0];
  assert.ok(offlineToggle, 'offline disclosure toggle should render');
  assert.match(offlineToggle.textContent, /1/);
  offlineToggle.click();

  const rows = findAll(body, (n) => n.classList.contains('integration-device-row'));
  assert.equal(rows.length, 2);
  const fanBtn = findAll(rows[1], (n) => n.tagName === 'BUTTON')[0];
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
  assert.equal(findAll(byId.get('integrations-view-body'), (n) => n.tagName === 'IMG').length, 0);

  // Accept valid data:image/ QR URL and clean up timer on close
  badQrMode = false;
  await ctrl.startQrLogin();
  assert.equal(ctrl.hasActiveQrTimer(), true);
  assert.equal(activeTimers.size, 1);
  const imgs = findAll(byId.get('integrations-view-body'), (n) => n.tagName === 'IMG');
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
  assert.ok(byId.get('integrations-view-body').textContent.includes('已登录：小栈主人 (VIP)'));
  ctrl.destroy();
});

test('extracts object-shaped music_control track.name cleanly and does not leak qrTimer if workspace closes while netease_qr_start is pending', async () => {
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
  assert.ok(byId.get('integrations-view-body').textContent.includes('晴天 - 周杰伦'));
  assert.equal(byId.get('integrations-view-body').textContent.includes('[object Object]'), false);

  await ctrl.runMusicAction('play', '晴天');
  assert.equal(ctrl.getState().music.track, '晴天 - 周杰伦');
  assert.equal(byId.get('integrations-view-body').textContent.includes('[object Object]'), false);

  // Start QR login, close workspace BEFORE RPC resolves, then resolve RPC -> zero leaked timer!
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
  assert.ok(byId.get('integrations-view-body').textContent.includes('暂无在线家庭网关设备'));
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
  assert.ok(byId.get('integrations-view-body').textContent.includes('暂不支持'));
  unsupportedCtrl.destroy();
});

test('renders Music Assistant status, player selector, play/control RPCs, and yt-dlp fallback pill', async () => {
  const { doc, byId, findAll } = createMockDom();
  const rpcCalls = [];

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          devices: [{
            deviceId: 'sc-1',
            kind: 'stackchan',
            displayName: '客厅小栈',
            online: true,
            diagnostics: {
              musicAssistant: { configured: true, enabled: true, baseUrl: 'http://192.168.1.50:8095' },
              ytdlp: { enabled: true, available: true },
            },
          }],
        }),
      };
    }
    if (url === '/api/devices/sc-1/command') {
      const { action, payload } = JSON.parse(init.body);
      rpcCalls.push({ action, payload });
      if (action === 'smart_home_status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
      }
      if (action === 'netease_status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: true, loggedIn: true, nickname: '主人', isVip: false } }) };
      }
      if (action === 'music_control') {
        return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', track: '', ytdlp: { enabled: true, available: true } }) };
      }
      if (action === 'music_assistant_status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, configured: true, enabled: true, baseUrl: 'http://192.168.1.50:8095' }) };
      }
      if (action === 'music_assistant_players') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            players: [
              { playerId: 'player_tv', name: '客厅小米电视', state: 'idle', available: true, volume: 40 },
              { playerId: 'player_sc', name: 'StackChan', state: 'playing', available: true, volume: 60 },
            ],
          }),
        };
      }
      if (action === 'music_assistant_play') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            playerId: payload.playerId || 'player_tv',
            playerName: payload.playerId === 'player_sc' ? 'StackChan' : '客厅小米电视',
            trackName: '夜曲 - 周杰伦',
            uri: 'spotify://track/123',
          }),
        };
      }
      if (action === 'music_assistant_control') {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const ctrl = ui.createIntegrationsController({
    doc,
    fetchFn,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  ctrl.open();
  await ctrl.refresh();

  const body = byId.get('integrations-view-body');
  const maCard = findAll(body, (n) => n.getAttribute('data-connector') === 'music-assistant')[0];
  assert.ok(maCard, 'Music Assistant card should render');
  assert.ok(maCard.textContent.includes('已连接'));
  assert.ok(maCard.textContent.includes('http://192.168.1.50:8095'));

  const links = findAll(maCard, (n) => n.tagName === 'A');
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'http://192.168.1.50:8095');

  const select = findAll(maCard, (n) => n.tagName === 'SELECT' && n.classList.contains('integration-select'))[0];
  assert.ok(select, 'player selector should render');
  const options = findAll(select, (n) => n.tagName === 'OPTION');
  assert.equal(options.length, 2);
  assert.equal(options[0].value, 'player_tv');
  assert.equal(options[0].textContent, '客厅小米电视');
  assert.equal(options[1].value, 'player_sc');
  assert.equal(options[1].textContent, 'StackChan');

  // Verify yt-dlp fallback pill on Netease card
  const neCard = findAll(body, (n) => n.getAttribute('data-connector') === 'netease-music')[0];
  const ytBadge = findAll(neCard, (n) => n.getAttribute('data-badge') === 'ytdlp-fallback')[0];
  assert.ok(ytBadge, 'yt-dlp fallback pill should render on Netease card');
  assert.equal(ytBadge.textContent, 'yt-dlp 兜底已就绪');

  // Switch player via select change and trigger music_assistant_play + music_assistant_control
  select.value = 'player_sc';
  select.dispatchEvent('change');
  await ctrl.playMusicAssistant('夜曲');
  const playCall = rpcCalls.find((c) => c.action === 'music_assistant_play');
  assert.deepEqual(playCall, { action: 'music_assistant_play', payload: { query: '夜曲', playerId: 'player_sc' } });
  assert.ok(byId.get('integrations-view-body').textContent.includes('已聚合播放：夜曲 - 周杰伦（StackChan）'));

  await ctrl.controlMusicAssistant('pause');
  await ctrl.controlMusicAssistant('next');
  await ctrl.controlMusicAssistant('stop');
  const ctrlActions = rpcCalls.filter((c) => c.action === 'music_assistant_control');
  assert.deepEqual(ctrlActions, [
    { action: 'music_assistant_control', payload: { playerId: 'player_sc', action: 'pause' } },
    { action: 'music_assistant_control', payload: { playerId: 'player_sc', action: 'next' } },
    { action: 'music_assistant_control', payload: { playerId: 'player_sc', action: 'stop' } },
  ]);
  ctrl.destroy();
});

test('Music Assistant card degrades gracefully when unconfigured or unsupported and rejects unsafe baseUrl', async () => {
  const { doc, byId, findAll } = createMockDom();
  let mode = 'unconfigured';

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-1', kind: 'stackchan', online: true }] }) };
    }
    const { action } = JSON.parse(init.body);
    if (action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
    if (action === 'netease_status') return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: true, loggedIn: false } }) };
    if (action === 'music_control') return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', track: '', ytdlp: { enabled: false, available: false } }) };
    if (action === 'music_assistant_status') {
      if (mode === 'unconfigured') {
        return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false, baseUrl: 'javascript:alert(1)' }) };
      }
      return { ok: false, status: 400, json: async () => ({ error: 'Invalid action' }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const ctrl = ui.createIntegrationsController({
    doc,
    fetchFn,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  ctrl.open();
  await ctrl.refresh();

  const body = byId.get('integrations-view-body');
  const maCardUnconf = findAll(body, (n) => n.getAttribute('data-connector') === 'music-assistant')[0];
  assert.ok(maCardUnconf.textContent.includes('未配置'));
  assert.ok(maCardUnconf.textContent.includes(':8095'));
  assert.equal(findAll(maCardUnconf, (n) => n.tagName === 'A').length, 0, 'unsafe javascript: URL must not render as link');
  assert.equal(findAll(maCardUnconf, (n) => n.tagName === 'SELECT').length, 0);

  // yt-dlp disabled -> pill must not render
  const neCard = findAll(body, (n) => n.getAttribute('data-connector') === 'netease-music')[0];
  assert.equal(findAll(neCard, (n) => n.getAttribute('data-badge') === 'ytdlp-fallback').length, 0);

  // Unsupported music_assistant_status -> graceful message without breaking other cards
  mode = 'unsupported';
  await ctrl.refresh();
  const maCardUnsup = findAll(body, (n) => n.getAttribute('data-connector') === 'music-assistant')[0];
  assert.ok(maCardUnsup.textContent.includes('暂不支持 Music Assistant'));
  ctrl.destroy();
});

test('Integrations mounts in right-pane HubWorkspaceShell, toggles aria-current, and deactivates cleanly on pane switch', async () => {
  const workspaceShell = require('./workspace-shell.js');
  const { doc, byId } = createMockDom();
  const shell = workspaceShell.createWorkspaceShell({ doc });
  let otherDeactivated = 0;
  shell.registerPane('device', {
    elementId: 'device-workspace-view',
    onDeactivate: () => { otherDeactivated += 1; },
  });
  const ctrl = ui.createIntegrationsController({
    doc,
    workspaceShell: shell,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ devices: [] }) }),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  ctrl.init();
  shell.activatePane('device');
  assert.equal(shell.getActivePane(), 'device');

  ctrl.open();
  assert.equal(otherDeactivated, 1, 'activating Integrations must deactivate previous workspace pane');
  assert.equal(shell.getActivePane(), 'integrations');
  assert.equal(byId.get('integrations-entry-btn').getAttribute('aria-current'), 'true');
  assert.equal(byId.get('chat-main').classList.contains('is-workspace-pane'), true);
  assert.equal(byId.get('integrations-view').classList.contains('hidden'), false);
  assert.equal(byId.get('messages-stage').classList.contains('hidden'), true);

  shell.activatePane('device');
  assert.equal(ctrl.isWorkspaceOpen(), false, 'switching to another workspace pane must close Integrations');
  assert.equal(byId.get('integrations-entry-btn').getAttribute('aria-current'), null);
  assert.equal(byId.get('integrations-view').classList.contains('hidden'), true);

  // Single-expand accordion helpers keep <= 1 section expanded
  const sections = Object.fromEntries(
    workspaceShell.SIDEBAR_COLLAPSIBLE_SECTIONS.map((k) => [k, { collapsed: k === 'rooms' || k === 'machines' ? false : true }]),
  );
  const accessors = Object.fromEntries(
    Object.entries(sections).map(([k, st]) => [k, { isCollapsed: () => st.collapsed, setCollapsed: (v) => { st.collapsed = v; } }]),
  );
  const winner = workspaceShell.reconcileSingleExpand(accessors, { preferredKey: 'machines' });
  assert.equal(winner, 'machines');
  assert.equal(Object.values(sections).filter((s) => !s.collapsed).length, 1);

  workspaceShell.expandOnlySection('devices', accessors, { persist: false });
  assert.deepEqual(
    Object.entries(sections).filter(([, s]) => !s.collapsed).map(([k]) => k),
    ['devices'],
  );
  ctrl.destroy();
});

test('IntegrationsBilibiliCard: renders QR SVG, completes QR login, imports cookie, and logs out', async () => {
  const { createBilibiliController } = require('./integrations-bilibili-card.js');
  const { doc } = createMockDom();
  const sent = [];
  const feedbacks = [];
  let isOpen = true;
  let pollCount = 0;

  const ctrl = createBilibiliController({
    doc,
    getTargetDevice: () => ({ deviceId: 'stackchan-dell-7400', online: true }),
    isRpcUnsupported: () => false,
    isOpen: () => isOpen,
    render: () => {},
    setFeedback: (kind, text) => { if (text) feedbacks.push({ kind, text }); },
    setIntervalFn: () => 42,
    clearIntervalFn: () => {},
    hubQr: {
      renderQrSvg: (text) => {
        const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('data-qr-text', text);
        return svg;
      },
    },
    sendConnectorRpc: async (action, payload) => {
      sent.push({ action, payload });
      if (action === 'bilibili_status') {
        return { ok: true, auth: { enabled: true, loggedIn: false, nickname: '', isVip: false, cookieFilePresent: false } };
      }
      if (action === 'bilibili_qr_start') {
        return { ok: true, key: 'bili_k1', qrurl: 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=bili_k1' };
      }
      if (action === 'bilibili_qr_check') {
        pollCount += 1;
        return {
          ok: true,
          code: 0,
          status: 'confirmed',
          auth: { enabled: true, loggedIn: true, nickname: 'B站用户', isVip: true, source: 'qr', cookieFilePresent: true },
        };
      }
      if (action === 'bilibili_cookie_set') {
        return { ok: true, auth: { enabled: true, loggedIn: true, nickname: '导入用户', isVip: false, source: 'cookie', cookieFilePresent: true } };
      }
      if (action === 'bilibili_logout') {
        return { ok: true, auth: { enabled: true, loggedIn: false, nickname: '', isVip: false, cookieFilePresent: false } };
      }
      return { ok: false, error: 'unexpected' };
    },
  });

  await ctrl.refresh();
  assert.equal(ctrl.state.loggedIn, false);

  await ctrl.startQrLogin();
  assert.equal(ctrl.state.qr.active, true);
  const qrCard = ctrl.renderCard();
  assert.equal(qrCard.getAttribute('data-connector'), 'bilibili');

  await ctrl.pollQrOnce();
  assert.equal(pollCount, 1);
  assert.equal(ctrl.state.loggedIn, true);
  assert.equal(ctrl.state.nickname, 'B站用户');
  assert.equal(ctrl.state.qr.active, false);

  ctrl.state.cookieDraft = 'SESSDATA=abc123';
  await ctrl.saveCookies();
  assert.equal(ctrl.state.nickname, '导入用户');
  assert.equal(ctrl.state.cookieDraft, '');

  await ctrl.logout();
  assert.equal(ctrl.state.loggedIn, false);
  isOpen = false;
  assert.ok(sent.some((s) => s.action === 'bilibili_qr_start'));
  assert.ok(sent.some((s) => s.action === 'bilibili_cookie_set'));
  assert.ok(sent.some((s) => s.action === 'bilibili_logout'));
});

test('IntegrationsUi dispatches smart_home_list and music_assistant_players in wave 1 when heartbeat diagnostics report enabled (#1440)', async () => {
  const { doc, byId } = createMockDom();
  const dispatchedActions = [];
  let releaseSlowStatus;
  const slowStatusGate = new Promise((resolve) => { releaseSlowStatus = resolve; });

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          devices: [{
            deviceId: 'stackchan-dell-7400',
            displayName: 'StackChan',
            kind: 'stackchan',
            online: true,
            diagnostics: {
              smartHome: { configured: true, enabled: true },
              musicAssistant: { configured: true, enabled: true, baseUrl: 'http://127.0.0.1:8095' },
              netease: { enabled: true, loggedIn: true, nickname: 'Cloga', isVip: true },
            },
          }],
        }),
      };
    }
    if (url.endsWith('/command')) {
      const body = JSON.parse(init.body);
      dispatchedActions.push(body.action);
      if (body.action === 'smart_home_list') {
        return { ok: true, status: 200, json: async () => ({ ok: true, devices: [{ entityId: 'light.living', domain: 'light', name: '客厅灯', state: 'on' }] }) };
      }
      if (body.action === 'music_assistant_players') {
        return { ok: true, status: 200, json: async () => ({ ok: true, players: [{ playerId: 'p1', name: '客厅音箱', state: 'idle', available: true }] }) };
      }
      // Hold status RPCs to prove smart_home_list & music_assistant_players fire in wave 1 and render incrementally
      await slowStatusGate;
      if (body.action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: true, enabled: true }) };
      if (body.action === 'music_assistant_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: true, enabled: true }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const ctrl = ui.createIntegrationsController({ doc, fetchFn, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  ctrl.open();
  const refreshPromise = ctrl.refresh();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(dispatchedActions.includes('smart_home_list'), true, 'smart_home_list must fire in wave 1 without waiting for smart_home_status');
  assert.equal(dispatchedActions.includes('music_assistant_players'), true, 'music_assistant_players must fire in wave 1 without waiting for music_assistant_status');
  assert.ok(byId.get('integrations-view-body').textContent.includes('客厅灯'), 'smart home devices must render incrementally while slower RPCs are still pending');

  releaseSlowStatus();
  await refreshPromise;
  ctrl.destroy();
});

test('Xiaomi Home card prioritizes online primary/setting controls above buttons, fixes stateless button press & number/select display, collapses offline, and preserves search focus (#1437)', async () => {
  const { doc, byId, findAll } = createMockDom();
  const rpcCalls = [];
  const sampleDevices = [
    { entityId: 'button.fan_toggle', domain: 'button', name: '风扇  风扇 开关状态切换', state: 'unavailable', protected: false },
    { entityId: 'button.scale_wake', domain: 'button', name: '米家体脂秤 S400 * 工作模式 唤醒设备', state: 'unknown', protected: false },
    { entityId: 'button.tv_exit_speaker', domain: 'button', name: '客厅的电视 * 音箱模式 退出音箱模式', state: '2026-12-31T02:01:43.639426+00:00', protected: false },
    { entityId: 'fan.living', domain: 'fan', name: '风扇  风扇', state: 'unavailable', protected: false },
    { entityId: 'light.gateway', domain: 'light', name: '网关  灯', state: 'unavailable', protected: false },
    { entityId: 'media_player.tv_idle', domain: 'media_player', name: '客厅的电视', state: 'idle', protected: false },
    { entityId: 'number.fridge_cool', domain: 'number', name: '冰箱  冷藏室 冷藏调温', state: '5', unit: '°C', protected: false },
    { entityId: 'select.fridge_mode', domain: 'select', name: '冰箱  冰箱 模式', state: '手动', protected: false },
    { entityId: 'switch.tv_speaker', domain: 'switch', name: '客厅的电视 * 音箱模式', state: 'off', protected: false },
    { entityId: 'switch.fridge_cool', domain: 'switch', name: '冰箱  冷藏室 开关', state: 'on', protected: false },
  ];

  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-1', kind: 'stackchan', online: true }] }) };
    }
    const { action, payload } = JSON.parse(init.body);
    rpcCalls.push({ action, payload });
    if (action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: true, enabled: true }) };
    if (action === 'smart_home_list') return { ok: true, status: 200, json: async () => ({ ok: true, count: sampleDevices.length, devices: sampleDevices }) };
    if (action === 'smart_home_control') return { ok: true, status: 200, json: async () => ({ ok: true, entityId: payload.entityId, service: payload.action }) };
    if (action === 'netease_status') return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: false, loggedIn: false } }) };
    if (action === 'music_control') return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', track: '' }) };
    if (action === 'music_assistant_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const ctrl = ui.createIntegrationsController({ doc, fetchFn, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  ctrl.open();
  await ctrl.refresh();

  // 1. smart_home_list requests limit: 100 to prevent truncating online switches/media players
  const listCall = rpcCalls.find((c) => c.action === 'smart_home_list');
  assert.equal(listCall?.payload?.limit, 100);

  const body = byId.get('integrations-view-body');
  const card = findAll(body, (n) => n.getAttribute('data-connector') === 'smart-home')[0];
  assert.ok(card);
  assert.match(card.textContent, /7 项可用/);
  assert.match(card.textContent, /3 项离线/);

  // 2. Default view sorts online primary (on -> idle -> off) -> settings (number/select) -> stateless buttons, hiding 3 offline entities
  const rows = findAll(card, (n) => n.classList.contains('integration-device-row'));
  assert.deepEqual(
    rows.map((r) => r.getAttribute('data-entity-id')),
    [
      'switch.fridge_cool',
      'media_player.tv_idle',
      'switch.tv_speaker',
      'number.fridge_cool',
      'select.fridge_mode',
      'button.scale_wake',
      'button.tv_exit_speaker',
    ],
  );

  // 3. Number & select format values + units cleanly and do NOT render broken turn_on toggle buttons
  const numRow = rows.find((r) => r.getAttribute('data-entity-id') === 'number.fridge_cool');
  assert.match(numRow.textContent, /5°C/);
  assert.equal(findAll(numRow, (n) => n.tagName === 'BUTTON').length, 0);
  const selRow = rows.find((r) => r.getAttribute('data-entity-id') === 'select.fridge_mode');
  assert.match(selRow.textContent, /手动/);
  assert.equal(findAll(selRow, (n) => n.tagName === 'BUTTON').length, 0);

  // 4. Stateless buttons (unknown & ISO timestamp) show 可触发 (never 不可用 / raw ISO) and send action: 'press'
  const scaleRow = rows.find((r) => r.getAttribute('data-entity-id') === 'button.scale_wake');
  assert.match(scaleRow.textContent, /可触发/);
  assert.equal(/不可用/.test(scaleRow.textContent), false);
  const tvBtnRow = rows.find((r) => r.getAttribute('data-entity-id') === 'button.tv_exit_speaker');
  assert.match(tvBtnRow.textContent, /可触发/);
  assert.equal(/2026-12-31T/.test(tvBtnRow.textContent), false);

  const pressBtn = findAll(scaleRow, (n) => n.tagName === 'BUTTON')[0];
  assert.equal(pressBtn.textContent, '触发');
  assert.equal(pressBtn.disabled, false);
  pressBtn.click();
  await new Promise((r) => setImmediate(r));
  const pressCall = rpcCalls.find((c) => c.action === 'smart_home_control' && c.payload.entityId === 'button.scale_wake');
  assert.deepEqual(pressCall?.payload, { entityId: 'button.scale_wake', action: 'press' });
  assert.match(body.textContent, /已触发/);

  // 5. Filter pill switches to 按键 only (2 buttons) and back to 常用控制 (5 primary+settings)
  const freshCard = findAll(body, (n) => n.getAttribute('data-connector') === 'smart-home')[0];
  const buttonsPill = findAll(freshCard, (n) => n.getAttribute('data-filter') === 'buttons')[0];
  assert.ok(buttonsPill);
  buttonsPill.click();
  assert.deepEqual(
    findAll(freshCard, (n) => n.classList.contains('integration-device-row')).map((r) => r.getAttribute('data-entity-id')),
    ['button.scale_wake', 'button.tv_exit_speaker'],
  );

  // 6. Search input filters across both online and offline devices WITHOUT replacing the <input> node
  const searchInput = findAll(freshCard, (n) => n.classList.contains('integration-search-input'))[0];
  assert.ok(searchInput, 'search input should render when devices > 6');
  searchInput.value = '风扇';
  searchInput.dispatchEvent('input');
  assert.equal(
    findAll(freshCard, (n) => n.classList.contains('integration-search-input'))[0],
    searchInput,
    'filtering must update list in place without recreating search input',
  );
  const searchedRows = findAll(freshCard, (n) => n.classList.contains('integration-device-row'));
  assert.deepEqual(
    searchedRows.map((r) => r.getAttribute('data-entity-id')),
    ['fan.living', 'button.fan_toggle'],
  );
  assert.match(searchedRows[0].textContent, /离线/);
  // While global search is active, filter pills must not report aria-pressed="true"
  assert.equal(
    findAll(freshCard, (n) => n.classList.contains('integration-filter-pill') && n.getAttribute('aria-pressed') === 'true').length,
    0,
  );

  // 7. Clicking a filter pill exits search, clears input value, and switches cleanly to that category
  const commonPill = findAll(freshCard, (n) => n.getAttribute('data-filter') === 'common')[0];
  commonPill.click();
  assert.equal(searchInput.value, '');
  assert.equal(ctrl.getState().smartHome.query, '');
  assert.equal(commonPill.getAttribute('aria-pressed'), 'true');
  assert.equal(findAll(freshCard, (n) => n.classList.contains('integration-device-row')).length, 5);
  ctrl.destroy();
});

test('Xiaomi Home card clears stale query when list shrinks to <= 6 and keeps non-button fallback domains out of 按键 filter (#1437)', () => {
  const smartHomeCard = require('./integrations-smart-home-card.js');
  const { doc, findAll } = createMockDom();
  const baseDeps = {
    doc,
    makeEl: mediaCard.makeEl,
    makeSvg: mediaCard.makeSvg,
    targetDevice: { deviceId: 'sc-1', online: true },
    rpcUnsupported: false,
    loading: false,
    onControlDevice: async () => {},
  };

  // 1. Stale query clears automatically when devices <= 6 hides search box
  const shShort = {
    configured: true,
    enabled: true,
    devices: [
      { entityId: 'light.living', domain: 'light', name: '客厅灯', state: 'on', protected: false },
      { entityId: 'update.ha_core', domain: 'update', name: 'HA Core 更新', state: 'off', protected: true },
    ],
    pendingEntityIds: new Set(),
    filter: 'all',
    query: '风扇',
    showOffline: false,
  };
  const card = smartHomeCard.renderSmartHomeCard({ ...baseDeps, smartHome: shShort });
  assert.equal(shShort.query, '', 'stale query must clear when search input is hidden');
  assert.equal(findAll(card, (n) => n.classList.contains('integration-search-input')).length, 0);
  // 2. Protected update.* entity must NOT trigger 按键 filter pill or count as a button
  assert.equal(findAll(card, (n) => n.getAttribute('data-filter') === 'buttons').length, 0);
  const rows = findAll(card, (n) => n.classList.contains('integration-device-row'));
  assert.deepEqual(rows.map((r) => r.getAttribute('data-entity-id')), ['light.living', 'update.ha_core']);
  assert.match(rows[1].textContent, /已保护/);

  // 3. When real buttons also exist, update.* stays in tier 3 (after buttons) and out of 按键 filter
  const shMixed = {
    configured: true,
    enabled: true,
    devices: [
      { entityId: 'update.ha_core', domain: 'update', name: 'HA Core 更新', state: 'off', protected: true },
      { entityId: 'button.scale_wake', domain: 'button', name: '体脂秤 唤醒', state: 'unknown', protected: false },
      { entityId: 'light.living', domain: 'light', name: '客厅灯', state: 'on', protected: false },
    ],
    pendingEntityIds: new Set(),
    filter: 'all',
    query: '',
    showOffline: false,
  };
  const mixedCard = smartHomeCard.renderSmartHomeCard({ ...baseDeps, smartHome: shMixed });
  assert.deepEqual(
    findAll(mixedCard, (n) => n.classList.contains('integration-device-row')).map((r) => r.getAttribute('data-entity-id')),
    ['light.living', 'button.scale_wake', 'update.ha_core'],
  );
  const btnPill = findAll(mixedCard, (n) => n.getAttribute('data-filter') === 'buttons')[0];
  assert.equal(btnPill.textContent, '按键 (1)');
  btnPill.click();
  assert.deepEqual(
    findAll(mixedCard, (n) => n.classList.contains('integration-device-row')).map((r) => r.getAttribute('data-entity-id')),
    ['button.scale_wake'],
  );
});

test('Xiaomi Home card shows reassuring connected banner when HA is healthy but all entities are offline (#1437)', async () => {
  const { doc, byId, findAll } = createMockDom();
  const offlineOnly = [
    { entityId: 'fan.living', domain: 'fan', name: '风扇', state: 'unavailable', protected: false },
    { entityId: 'light.gateway', domain: 'light', name: '网关 灯', state: 'unavailable', protected: false },
  ];
  const fetchFn = async (url, init = {}) => {
    if (url === '/api/devices') {
      return { ok: true, status: 200, json: async () => ({ devices: [{ deviceId: 'sc-1', kind: 'stackchan', online: true }] }) };
    }
    const { action } = JSON.parse(init.body);
    if (action === 'smart_home_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: true, enabled: true }) };
    if (action === 'smart_home_list') return { ok: true, status: 200, json: async () => ({ ok: true, count: 2, devices: offlineOnly }) };
    if (action === 'netease_status') return { ok: true, status: 200, json: async () => ({ ok: true, auth: { enabled: false, loggedIn: false } }) };
    if (action === 'music_control') return { ok: true, status: 200, json: async () => ({ ok: true, state: 'idle', track: '' }) };
    if (action === 'music_assistant_status') return { ok: true, status: 200, json: async () => ({ ok: true, configured: false, enabled: false }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const ctrl = ui.createIntegrationsController({ doc, fetchFn, setIntervalFn: () => 1, clearIntervalFn: () => {} });
  ctrl.open();
  await ctrl.refresh();
  const card = findAll(byId.get('integrations-view-body'), (n) => n.getAttribute('data-connector') === 'smart-home')[0];
  assert.match(card.textContent, /Home Assistant 连接正常.*2 项.*离线/);
  assert.equal(findAll(card, (n) => n.classList.contains('integration-device-row')).length, 0);
  const toggle = findAll(card, (n) => n.getAttribute('data-action') === 'toggle-offline')[0];
  assert.ok(toggle);
  toggle.click();
  assert.equal(findAll(card, (n) => n.classList.contains('integration-device-row')).length, 2);
  ctrl.destroy();
});
