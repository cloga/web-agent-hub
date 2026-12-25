import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HostLoadUi = require('./host-load-ui.js');

function makeElement(tag = 'div') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    dataset: {},
    children: [],
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => {
      attrs.delete(k);
      if (k === 'data-level') delete el.dataset.level;
      if (k === 'title') el.title = '';
    },
    appendChild: (child) => { el.children.push(child); return child; },
    replaceChildren: (...items) => { el.children = [...items]; },
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    click: () => listeners.get('click')?.(),
  };
  return el;
}

test('classifyHostLoad distinguishes normal, elevated, critical, unknown, and offline snapshots', () => {
  assert.equal(HostLoadUi.classifyHostLoad({
    online: true,
    loadSummary: { cpuPct: 30, memoryPct: 50, freshness: 'fresh' },
  }).level, 'normal');

  assert.equal(HostLoadUi.classifyHostLoad({
    online: true,
    loadSummary: { cpuPct: 80, memoryPct: 60, freshness: 'fresh' },
  }).level, 'elevated');

  assert.equal(HostLoadUi.classifyHostLoad({
    online: true,
    loadSummary: { cpuPct: 40, memoryPct: 50, eventLoopLagMs: 1200, freshness: 'fresh' },
  }).level, 'critical');

  assert.equal(HostLoadUi.classifyHostLoad({
    online: true,
    resourcePressure: 'memory_high',
    loadSummary: { cpuPct: 20, memoryPct: 90, freshness: 'fresh' },
  }).level, 'critical');

  assert.equal(HostLoadUi.classifyHostLoad({
    online: true,
    loadSummary: { cpuPct: 'unknown', memoryPct: 'unknown', freshness: 'unknown' },
  }).level, 'unknown');

  const offline = HostLoadUi.classifyHostLoad({
    online: false,
    lastKnownLoad: { cpuPct: 100, memoryPct: 90, eventLoopLagMs: 800, ageMs: 120_000 },
  });
  assert.equal(offline.level, 'offline');
  assert.equal(offline.lastKnownLevel, 'critical');
});

test('pickAlternativeOnlineHost chooses the healthiest idle online host and skips saturated hosts', () => {
  const busyHome = {
    hostId: 'home', displayName: 'Home', online: true, activeTurnsCount: 2,
    loadSummary: { cpuPct: 90, memoryPct: 90, freshness: 'fresh' },
  };
  const saturatedPeer = {
    hostId: 'sat', displayName: 'Sat', online: true, activeTurnsCount: 0,
    loadSummary: { cpuPct: 100, memoryPct: 90, freshness: 'fresh' },
  };
  const idleCloud = {
    hostId: 'cloud', displayName: 'Cloud', online: true, activeTurnsCount: 0,
    loadSummary: { cpuPct: 20, memoryPct: 30, freshness: 'fresh' },
  };
  const offlinePeer = {
    hostId: 'off', displayName: 'Off', online: false,
  };
  const alt = HostLoadUi.pickAlternativeOnlineHost(busyHome, [busyHome, saturatedPeer, idleCloud, offlinePeer]);
  assert.equal(alt?.hostId, 'cloud');
  assert.equal(HostLoadUi.pickAlternativeOnlineHost(idleCloud, [idleCloud, saturatedPeer]), null);
});

test('renderComposerLoadNotice renders soft warning with one-click switch and hides on normal load or room', async () => {
  globalThis.document = { createElement: (tag) => makeElement(tag) };
  try {
    const notice = makeElement('div');
    const busyHost = {
      hostId: 'home', displayName: 'home-copilot', online: true,
      loadSummary: { cpuPct: 90, memoryPct: 90, eventLoopLagMs: 450, freshness: 'fresh' },
    };
    const idleHost = {
      hostId: 'work', displayName: 'work-vm', online: true,
      loadSummary: { cpuPct: 20, memoryPct: 40, freshness: 'fresh' },
    };

    let switchedTo = null;
    HostLoadUi.renderComposerLoadNotice(notice, {
      host: busyHost,
      hosts: [busyHost, idleHost],
      isRoom: false,
      language: 'zh-CN',
      onSwitchHost: (h) => { switchedTo = h.hostId; },
    });
    assert.equal(notice.classList.contains('hidden'), false);
    assert.equal(notice.dataset.level, 'critical');
    assert.match(notice.children[0].textContent, /home-copilot/);
    assert.match(notice.children[0].textContent, /CPU 90%/);
    assert.equal(notice.children.length, 2);
    notice.children[1].click();
    assert.equal(switchedTo, 'work');

    // Room sessions stay clean.
    HostLoadUi.renderComposerLoadNotice(notice, { host: busyHost, hosts: [busyHost, idleHost], isRoom: true });
    assert.equal(notice.classList.contains('hidden'), true);

    // Offline host with lastKnownLoad surfaces pre-disconnect snapshot.
    const offlineHost = {
      hostId: 'home', displayName: 'home-copilot', online: false,
      lastKnownLoad: { cpuPct: 100, memoryPct: 90, eventLoopLagMs: 1100, ageMs: 180_000 },
    };
    HostLoadUi.renderComposerLoadNotice(notice, {
      host: offlineHost,
      hosts: [offlineHost, idleHost],
      isRoom: false,
      language: 'en',
      onSwitchHost: () => {},
    });
    assert.equal(notice.classList.contains('hidden'), false);
    assert.equal(notice.dataset.level, 'offline');
    assert.match(notice.children[0].textContent, /offline/i);
    assert.match(notice.children[0].textContent, /Lag 1100ms/);

    // Recovery summary formats suspected_overload_crash clearly.
    const recText = HostLoadUi.formatRecoverySummary({
      reason: 'suspected_overload_crash',
      offlineDurationMs: 240_000,
      lastLoadBeforeOffline: { cpuPct: 100, memoryPct: 90 },
    }, { language: 'zh-CN' });
    assert.match(recText, /疑似过载崩溃/);
    assert.match(recText, /4分钟/);
  } finally {
    delete globalThis.document;
  }
});

test('resolveMachineOsKind and createMachineOsIconSvg distinguish Windows, Ubuntu, Linux, macOS, and fallback', () => {
  assert.equal(HostLoadUi.resolveMachineOsKind([{ osPlatform: 'win32' }]), 'windows');
  assert.equal(HostLoadUi.resolveMachineOsKind([{ osPlatform: 'linux', osDistro: 'ubuntu' }]), 'ubuntu');
  assert.equal(HostLoadUi.resolveMachineOsKind([{ osPlatform: 'linux', osDistro: 'debian' }]), 'linux');
  assert.equal(HostLoadUi.resolveMachineOsKind([{ osPlatform: 'darwin' }]), 'macos');
  // Legacy / offline fallback from synced workspace paths.
  assert.equal(HostLoadUi.resolveMachineOsKind([{ workspaceTree: [{ path: ['D:', 'work', 'repo'].join('\\') }] }]), 'windows');
  assert.equal(HostLoadUi.resolveMachineOsKind([{ workspaceTree: [{ path: '/srv/work/repo' }] }]), 'linux');
  assert.equal(HostLoadUi.resolveMachineOsKind([{ workspaceTree: [{ path: '/Users/example/repo' }] }]), 'macos');
  assert.equal(HostLoadUi.resolveMachineOsKind([{}]), 'generic');

  assert.equal(HostLoadUi.formatMachineOsLabel([{ osPlatform: 'linux', osDistro: 'ubuntu' }]), 'Ubuntu');
  assert.equal(HostLoadUi.formatMachineOsLabel([{ osPlatform: 'win32' }]), 'Windows');
  assert.equal(HostLoadUi.formatMachineOsLabel([{}]), '');

  const makeSvgDoc = () => ({
    createElementNS(_ns, tag) {
      const attrs = {};
      const classes = new Set();
      return {
        tagName: tag,
        attrs,
        dataset: {},
        children: [],
        classList: { add(c) { classes.add(c); }, contains(c) { return classes.has(c); } },
        setAttribute(k, v) { attrs[k] = String(v); },
        appendChild(child) { this.children.push(child); return child; },
      };
    },
  });

  const winSvg = HostLoadUi.createMachineOsIconSvg([{ osPlatform: 'win32' }], makeSvgDoc());
  assert.equal(winSvg.dataset.osKind, 'windows');
  assert.equal(winSvg.children.length, 4);
  assert.ok(winSvg.classList.contains('machine-icon-svg'));

  const ubuntuSvg = HostLoadUi.createMachineOsIconSvg([{ osPlatform: 'linux', osDistro: 'ubuntu' }], makeSvgDoc());
  assert.equal(ubuntuSvg.dataset.osKind, 'ubuntu');
  assert.equal(ubuntuSvg.children.length, 4);

  const linuxSvg = HostLoadUi.createMachineOsIconSvg([{ osPlatform: 'linux' }], makeSvgDoc());
  assert.equal(linuxSvg.dataset.osKind, 'linux');
  assert.equal(linuxSvg.children.length, 2);

  const macSvg = HostLoadUi.createMachineOsIconSvg([{ osPlatform: 'darwin' }], makeSvgDoc());
  assert.equal(macSvg.dataset.osKind, 'macos');
  assert.equal(macSvg.children.length, 1);

  const genericSvg = HostLoadUi.createMachineOsIconSvg([{}], makeSvgDoc());
  assert.equal(genericSvg.dataset.osKind, 'generic');
  assert.equal(genericSvg.children.length, 1);
});
