import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRoverDeviceAdapter } from '../adapters/rover-device/src/index.mjs';

function readRoverSource() {
  return ['rover-command.js', 'rover-workspace.js']
    .map(file => fs.readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')).join('\n');
}

function createMiniDom() {
  const docListeners = new Map();
  class MiniElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.type = '';
      this.value = '';
      this.placeholder = '';
      this.maxLength = 0;
      this.max = 0;
      this.disabled = false;
      this.isConnected = true;
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          if (force === true) set.add(cls);
          else if (force === false) set.delete(cls);
          else if (set.has(cls)) set.delete(cls);
          else set.add(cls);
          this.className = Array.from(set).join(' ');
        },
        contains: (cls) => this.className.split(/\s+/).includes(cls),
      };
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    appendChild(child) { this.children.push(child); return child; }
    replaceChildren(...children) { this.children = children; }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    dispatch(ev, payload = {}) {
      for (const fn of this.listeners.get(ev) || []) fn(payload);
    }
    click() { if (!this.disabled) this.dispatch('click', {}); }
    querySelectorAll(pred) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (pred === 'button' ? c.tagName === 'BUTTON' : true) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  return {
    hidden: false,
    activeElement: null,
    createElement: (tag) => new MiniElement(tag),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { docListeners.get(ev)?.delete(fn); },
    dispatch(ev, payload = {}) {
      for (const fn of [...(docListeners.get(ev) || [])]) fn(payload);
    },
    listenerCount(ev) { return docListeners.get(ev)?.size || 0; },
  };
}

test('web/rover-workspace.js has zero HTML sinks and renders V2 cockpit controls (LED PWM, OLED, tap/hold, keyboard, lock-free stop) (#1594)', async () => {
  const src = readRoverSource();
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|style=/.test(src), false, 'strict CSP: zero HTML sinks or inline styles');

  // Verify every CSS var(--token) referenced in web/rover-workspace.css is defined in web/styles.css :root
  const roverCss = fs.readFileSync(new URL('./rover-workspace.css', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const usedTokens = new Set([...roverCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((m) => m[1]));
  assert.ok(usedTokens.size > 0);
  for (const token of usedTokens) {
    assert.ok(stylesCss.includes(`${token}:`), `CSS token ${token} must be defined in web/styles.css`);
  }

  const winListeners = new Map();
  const win = {
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { winListeners.get(ev)?.delete(fn); },
  };
  const doc = createMiniDom();
  vm.runInNewContext(src, { window: win, document: doc, setTimeout, clearTimeout, setInterval, clearInterval, AbortController });

  const sent = [];
  const card = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-test',
    displayName: '微雪越野小车',
    kind: 'mobile_robot',
    online: true,
    hasExternalLed: true,
    hardwareReachable: true,
    connectedHardware: [{ id: 'chassis', mode: 'wifi-http' }],
    diagnostics: {
      hardwareHealth: {
        batteryLevel: 68,
        battery: { level: 68 },
        packVoltageV: 10.93,
        tempC: 20.2,
        uptimeS: 3900,
        imu: { roll: -20.7, pitch: -23.8, yaw: -126.9 },
        moving: false,
      },
    },
  }, {
    sendCommand: (_dev, action, payload, _label, opts) => sent.push({ action, payload, opts }),
    livePollMs: 0,
  });

  const allNodes = card.querySelectorAll('*');
  const renderedText = allNodes.map((n) => n.textContent).join(' ');
  assert.match(renderedText, /68%.*10\.93V/);
  assert.match(renderedText, /20\.2°C/);
  assert.doesNotMatch(renderedText, /补光灯/);
  assert.match(renderedText, /chassis/);
  assert.match(renderedText, /坡度 23\.8°/);
  assert.match(renderedText, /运行 1h 5m/);

  const batBar = allNodes.find((n) => n.dataset.roverBatteryBar === '1');
  assert.equal(batBar?.tagName, 'PROGRESS');
  assert.equal(batBar?.value, 68);

  const buttons = card.querySelectorAll('button');
  const fwd = buttons.find((b) => b.dataset.roverAction === 'forward');
  const stop = buttons.find((b) => b.dataset.roverAction === 'stop');
  const ledMed = buttons.find((b) => b.dataset.roverLed === '170');
  const ledOff = buttons.find((b) => b.dataset.roverLed === '0');
  const holdModeBtn = buttons.find((b) => b.dataset.roverMode === 'hold');
  const oledSend = buttons.find((b) => b.dataset.roverAction === 'set-oled');
  const oledClear = buttons.find((b) => b.dataset.roverAction === 'clear-oled');
  const oledSelect = allNodes.find((n) => n.dataset.roverOledLine === '1');
  const oledInput = allNodes.find((n) => n.dataset.roverOledInput === '1');
  assert.ok(fwd && stop && ledMed && ledOff && holdModeBtn && oledSend && oledClear && oledSelect && oledInput);

  // Tap drive
  fwd.click();
  assert.equal(sent[0].action, 'drive');
  assert.equal(sent[0].payload.velocity, 0.25);
  assert.equal(sent[0].payload.durationMs, 1000);
  assert.equal(sent[0].payload.watchdogTimeoutMs, 500);
  assert.equal(sent[0].payload.minBatteryPct, 15);

  // Lock-free emergency stop passes bypassBusy=true
  stop.click();
  assert.equal(sent[1].action, 'stop');
  assert.equal(sent[1].opts?.bypassBusy, true);

  // 4-step LED PWM brightness
  ledMed.click();
  assert.equal(sent[2].action, 'set_led');
  assert.deepEqual({ ...sent[2].payload }, { brightness: 170 });
  ledOff.click();
  assert.deepEqual({ ...sent[3].payload }, { brightness: 0 });

  // OLED display text + clear
  oledSelect.value = '2';
  oledSelect.dispatch('change');
  oledInput.value = 'Hello Rover';
  oledInput.dispatch('input');
  oledSend.click();
  assert.equal(sent[4].action, 'set_oled');
  assert.deepEqual({ ...sent[4].payload }, { lineNum: 2, text: 'Hello Rover' });
  oledClear.click();
  assert.deepEqual({ ...sent[5].payload }, { lineNum: 2, text: '' });

  // Hold-to-drive mode: pointerdown drives, pointerup stops, synthetic click after pointerup is ignored
  sent.length = 0;
  holdModeBtn.click();
  fwd.dispatch('pointerdown', { pointerId: 1, preventDefault() {} });
  assert.equal(sent[0].action, 'drive');
  assert.equal(sent[0].payload.durationMs, 500, 'only the browser may renew a hold');
  fwd.dispatch('pointerup', { pointerId: 1 });
  assert.equal(sent[1].action, 'stop');
  assert.equal(sent[1].opts?.bypassBusy, true);
  fwd.click(); // synthetic click in hold mode must NOT re-trigger drive
  assert.equal(sent.length, 2);

  // Keyboard shortcuts: W drives in hold mode, Space emergency-stops, editing input ignores keys
  await new Promise(setImmediate);
  sent.length = 0;
  doc.dispatch('keydown', { key: 'w', preventDefault() {} });
  assert.equal(sent[0].action, 'drive');
  doc.dispatch('keydown', { key: ' ', code: 'Space', preventDefault() {} });
  assert.equal(sent[1].action, 'stop');
  assert.equal(sent[1].opts?.bypassBusy, true);

  sent.length = 0;
  doc.activeElement = oledInput;
  doc.dispatch('keydown', { key: 'w', target: oledInput, preventDefault() {} });
  doc.dispatch('keydown', { key: ' ', target: oledInput, preventDefault() {} });
  assert.equal(sent.length, 0, 'keyboard shortcuts must be ignored while editing OLED input');
  doc.activeElement = null;

  // Cleanup unregisters global keyboard listeners cleanly
  win.RoverWorkspaceUi.stopAll();
  assert.equal(doc.listenerCount('keydown'), 0);
  assert.equal(doc.listenerCount('keyup'), 0);

  // Bare WAVE ROVER without external 12V LED hides the unused headlight PWM row by default (#1611)
  const bareCard = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-bare',
    displayName: '裸车',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
  }, { livePollMs: 0 });
  assert.equal(bareCard.querySelectorAll('button').some((b) => b.dataset.roverLed !== undefined), false);
  assert.equal(bareCard.querySelectorAll('button').some((b) => b.dataset.roverAction === 'set-oled'), true);
  win.RoverWorkspaceUi.stopAll();
});

function roverFixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  const win = createMiniDom(), doc = createMiniDom();
  vm.runInNewContext(readRoverSource(), {
    window: win, document: doc, Date, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL,
  });
  t.after(() => win.RoverWorkspaceUi.stopAll());
  const mount = (deviceId, ctx) => {
    const card = win.RoverWorkspaceUi.renderRoverCard({ deviceId, kind: 'mobile_robot', online: true }, { livePollMs: 0, ...ctx });
    const buttons = card.querySelectorAll('button');
    return { card, hold: buttons.find(b => b.dataset.roverMode === 'hold'), forward: buttons.find(b => b.dataset.roverAction === 'forward') };
  };
  const advance = async (ms, step = 50) => {
    await new Promise(setImmediate);
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      t.mock.timers.tick(Math.min(step, ms - elapsed));
      await new Promise(setImmediate);
    }
  };
  return { win, doc, mount, advance };
}

test('cloud receipts win before POST or during a stalled poll, match all IDs and compare measured RTT via a private launcher', async t => {
  const { win, mount, advance } = roverFixture(t);
  const queued = Promise.withResolvers();
  let polls = 0, signal;
  const { card, forward } = mount('A', {
    sendCommand: () => queued.promise,
    fetchImpl: async (url, opts) => {
      if (url === '/api/devices') return { ok: false };
      polls++;
      signal = opts.signal;
      return new Promise(() => {});
    },
  });
  const update = lanUrl => win.RoverWorkspaceUi.updateDevice({ deviceId: 'A', online: true, kind: 'mobile_robot', lanUrl });
  const links = () => card.querySelectorAll('*').filter(n => n.tagName === 'A' && !n.hidden);
  for (const url of ['https://example.org', 'http://localhost', 'http://user@10.1.2.3:18790', 'http://10.1.2.3/?token=bad']) {
    update(url);
    assert.equal(links().length, 0);
  }
  update('http://192.168.1.20:18790');
  assert.equal(links()[0].href, 'http://192.168.1.20:18790/rover');
  assert.equal(links()[0].rel, 'noopener noreferrer');
  const push = (fields = {}, from = 'server') => win.RoverCommandUi.handleReceiptFrame({ from, data: {
    type: 'device.command.result', deviceId: 'A', commandId: 'cmd_a', action: 'drive', ok: true,
    data: { chassisRttMs: 12 }, ...fields,
  } });
  forward.click();
  await advance(65);
  push();
  queued.resolve({ ok: true, commandId: 'cmd_a' });
  await advance(200);
  assert.equal(polls, 0);
  const rtt = card.querySelectorAll('*').find(n => n.dataset.roverRtt);
  assert.match(rtt.textContent, /推送.*65 ms.*12 ms/);
  assert.match(links()[0].href, /#cloudMs=65$/);
  const { forward: next, card: second } = mount('B', {
    sendCommand: () => ({ ok: true, commandId: 'cmd_b' }), receiptPollMs: 10,
    fetchImpl: async (url, opts) => {
      if (url === '/api/devices') return { ok: false };
      signal = opts.signal;
      return new Promise(() => {});
    },
  });
  next.click();
  await advance(20);
  push({ commandId: 'cmd_b' });
  push({ deviceId: 'B', action: 'stop', commandId: 'cmd_b' });
  push({ deviceId: 'B', commandId: 'cmd_b' }, 'group');
  await advance(1);
  assert.equal(signal.aborted, false);
  push({ deviceId: 'B', commandId: 'cmd_b', ok: false, errorCode: 'ROVER_LOW_BATTERY' });
  await advance(1);
  assert.equal(signal.aborted, true);
  assert.match(second.querySelectorAll('*').find(n => n.dataset.roverStatus).textContent, /ROVER_LOW_BATTERY/);
});

test('multi-rover keyboard refuses ambiguity, transfers a hold safely and targets only the selected cockpit', async t => {
  const { doc, mount, advance } = roverFixture(t);
  const sent = [];
  const sendCommand = ({ deviceId }, action) => {
    sent.push(`${deviceId}:${action}`);
    return { ok: true, commandId: `cmd_${sent.length}` };
  };
  const a = mount('A', { sendCommand }), b = mount('B', { sendCommand });
  mount('drawer', { sendCommand, embedded: true });
  const press = key => doc.dispatch('keydown', { key });
  press('w');
  press('ArrowUp');
  press(' ');
  assert.deepEqual(sent, []);

  a.hold.click();
  a.card.dispatch('focusin');
  press('W');
  assert.deepEqual(sent, ['A:drive']);
  b.card.dispatch('pointerdown');
  assert.deepEqual(sent, ['A:drive', 'A:stop']);
  b.hold.click();
  press('w');
  press(' ');
  await advance(1000);
  assert.deepEqual(sent, ['A:drive', 'A:stop', 'B:drive', 'B:stop']);
  doc.dispatch('keyup', { key: 'w' });
  b.card.isConnected = false;
  press('ArrowLeft');
  doc.dispatch('keyup', { key: 'ArrowLeft', target: doc.createElement('input') });
  assert.deepEqual(sent.slice(4), ['A:drive', 'A:stop']);
});

test('continuous hold renews before the real 500ms rover watchdog and pointerup cancels renewals', async t => {
  const { mount, advance } = roverFixture(t);
  const events = [];
  const speeds = [];
  let lastPulse;
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: 'test-only', logger: {}, nowMs: Date.now,
    roverClient: {
      fetchTelemetry: async () => ({ batteryPct: 70 }),
      drive: async ({ velocity }) => { speeds.push(velocity); events.push('drive'); },
      stop: async () => events.push('stop'),
    },
  });
  await adapter.refreshTelemetry();
  const { hold, forward } = mount('A', {
    sendCommand: async (_, action, payload) => {
      const commandId = `cmd_${events.length + 1}`;
      if (action === 'drive') lastPulse = payload;
      const result = await adapter.executeCommand({ action, payload });
      if (action === 'drive') await new Promise(resolve => setTimeout(resolve, 300));
      return { ...result, commandId };
    },
  });
  hold.click();
  forward.dispatch('pointerdown');
  await advance(1300);
  assert.equal(events.includes('stop'), false, 'watchdog fired mid-hold');
  assert.ok(events.length >= 5);
  const cruise = speeds.indexOf(lastPulse.velocity);
  assert.ok(cruise > 0 && speeds.slice(cruise).every(v => v === lastPulse.velocity), 'no speed dips on hold renewals');
  forward.dispatch('pointerup');
  assert.equal(events.at(-1), 'stop');
  const count = events.length;
  await advance(1000);
  assert.equal(events.length, count);
  // Simulate loss of contact after a real hold pulse, with no release or further renewals.
  await adapter.executeCommand({ action: 'drive', payload: lastPulse });
  await advance(450);
  assert.equal(events.at(-1), 'drive');
  await advance(50);
  assert.equal(events.at(-1), 'stop', 'the unrenewed hold must still time out at 500ms');
  assert.deepEqual(events.slice(count), ['drive', 'drive', 'drive', 'drive', 'drive', 'stop']);
  const [start, rising, peak, falling, end] = speeds.slice(-5);
  assert.ok(start > 0 && start < rising && rising < peak && peak === lastPulse.velocity);
  assert.ok(peak > falling && falling > end && end > 0);
  await advance(500);
  assert.equal(events.length, count + 6, 'the adapter must not restart the lost hold');
});

test('slow hold POSTs never overlap or delay release, blur, hiding or Space; late responses cannot restart motion', async t => {
  const { win, doc, mount, advance } = roverFixture(t);
  const pending = [], posted = [];
  const { hold, forward } = mount('A', {
    fetchImpl: async (url, init) => {
      if (url === '/api/devices') return Response.json({ devices: [] });
      if (url.includes('/commands/')) return Response.json({ deviceId: 'A', status: 'completed',
        result: { action: 'stop', commandId: 'cmd_stop', ok: true } });
      const { action } = JSON.parse(init.body);
      posted.push(action);
      if (action === 'drive') await new Promise(resolve => pending.push(resolve));
      return Response.json({ ok: true, command: { commandId: `cmd_${action}` } });
    },
  });
  hold.click();
  for (const release of ['pointerup', 'keyup', 'blur', 'visibilitychange', 'Space']) {
    posted.length = 0;
    if (release === 'pointerup') forward.dispatch('pointerdown');
    else doc.dispatch('keydown', { key: 'w' });
    await advance(1500);
    assert.deepEqual(posted, ['drive'], release);
    if (release === 'pointerup') forward.dispatch(release);
    if (release === 'keyup') doc.dispatch(release, { key: 'w' });
    if (release === 'blur') win.dispatch(release);
    if (release === 'visibilitychange') { doc.hidden = true; doc.dispatch(release); doc.hidden = false; }
    if (release === 'Space') doc.dispatch('keydown', { key: ' ' });
    assert.deepEqual(posted, ['drive', 'stop'], release);
    pending.shift()();
    await advance(1000);
    assert.deepEqual(posted, ['drive', 'stop'], release);
  }
});

test('web/rover-workspace.js direct fetch pipeline polls real command receipts, surfaces errors, and updates telemetry in place (#1594)', async () => {
  const src = readRoverSource();
  const win = { addEventListener() {}, removeEventListener() {} };
  const doc = createMiniDom();
  vm.runInNewContext(src, { window: win, document: doc, setTimeout, clearTimeout, setInterval, clearInterval, AbortController });

  const calls = [];
  let batteryNow = 55;
  let nextReceipt = { commandId: 'cmd_r_1', action: 'drive', ok: false, error: '电量过低 (10% < 阈值 15%)，已拒绝驱动并急停。' };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/command')) {
      return { ok: true, status: 202, json: async () => ({ ok: true, command: { commandId: 'cmd_r_1' } }) };
    }
    if (url.includes('/commands/cmd_r_1')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, deviceId: 'rover-1', status: 'completed', result: nextReceipt }) };
    }
    if (url === '/api/devices') {
      batteryNow = 10;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          devices: [{
            deviceId: 'rover-1',
            displayName: '微雪越野小车',
            kind: 'mobile_robot',
            online: true,
            hardwareReachable: true,
            connectedHardware: [{ id: '192.168.31.38' }],
            diagnostics: { hardwareHealth: { batteryLevel: batteryNow, packVoltageV: 9.9, tempC: 22.5, imu: { roll: 0, pitch: 0, yaw: 90 }, moving: false } },
          }],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  };

  const card = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-1',
    displayName: '微雪越野小车',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    connectedHardware: [{ id: '192.168.31.38' }],
    diagnostics: { hardwareHealth: { batteryLevel: 55, packVoltageV: 11.2, tempC: 21.0, imu: { roll: 0, pitch: 0, yaw: 0 }, moving: false } },
  }, {
    fetchImpl,
    receiptPollMs: 10,
    receiptTimeoutMs: 500,
    livePollMs: 0,
  });

  const fwd = card.querySelectorAll('button').find((b) => b.dataset.roverAction === 'forward');
  fwd.click();
  await new Promise((r) => setTimeout(r, 60));

  const statusNode = card.querySelectorAll('*').find((n) => n.dataset.roverStatus === '1');
  const batNode = card.querySelectorAll('*').find((n) => n.dataset.roverMetric === 'battery');
  assert.match(statusNode.textContent, /电量过低/);
  assert.equal(statusNode.classList.contains('is-error'), true);
  assert.match(batNode.textContent, /10%.*9\.90V/);
  assert.ok(calls.some((c) => c.url === '/api/devices/rover-1/command'));
  assert.ok(calls.some((c) => c.url === '/api/devices/rover-1/commands/cmd_r_1'));
  assert.ok(calls.some((c) => c.url === '/api/devices'));

  win.RoverWorkspaceUi.stopAll();
});

test('web/rover-workspace.js handles null IMU values, stale drive errors after stop, detached timer disposal, and hold-safe lifecycle (#1594)', async () => {
  const src = readRoverSource();
  const win = { addEventListener() {}, removeEventListener() {} };
  const doc = createMiniDom();
  vm.runInNewContext(src, { window: win, document: doc, setTimeout, clearTimeout, setInterval, clearInterval, AbortController });

  // P2 #2: null/empty IMU values must never coerce to 0°
  const nullTilt = win.RoverWorkspaceUi.classifyTilt({ roll: null, pitch: null, yaw: null });
  assert.equal(nullTilt.label, '无姿态');
  assert.equal(nullTilt.tone, 'muted');
  assert.equal(nullTilt.maxDeg, null);
  assert.equal(win.RoverWorkspaceUi.formatCompassHeading(null), '--');
  assert.equal(win.RoverWorkspaceUi.formatCompassHeading(''), '--');

  // P1 #3: detached card before first livePollMs tick disposes immediately without polling or leaking keydown
  let pollCount = 0;
  const detachedCard = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-detach',
    displayName: 'Detached Rover',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
  }, {
    fetchImpl: async (url) => {
      if (url === '/api/devices') pollCount += 1;
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
    livePollMs: 20,
  });
  detachedCard.isConnected = false;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pollCount, 0, 'detached card must stop immediately without polling /api/devices');
  assert.equal(doc.listenerCount('keydown'), 0, 'detached card must unregister keydown listener');

  // P1 #2 + P2 #1: stale in-flight drive 504 never overwrites emergency stop; syncVisibleDevices disposes & stops active hold
  let resolveDrive;
  const posted = [];
  const card = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-race',
    displayName: 'Race Rover',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    diagnostics: { hardwareHealth: { batteryLevel: 70, packVoltageV: 11.5, tempC: 20, imu: { roll: null, pitch: null, yaw: null }, moving: false } },
  }, {
    fetchImpl: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      posted.push({ url, action: body?.action });
      if (body?.action === 'drive') {
        return new Promise((resolve) => { resolveDrive = resolve; });
      }
      if (body?.action === 'stop') {
        return { ok: true, status: 202, json: async () => ({ ok: true, command: { commandId: 'cmd_stop_1' } }) };
      }
      if (url.includes('/commands/cmd_stop_1')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, deviceId: 'rover-race', status: 'completed',
          result: { commandId: 'cmd_stop_1', action: 'stop', ok: true } }) };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
    receiptPollMs: 10,
    livePollMs: 3000,
  });

  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false, 'idle rover allows 30s refresh to update in-place');
  // In-place updateDevice updates telemetry without tearing down controller
  assert.equal(win.RoverWorkspaceUi.updateDevice({
    deviceId: 'rover-race',
    displayName: 'Race Rover',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    diagnostics: { hardwareHealth: { batteryLevel: 65, packVoltageV: 11.3, tempC: 22, imu: { roll: 0, pitch: 0, yaw: 0 }, moving: false } },
  }), true);
  const batNode = card.querySelectorAll('*').find((n) => n.dataset.roverMetric === 'battery');
  assert.match(batNode.textContent, /65%.*11\.30V/);

  const fwd = card.querySelectorAll('button').find((b) => b.dataset.roverAction === 'forward');
  const stopBtn = card.querySelectorAll('button').find((b) => b.dataset.roverAction === 'stop');
  const holdMode = card.querySelectorAll('button').find((b) => b.dataset.roverMode === 'hold');
  const statusNode = card.querySelectorAll('*').find((n) => n.dataset.roverStatus === '1');

  win.RoverWorkspaceUi.updateDevice({ deviceId: 'rover-race', online: true,
    diagnostics: { hardwareHealth: { imu: { roll: null, pitch: 0, yaw: null } } } });
  assert.equal(card.querySelectorAll('*').find(n => n.dataset.roverMetric === 'imu').textContent, '-- / 0° / --');

  // Fire slow drive, then emergency stop, then resolve slow drive with 504
  fwd.click();
  stopBtn.click();
  await new Promise((r) => setTimeout(r, 35));
  assert.match(statusNode.textContent, /紧急停止/);
  resolveDrive({ ok: false, status: 504, json: async () => ({ error: 'Gateway Timeout' }) });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(statusNode.textContent, /紧急停止/, 'stale drive 504 must not overwrite emergency stop status');
  assert.equal(statusNode.classList.contains('is-error'), false);

  // Disposing while actively holding a pad button must dispatch stop automatically
  holdMode.click();
  const stopCountBefore = posted.filter((p) => p.action === 'stop').length;
  fwd.dispatch('pointerdown', { pointerId: 2, preventDefault() {} });
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), true, 'active hold must mark rover interactive busy');
  win.RoverWorkspaceUi.syncVisibleDevices([]);
  const stopCountAfter = posted.filter((p) => p.action === 'stop').length;
  assert.equal(stopCountAfter, stopCountBefore + 1, 'disposing an active hold must automatically send stop');
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false);
  assert.equal(doc.listenerCount('keydown'), 0);
});

test('web/rover-workspace.js resets isInteractiveBusy after receipt completion/timeout/failure and binds blur/visibilitychange on embedded cards (#1594)', async t => {
  const { win, doc, advance } = roverFixture(t);

  let mode = 'ok';
  const card = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-busy-reset',
    displayName: 'Busy Reset Rover',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    diagnostics: { hardwareHealth: { batteryLevel: 80, packVoltageV: 11.7, tempC: 21, imu: { roll: 0, pitch: 0, yaw: 0 }, moving: false } },
  }, {
    fetchImpl: async (url) => {
      if (url.endsWith('/command')) {
        if (mode === 'http_403') return { ok: false, status: 403, json: async () => ({ error: 'Owner only' }) };
        if (mode === 'network_err') throw new Error('offline');
        if (mode === 'no_cmd_id') return { ok: true, status: 202, json: async () => ({ ok: true }) };
        return { ok: true, status: 202, json: async () => ({ ok: true, command: { commandId: `cmd_${mode}` } }) };
      }
      if (url.includes('/commands/cmd_ok')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, deviceId: 'rover-busy-reset', status: 'completed',
          result: { commandId: 'cmd_ok', action: 'stop', ok: true } }) };
      }
      if (url.includes('/commands/cmd_timeout')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, deviceId: 'rover-busy-reset', status: 'pending' }) };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
    receiptPollMs: 10,
    receiptTimeoutMs: 40,
    livePollMs: 0,
  });

  const stopBtn = card.querySelectorAll('button').find((b) => b.dataset.roverAction === 'stop');

  // 1) Receipt completion clears isInteractiveBusy() back to false
  mode = 'ok';
  stopBtn.click();
  await advance(10);
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false, 'must clear busy after completed receipt');

  // 2) Receipt timeout clears isInteractiveBusy() back to false
  mode = 'timeout';
  stopBtn.click();
  await advance(40, 10);
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false, 'must clear busy after receipt timeout');

  // 3) Failed POST (403), network error, and missing commandId all clear isInteractiveBusy()
  for (const m of ['http_403', 'network_err', 'no_cmd_id']) {
    mode = m;
    stopBtn.click();
    await advance(0);
    assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false, `must clear busy after ${m}`);
  }
  win.RoverWorkspaceUi.stopDevice('rover-busy-reset');

  // 4) Embedded card skips keydown/keyup, binds blur/visibilitychange to auto-stop hold, and cleans them up on stopDevice
  const embeddedActions = [];
  const embCard = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-embedded',
    displayName: 'Embedded Rover',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    diagnostics: { hardwareHealth: { batteryLevel: 80, packVoltageV: 11.7, tempC: 21, imu: { roll: 0, pitch: 0, yaw: 0 }, moving: false } },
  }, {
    embedded: true,
    fetchImpl: async (_url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      if (body?.action) embeddedActions.push(body.action);
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    },
    livePollMs: 0,
  });

  assert.equal(doc.listenerCount('keydown'), 0, 'embedded card must not bind global keydown');
  assert.equal(doc.listenerCount('keyup'), 0, 'embedded card must not bind global keyup');
  assert.equal(doc.listenerCount('visibilitychange'), 1, 'embedded card must bind visibilitychange safety stop');
  assert.equal(win.listenerCount('blur'), 1, 'embedded card must bind blur safety stop');

  const embHold = embCard.querySelectorAll('button').find((b) => b.dataset.roverMode === 'hold');
  const embFwd = embCard.querySelectorAll('button').find((b) => b.dataset.roverAction === 'forward');
  embHold.click();
  embFwd.dispatch('pointerdown', { pointerId: 7, preventDefault() {} });
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), true);
  win.dispatch('blur');
  assert.ok(embeddedActions.includes('stop'), 'window blur must auto-stop embedded hold-drive');
  await advance(0);
  assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false);

  // visibilitychange hidden also auto-stops embedded hold-drive
  const stopsBeforeVis = embeddedActions.filter((a) => a === 'stop').length;
  embFwd.dispatch('pointerdown', { pointerId: 8, preventDefault() {} });
  doc.hidden = true;
  doc.dispatch('visibilitychange');
  assert.equal(embeddedActions.filter((a) => a === 'stop').length, stopsBeforeVis + 1, 'visibilitychange hidden must auto-stop embedded hold-drive');
  doc.hidden = false;

  win.RoverWorkspaceUi.stopDevice('rover-embedded');
  assert.equal(doc.listenerCount('visibilitychange'), 0, 'stopDevice must remove embedded visibilitychange listener');
  assert.equal(win.listenerCount('blur'), 0, 'stopDevice must remove embedded blur listener');
});

test('rover verifies receipt identity and actual failures before changing PWM, and retains five traces', async t => {
  const { win, advance } = roverFixture(t);
  let number = 0, receipt = {}, postMode = 'ok', lookupMode = 'ok';
  const card = win.RoverWorkspaceUi.renderRoverCard({ deviceId: 'car', kind: 'mobile_robot', online: true, hasExternalLed: true }, {
    livePollMs: 0, receiptPollMs: 2, receiptTimeoutMs: 20,
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/command')) {
        number += 1;
        if (postMode === 'network') throw new Error('network unavailable');
        return Response.json({ ok: postMode !== 'denied', deviceOnline: postMode !== 'offline',
          ...(postMode !== 'missing' && { command: { commandId: `cmd_${number}` } }),
          error: postMode === 'denied' ? 'Forbidden' : '' }, { status: postMode === 'denied' ? 403 : 202 });
      }
      if (url.includes('/commands/')) {
        if (lookupMode === 'denied') return Response.json({ error: 'Forbidden' }, { status: 403 });
        if (lookupMode === 'network') throw new Error('receipt network failure');
        if (lookupMode === 'hung') return new Promise(() => {});
        const action = number === 2 ? 'drive' : 'set_led';
        return Response.json({ deviceId: 'car', status: 'completed', ...receipt,
          result: { commandId: `cmd_${number}`, action, ok: true, data: { pwm: 170 }, ...receipt.result } });
      }
      assert.equal(init.method || 'GET', 'GET');
      return Response.json({ devices: [] });
    },
  });
  const nodes = () => card.querySelectorAll('*');
  const button = key => card.querySelectorAll('button').find(b => b.dataset.roverAction === key);
  const led = value => card.querySelectorAll('button').find(b => b.dataset.roverLed === String(value));
  const status = () => nodes().find(n => n.dataset.roverStatus === '1');
  const tick = () => advance(20, 2);
  try {
    receipt = { result: { commandId: 'cmd_other' } };
    led(170).click();
    await tick();
    assert.match(status().textContent, /不匹配/);
    assert.equal(led(0).classList.contains('rover-ws-chip-active'), true, 'unverified PWM must stay unchanged');
    receipt = { result: { data: { left: -0.35, right: 0.35, durationMs: 500 } } };
    button('left').click();
    await tick();
    assert.match(status().textContent, /L=-0\.35 R=0\.35（500ms）/);
    receipt = { result: { data: { pwm: 170, io4: 170, io5: 170 } } };
    led(170).click();
    await tick();
    assert.match(status().textContent, /IO4=170 IO5=170.*12V/);
    assert.equal(led(170).classList.contains('rover-ws-chip-active'), true);
    for (const response of [
      { result: { ok: false, errorCode: 'ROVER_LOW_BATTERY', error: '电量过低' } },
      { deviceId: 'other' }, { result: { action: 'drive' } }, { result: { ok: undefined } },
      { status: 'expired' }, { status: 'pending' },
    ]) {
      receipt = response;
      led(0).click();
      await tick();
      assert.equal(status().classList.contains('is-error'), true, JSON.stringify(response));
      assert.equal(led(170).classList.contains('rover-ws-chip-active'), true);
      assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false);
    }
    for (const mode of ['offline', 'denied', 'network', 'missing']) {
      postMode = mode;
      led(0).click();
      await tick();
      assert.equal(status().classList.contains('is-error'), true, mode);
      assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false);
    }
    postMode = 'ok';
    for (const mode of ['denied', 'network', 'hung']) {
      lookupMode = mode;
      led(0).click();
      await tick();
      assert.equal(status().classList.contains('is-error'), true, mode);
      assert.equal(win.RoverWorkspaceUi.isInteractiveBusy(), false, mode);
      assert.equal(led(170).classList.contains('rover-ws-chip-active'), true);
    }
    const traces = nodes().filter(n => n.classList.contains('rover-ws-trace'));
    assert.equal(traces.length, 5);
    assert.match(traces[0].textContent, /超时/);
  } finally { win.RoverWorkspaceUi.stopAll(); }
});

test('reopening and in-place telemetry retain the last confirmed PWM, not a pending off request', () => {
  const win = {}, doc = createMiniDom();
  vm.runInNewContext(readRoverSource(), {
    window: win, document: doc, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
  });
  const device = { deviceId: 'car', kind: 'mobile_robot', online: true, hasExternalLed: true, commandTraces: [
    { commandId: 'cmd_1', deviceId: 'car', action: 'set_led', status: 'completed', ok: true, data: { pwm: 170 }, createdAt: new Date(1).toISOString() },
    { commandId: 'cmd_2', deviceId: 'car', action: 'set_led', status: 'pending', ok: null, payloadSummary: { brightness: 0 }, createdAt: new Date(2).toISOString() },
  ] };
  try {
    const card = win.RoverWorkspaceUi.renderRoverCard(device, { livePollMs: 0 });
    const trace = card.querySelectorAll('*').find(n => n.classList.contains('rover-ws-trace'));
    const led = value => card.querySelectorAll('button').find(b => b.dataset.roverLed === String(value));
    assert.equal(led(170).classList.contains('rover-ws-chip-active'), true);
    assert.match(trace.textContent, /cmd_2/);
    win.RoverWorkspaceUi.updateDevice({ ...device, commandTraces: [
      { ...device.commandTraces[1], status: 'completed', ok: true, data: { pwm: 0 } }, device.commandTraces[0],
    ] });
    assert.equal(led(0).classList.contains('rover-ws-chip-active'), true);
    assert.equal(card.querySelectorAll('*').find(n => n.classList.contains('rover-ws-trace')), trace);
  } finally { win.RoverWorkspaceUi.stopAll(); }
});
