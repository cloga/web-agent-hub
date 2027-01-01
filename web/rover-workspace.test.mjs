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
    click() { this.listeners.get('click')?.(); }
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
    deviceId: 'rover-dell-7400',
    displayName: '微雪越野小车',
    kind: 'mobile_robot',
    online: true,
    hardwareReachable: true,
    connectedHardware: [{ id: '192.168.31.38', mode: 'wifi-http' }],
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
  assert.match(renderedText, /192\.168\.31\.38/);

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
  assert.deepEqual({ ...sent[2].payload }, { red: 168, green: 168, blue: 168 });
});
