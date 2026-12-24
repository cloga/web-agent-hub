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
