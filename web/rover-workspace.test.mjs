import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function createMiniDom() {
  class MiniElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.type = '';
      this.disabled = false;
      this.dataset = {};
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
    appendChild(child) { this.children.push(child); return child; }
    addEventListener(ev, fn) { this.listeners.set(ev, fn); }
    click() { if (!this.disabled) return this.listeners.get('click')?.(); }
    replaceChildren(...children) { this.children = children; }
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
  return { createElement: (tag) => new MiniElement(tag) };
}

test('web/rover-workspace.js has zero HTML sinks and renders safe bounded drive/stop/led controls (#1579)', () => {
  const src = fs.readFileSync(new URL('./rover-workspace.js', import.meta.url), 'utf8');
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|style=/.test(src), false, 'strict CSP: zero HTML sinks or inline styles');

  // Verify every CSS var(--token) referenced in web/rover-workspace.css is defined in web/styles.css :root
  const roverCss = fs.readFileSync(new URL('./rover-workspace.css', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const usedTokens = new Set([...roverCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((m) => m[1]));
  assert.ok(usedTokens.size > 0);
  for (const token of usedTokens) {
    assert.ok(stylesCss.includes(`${token}:`), `CSS token ${token} must be defined in web/styles.css`);
  }

  const win = {};
  const doc = createMiniDom();
  vm.runInNewContext(src, { window: win, document: doc });

  const sent = [];
  const card = win.RoverWorkspaceUi.renderRoverCard({
    deviceId: 'rover-test',
    displayName: '微雪越野小车',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    connectedHardware: [{ id: 'chassis', mode: 'wifi-http' }],
    diagnostics: {
      hardwareHealth: {
        batteryLevel: 68,
        battery: { level: 68 },
        packVoltageV: 10.93,
        tempC: 20.2,
        imu: { roll: 0, pitch: 0, yaw: 12 },
        moving: false,
      },
    },
  }, {
    sendCommand: (_dev, action, payload) => sent.push({ action, payload }),
  });

  const renderedText = card.querySelectorAll('*').map((n) => n.textContent).join(' ');
  assert.match(renderedText, /68%.*10\.93V/);
  assert.match(renderedText, /20\.2°C/);
  assert.doesNotMatch(renderedText, /补光灯/);

  const buttons = card.querySelectorAll('button');
  const fwd = buttons.find((b) => b.dataset.roverAction === 'forward');
  const stop = buttons.find((b) => b.dataset.roverAction === 'stop');
  const led = buttons.find((b) => b.dataset.roverAction === 'toggle-led');
  assert.ok(fwd && stop && led);

  fwd.click();
  assert.equal(sent[0].action, 'drive');
  assert.equal(sent[0].payload.velocity, 0.25);
  assert.equal(sent[0].payload.watchdogTimeoutMs, 500);
  assert.equal(sent[0].payload.minBatteryPct, 15);

  stop.click();
  assert.equal(sent[1].action, 'stop');

  led.click();
  assert.equal(sent[2].action, 'set_led');
  assert.deepEqual({ ...sent[2].payload }, { brightness: 255 });
  assert.equal(led.textContent, '打开车灯');
});

test('rover requires matching receipts, keeps the lamp unchanged on failure and renders five actual traces', async () => {
  const win = {}, delays = [], sent = [], responses = [];
  const src = fs.readFileSync(new URL('./rover-workspace.js', import.meta.url), 'utf8');
  const device = { deviceId: 'car', online: true };
  let now = 0, firstPoll;
  vm.runInNewContext(src, {
    window: win, document: createMiniDom(), AbortSignal, Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) {
      delays.push(delay);
      now += delay;
      if (delays.length === 1) firstPoll = fn;
      else fn();
    },
    fetch: async url => {
      assert.equal(url, `/api/devices/car/commands/cmd_${sent.length}`);
      return Response.json(responses.shift() || { status: 'in_progress' });
    },
  });
  let online = true, httpOk = true;
  const ctx = { sendCommand: async (_device, action, payload) => {
    sent.push(payload);
    return { ok: httpOk, status: httpOk ? 202 : 403, error: httpOk ? '' : 'Forbidden', deviceOnline: online, commandId: `cmd_${sent.length}` };
  } };
  const render = () => win.RoverWorkspaceUi.renderRoverCard(device, ctx);
  let card = render();
  const button = name => card.querySelectorAll('button').find(b => b.dataset.roverAction === name);
  const status = () => card.querySelectorAll('*').find(n => n.classList.contains('rover-ws-status'));
  const done = result => responses.push({ status: 'completed', result: { commandId: `cmd_${sent.length + 1}`, ...result } });
  responses.push({ status: 'pending' });
  done({ action: 'set_led', ok: true, data: { io4: 255, io5: 255 } });
  const pending = button('toggle-led').click();
  await new Promise(setImmediate);
  assert.match(status().textContent, /排队执行中.*cmd_1/);
  assert.equal(button('toggle-led').textContent, '打开车灯');
  card = render();
  firstPoll();
  await pending;
  assert.equal(delays[0], 150);
  assert.ok(delays[1] > 150);
  assert.equal(button('toggle-led').textContent, '关闭车灯');
  assert.match(status().textContent, /IO4=255 IO5=255.*12V/);
  done({ action: 'set_led', ok: false, errorCode: 'ROVER_HTTP_ERROR', error: '底盘请求失败' });
  await button('toggle-led').click();
  assert.equal(sent.at(-1).brightness, 0);
  assert.equal(button('toggle-led').textContent, '关闭车灯');
  assert.match(status().textContent, /ROVER_HTTP_ERROR/);
  done({ action: 'drive', ok: true, data: { left: -0.35, right: 0.35, durationMs: 500 } });
  await button('left').click();
  assert.match(status().textContent, /左转 L=-0.35 R=0.35（500ms）/);
  done({ action: 'drive', ok: false, errorCode: 'ROVER_LOW_BATTERY', error: '电量过低' });
  await button('right').click();
  assert.match(status().textContent, /\[ROVER_LOW_BATTERY\] 电量过低/);
  done({ action: 'set_led', commandId: 'cmd_other', ok: true });
  await button('toggle-led').click();
  assert.equal(button('toggle-led').textContent, '关闭车灯');
  const start = now;
  await button('stop').click();
  assert.match(status().textContent, /超时/);
  assert.ok(now - start >= 9800 && now - start <= 10100);
  const history = card.querySelectorAll('*').filter(n => n.classList.contains('rover-ws-trace'));
  assert.equal(history.length, 5);
  assert.match(history[0].textContent, /cmd_6/);
  online = false;
  await button('toggle-led').click();
  assert.match(status().textContent, /离线/);
  httpOk = false;
  await button('left').click();
  assert.match(status().textContent, /Forbidden/);
  assert.ok(status().classList.contains('rover-ws-error'));
});

test('reopening the rover uses the last confirmed PWM, not a newer pending off request', () => {
  const win = {};
  vm.runInNewContext(fs.readFileSync(new URL('./rover-workspace.js', import.meta.url), 'utf8'), { window: win, document: createMiniDom() });
  const card = win.RoverWorkspaceUi.renderRoverCard({ deviceId: 'car', online: true, commandTraces: [
    { commandId: 'cmd_1', action: 'set_led', status: 'completed', ok: true, data: { pwm: 255 }, createdAt: new Date(1).toISOString() },
    { commandId: 'cmd_2', action: 'set_led', status: 'pending', ok: null, payloadSummary: { brightness: 0 }, createdAt: new Date(2).toISOString() },
  ] });
  assert.equal(card.querySelectorAll('button').find(b => b.dataset.roverAction === 'toggle-led').textContent, '关闭车灯');
  assert.match(card.querySelectorAll('*').find(n => n.classList.contains('rover-ws-trace')).textContent, /cmd_2/);
});
