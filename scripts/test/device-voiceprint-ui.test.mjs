import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI_SRC = fs.readFileSync(path.join(ROOT, 'web', 'device-voiceprint-ui.js'), 'utf8');
const HISTORY_SRC = fs.readFileSync(path.join(ROOT, 'web', 'device-voiceprint-history.js'), 'utf8');
const OWNER_SRC = fs.readFileSync(path.join(ROOT, 'web', 'device-voiceprint-owner-ui.js'), 'utf8');

function makeElement(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  let classNameStr = '';
  const el = {
    tagName: String(tag).toUpperCase(),
    type: '',
    value: '',
    placeholder: '',
    maxLength: 0,
    disabled: false,
    hidden: false,
    title: '',
    dataset: {},
    children: [],
    _text: '',
    get className() { return classNameStr; },
    set className(v) {
      classNameStr = String(v ?? '');
      classes.clear();
      for (const token of classNameStr.split(/\s+/).filter(Boolean)) classes.add(token);
    },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v ?? ''); },
    classList: {
      add: (...names) => { names.forEach((n) => classes.add(n)); classNameStr = [...classes].join(' '); },
      remove: (...names) => { names.forEach((n) => classes.delete(n)); classNameStr = [...classes].join(' '); },
      contains: (name) => classes.has(name),
    },
    setAttribute(k, v) { attrs.set(String(k), String(v)); },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    appendChild(child) { this.children.push(child); return child; },
    append(...nodes) { for (const n of nodes) this.appendChild(n); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, evt = {}) {
      for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {}, ...evt });
    },
    focus() {},
    find(predicate) {
      if (predicate(this)) return this;
      for (const c of this.children) {
        const hit = c.find(predicate);
        if (hit) return hit;
      }
      return null;
    },
    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const c of this.children) c.findAll(predicate, out);
      return out;
    },
  };
  return el;
}

function loadVoiceprintUi() {
  const windowObj = {};
  const documentObj = {
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
  };
  vm.runInNewContext(`${HISTORY_SRC}\n${OWNER_SRC}\n${UI_SRC}`, { window: windowObj, document: documentObj });
  return windowObj.DeviceVoiceprintUi;
}

test('device-voiceprint-ui obeys strict CSP (no innerHTML or inline style attributes)', () => {
  for (const src of [HISTORY_SRC, OWNER_SRC, UI_SRC]) {
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false);
    assert.equal(/\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i.test(src), false);
  }
});

test('voiceprint pill and recent records show bounded confidence details, not a dominant speaker', () => {
  const ui = loadVoiceprintUi();
  const multi = {
    at: '2026-12-29T08:05:00Z', multiSpeaker: true, matched: true, name: 'Incorrect dominant name',
    minScore: 0.48, effectiveMinScore: 0.44, reason: 'multi_speaker',
    speakers: [{ name: '<img src=x>', score: 0.64 }, { name: 'Kid', score: 0.59 }],
    segments: [
      { startMs: 0, endMs: 1500, matched: true, speakerName: '<img src=x>', score: 0.64 },
      { startMs: 1800, endMs: 2300, matched: false, score: 0.33 },
      { startMs: 2400, endMs: 3900, matched: true, speakerName: 'Kid', score: 0.59 },
    ],
  };
  const pill = ui.renderSpeakerPill(multi);
  assert.match(pill.textContent, /多人声纹.*<img src=x>.*0\.64.*Kid.*0\.59/);
  assert.match(pill.title, /2\.4s.*3\.9s.*Kid.*0\.59/);
  assert.match(pill.title, /0\.44/);
  assert.doesNotMatch(pill.textContent, /dominant name/);
  const mixed = { ...multi, multiSpeaker: false, reason: 'ambiguous_speaker' };
  assert.match(ui.renderSpeakerPill(mixed).textContent, /低置信/);
  assert.doesNotMatch(ui.renderSpeakerPill(mixed).textContent, /dominant name|<img/);
  const section = ui.renderVoiceprintSection({
    diagnostics: { lastDiagnostics: { recentSpeakers: [multi, ...Array(9).fill(mixed)] } },
  });
  assert.ok(section.find((n) => n.textContent === '最近声纹识别记录'));
  assert.equal(section.findAll((n) => n.dataset.vpRecentSpeaker === '1').length, 8);
  assert.ok(section.find((n) => /未识别.*0\.33/.test(n.textContent)));
  assert.equal(section.findAll((n) => n.tagName === 'IMG').length, 0);
});

test('device telemetry renders generation and playback separately, with no diagnosis invented for old records', () => {
  const windowObj = {};
  const index = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  const scripts = [...index.matchAll(/<script src="\/(device-(?:playback-)?telemetry\.js)" defer><\/script>/g)].map((match) => match[1]);
  for (const script of scripts) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'web', script), 'utf8'), {
      window: windowObj, document: { createElement: makeElement },
    });
  }
  const lastTurn = {
    ok: true, totalMs: 2450, pauseDiagnosis: 'gen_wait_tool', preTtsWaitMs: 870, ttsSentenceFirstMaxMs: 200,
    reasoningEffort: 'low', speedPreset: 'fast',
    ttsMaxInterSentenceGapMs: 12, ttsUnderruns: 0, ttsPrefetchCount: 2, ttsPrefetchHits: 1, streamSuppressedByTool: true,
    streamToolSuppressCount: 3,
  };
  const root = windowObj.DeviceTelemetryUi.buildTelemetrySection({
    deviceId: 'stackchan-test', telemetry: { lastTurn },
    diagnostics: { e2eTelemetry: {
      total: 3, ok: 3, series: { preTtsWaitMs: { count: 2, p50: 450, p90: 870 } },
      pauseBreakdown: { gen_wait_tool: 1, playback_underrun: 1 }, streamSuppressedByToolCount: 1, playbackStallCount: 1,
      streamToolSuppressCount: 3, ttsUnderrunsTotal: 2,
      recent: [lastTurn, { ...lastTurn, pauseDiagnosis: 'playback_underrun', ttsUnderruns: 2 }, { ok: true, totalMs: 800 }],
    } },
  });
  for (const text of ['等生成（工具抑制流式）', '播放中卡顿（音频欠载）', '每句首包最大等待', '450ms / 870ms', '50%（1/2）', '1 轮 / 3 次', '音频欠载 2 次']) {
    assert.ok(root.find((node) => node.textContent.includes(text)), text);
  }
  const rows = root.findAll((node) => node.className === 'dt-row-metrics');
  assert.ok(root.find((node) => /预设 快速.*思考 low/.test(node.textContent)));
  assert.match(rows[0].textContent, /思考 low/);
  assert.match(rows[1].textContent, /播放中卡顿.*播前 870ms.*句间静音 12ms.*欠载 2 次/);
  assert.doesNotMatch(rows[2].textContent, /播前|欠载|播报流畅/);
});

test('DeviceWorkspaceUi.buildDiagnosticsBanner differentiates muted playback from current mute', () => {
  const windowObj = {};
  const workspaceSrc = fs.readFileSync(path.join(ROOT, 'web', 'device-workspace.js'), 'utf8');
  vm.runInNewContext(workspaceSrc, { window: windowObj, document: { createElement: makeElement } });
  const mutedPlaybackBanner = windowObj.DeviceWorkspaceUi.buildDiagnosticsBanner({
    volume: 0,
    diagnostics: { lastDiagnostics: { lastTtsMuted: true } },
  });
  assert.ok(mutedPlaybackBanner.find((node) => /最近一次播报的音量为 0%.*无声/.test(node.textContent)));
  const currentMuteBanner = windowObj.DeviceWorkspaceUi.buildDiagnosticsBanner({
    volume: 0,
    diagnostics: { lastDiagnostics: {} },
  });
  assert.ok(currentMuteBanner.find((node) => /当前音量为 0%.*不会出声/.test(node.textContent)));
});

test('device-voiceprint-ui supports merging duplicate profiles, renaming, rename-conflict auto-merge, and preserves delete', async () => {
  const ui = loadVoiceprintUi();
  const commands = [];
  let refreshCount = 0;

  const section = ui.renderVoiceprintSection({
    diagnostics: {
      voiceprints: {
        backend: 'onnx-3d-speaker',
        gatePolicy: 'enrolled_only',
        minScore: 0.75,
        profiles: [
          { id: 'vp_main', name: '转咪的爸爸', sampleCount: 3 },
          { id: 'vp_dup', name: '转迷的爸爸', sampleCount: 1 },
        ],
      },
    },
    onCommand: async (action, payload, msg) => {
      commands.push({ action, payload, msg });
      return true;
    },
    onRefresh: () => { refreshCount += 1; },
  });

  // 1. Explicit merge flow: click 合并 on duplicate -> confirm -> dispatches merge command
  const mergeBtn = section.find((n) => n.dataset.vpMergeBtn === '转迷的爸爸');
  const mergeForm = section.find((n) => n.dataset.vpMergeForm === '转迷的爸爸');
  const mergeSelect = section.find((n) => n.dataset.vpMergeTarget === '转迷的爸爸');
  const mergeHint = section.find((n) => n.dataset.vpMergeHint === '转迷的爸爸');
  const mergeConfirm = section.find((n) => n.dataset.vpMergeConfirm === '转迷的爸爸');
  assert.ok(mergeBtn && mergeForm && mergeSelect && mergeHint && mergeConfirm);
  assert.equal(mergeForm.hidden, true);

  mergeBtn.dispatch('click');
  assert.equal(mergeForm.hidden, false);
  assert.equal(mergeSelect.value, 'vp_main');
  assert.match(mergeHint.textContent, /共 4 条样本/);

  mergeConfirm.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(mergeForm.hidden, true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].action, 'manage_voiceprints');
  assert.deepEqual({ ...commands[0].payload }, { action: 'merge', source: 'vp_dup', target: 'vp_main' });
  assert.equal(refreshCount, 1);

  // 2. Rename flow: unique new name -> dispatches rename; invalid names blocked with inline error
  const renameBtn = section.find((n) => n.dataset.vpRenameBtn === '转迷的爸爸');
  const renameForm = section.find((n) => n.dataset.vpRenameForm === '转迷的爸爸');
  const renameInput = section.find((n) => n.dataset.vpRenameInput === '转迷的爸爸');
  const renameHint = section.find((n) => n.dataset.vpRenameHint === '转迷的爸爸');
  const renameConfirm = section.find((n) => n.dataset.vpRenameConfirm === '转迷的爸爸');
  assert.ok(renameBtn && renameForm && renameInput && renameHint && renameConfirm);

  renameBtn.dispatch('click');
  assert.equal(renameForm.hidden, false);

  for (const bad of ['   ', 'a'.repeat(33), 'Bad\nName', '转迷的爸爸']) {
    renameInput.value = bad;
    renameConfirm.dispatch('click');
    assert.equal(renameHint.hidden, false);
    assert.equal(renameHint.classList.contains('is-error'), true);
  }
  assert.equal(commands.length, 1);

  // Rename conflict with existing profile switches confirm button to 合并 and dispatches merge
  renameInput.value = '转咪的爸爸';
  renameInput.dispatch('input');
  assert.equal(renameConfirm.textContent, '合并');
  assert.equal(renameHint.hidden, false);
  assert.equal(renameHint.classList.contains('is-error'), false);
  assert.match(renameHint.textContent, /共 4 条/);
  renameConfirm.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(commands.length, 2);
  assert.deepEqual({ ...commands[1].payload }, { action: 'merge', source: 'vp_dup', target: 'vp_main' });

  // Unique new name dispatches rename
  renameBtn.dispatch('click');
  renameInput.value = '老爸';
  renameInput.dispatch('input');
  assert.equal(renameConfirm.textContent, '保存');
  renameConfirm.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(commands.length, 3);
  assert.deepEqual({ ...commands[2].payload }, { action: 'rename', id: 'vp_dup', name: '转迷的爸爸', newName: '老爸' });

  // 3. Existing delete button behavior preserved
  const delBtn = section.find((n) => n.dataset.vpDeleteName === '转迷的爸爸');
  assert.ok(delBtn);
  delBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(commands.length, 4);
  assert.deepEqual({ ...commands[3].payload }, { action: 'delete', name: '转迷的爸爸' });
});

test('device-voiceprint-ui hides merge action when only one profile exists', () => {
  const ui = loadVoiceprintUi();
  const section = ui.renderVoiceprintSection({
    diagnostics: {
      voiceprints: {
        backend: 'spectral',
        gatePolicy: 'tag',
        minScore: 0.78,
        profiles: [{ id: 'vp_only', name: '爸爸', sampleCount: 2 }],
      },
    },
  });
  assert.ok(section.find((n) => n.dataset.vpRenameBtn === '爸爸'));
  assert.equal(section.find((n) => n.dataset.vpMergeBtn === '爸爸'), null);
  assert.ok(section.find((n) => n.dataset.vpDeleteName === '爸爸'));
});

test('device-voiceprint-ui renders hardwareHealth section distinguishing brownout vs weak Wi-Fi with zero innerHTML', () => {
  const ui = loadVoiceprintUi();
  assert.equal(typeof ui.renderHardwareHealthSection, 'function');

  const brownoutEl = ui.renderHardwareHealthSection({
    wifiRssi: -54,
    wifiChannel: 6,
    batteryLevel: 14,
    batteryCharging: false,
    batteryDischarging: true,
    resetReason: 'brownout',
    resetReasonCode: 9,
    uptimeS: 95,
    lanPingRttMs: 9,
    lanPingLossPct: 0,
    counts24h: { otaChecks: 4, pingTimeouts: 0, abnormalDisconnects: 1 },
    diagnosis: { status: 'critical', code: 'power_brownout', label: '欠压重启', summary: 'ESP32 报告 brownout 欠压重启' },
  });
  assert.ok(brownoutEl);
  const allTexts = brownoutEl.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(allTexts, /欠压重启/);
  assert.match(allTexts, /-54 dBm/);
  assert.match(allTexts, /14%/);
  assert.match(allTexts, /brownout/);

  const wifiEl = ui.renderHardwareHealthSection({
    wifiRssi: -83,
    wifiChannel: 11,
    batteryLevel: 90,
    batteryCharging: true,
    resetReason: 'poweron',
    uptimeS: 3660,
    lanPingRttMs: 48,
    lanPingLossPct: 30,
    counts24h: { otaChecks: 2, pingTimeouts: 3, abnormalDisconnects: 4 },
    diagnosis: { status: 'warn', code: 'wifi_weak', label: 'Wi-Fi 弱信号', summary: 'Wi-Fi 信号偏弱 (-83 dBm) 且半开超时 3 次' },
  });
  const wifiTexts = wifiEl.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(wifiTexts, /Wi-Fi 弱信号/);
  assert.match(wifiTexts, /-83 dBm/);
  assert.match(wifiTexts, /丢包 30%/);
  assert.match(wifiTexts, /半开超时 3/);
});

test('device-voiceprint-ui renders 24h availability section distinguishing relay network_or_sleep vs program_crash and robot reachability (#1254)', () => {
  const ui = loadVoiceprintUi();
  assert.equal(typeof ui.renderAvailabilitySection, 'function');

  const netEl = ui.renderAvailabilitySection({
    relay: {
      onlinePct24h: 98.5,
      observedWindowMs: 12 * 3600_000,
      offlineCount24h: 1,
      offlineMs24h: 10 * 60_000,
      counts24h: { networkOrSleep: 1, programCrash: 0, hotUpdate: 2, processRestarted: 0 },
      lastRecovery: {
        recoveredAt: '2026-12-30T01:15:00.000Z',
        offlineDurationMs: 10 * 60_000,
        processRestarted: false,
        reason: 'network_or_sleep',
        category: 'network',
      },
    },
    robot: {
      connectedPct24h: 41.2,
      reachablePct24h: 82.4,
      observedWindowMs: 11 * 3600_000,
      offlineCount24h: 3,
      offlineMs24h: 2 * 3600_000,
      currentState: 'standby_reachable',
    },
    primaryAttribution: {
      category: 'network',
      code: 'wifi_weak',
      label: '网络问题',
      summary: '中继进程 0 崩溃，断线集中在 Wi-Fi/网络波动',
    },
  });
  assert.ok(netEl);
  const netText = netEl.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(netText, /98\.5%/);
  assert.match(netText, /82\.4%/);
  assert.match(netText, /网络问题/);
  assert.match(netText, /网络\/休眠/);
  assert.match(netText, /进程未崩溃/);

  const crashEl = ui.renderAvailabilitySection({
    relay: {
      onlinePct24h: 94.0,
      observedWindowMs: 24 * 3600_000,
      offlineCount24h: 2,
      offlineMs24h: 90_000,
      counts24h: { networkOrSleep: 0, programCrash: 2, hotUpdate: 0, processRestarted: 0 },
      lastRecovery: {
        recoveredAt: '2026-12-30T01:20:00.000Z',
        offlineDurationMs: 45_000,
        processRestarted: true,
        reason: 'program_crash',
        category: 'program',
      },
    },
    robot: { connectedPct24h: 90, reachablePct24h: 99, observedWindowMs: 23 * 3600_000, offlineCount24h: 0, currentState: 'connected' },
    primaryAttribution: { category: 'program', code: 'relay_crash', label: '程序问题', summary: '24h 中继发生 2 次异常崩溃重启' },
  });
  const crashText = crashEl.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(crashText, /程序问题/);
  assert.match(crashText, /崩溃 2/);
});

test('device-voiceprint-ui uses calibrated ONNX thresholds (0.40/0.48/0.56/0.65), warns on high ONNX minScore, and shows prototype/autoSamples metadata', () => {
  const ui = loadVoiceprintUi();
  const onnxEl = ui.renderVoiceprintSection({
    diagnostics: {
      voiceprints: {
        backend: 'sherpa-onnx',
        gatePolicy: 'enrolled_only',
        minScore: 0.68,
        profiles: [
          { id: 'vp_1', name: '转咪的爸爸', sampleCount: 3, prototypeCount: 2, autoSamples: 4 },
        ],
      },
    },
  });
  const threshBtns = onnxEl.findAll((n) => Boolean(n.dataset.vpThresholdBtn)).map((n) => n.dataset.vpThresholdBtn);
  assert.deepEqual(threshBtns, ['0.4', '0.48', '0.56', '0.65']);
  const allText = onnxEl.findAll(() => true).map((n) => n.textContent).join(' ');
  assert.match(allText, /当前 ONNX 阈值 0\.68 偏高/);
  assert.match(allText, /3 条样本 · 2 簇 · 自学习 \+4/);

  const spectralEl = ui.renderVoiceprintSection({
    diagnostics: {
      voiceprints: { backend: 'spectral', gatePolicy: 'tag', minScore: 0.75, profiles: [] },
    },
  });
  const specBtns = spectralEl.findAll((n) => Boolean(n.dataset.vpThresholdBtn)).map((n) => n.dataset.vpThresholdBtn);
  assert.deepEqual(specBtns, ['0.68', '0.75', '0.82', '0.88']);
});
