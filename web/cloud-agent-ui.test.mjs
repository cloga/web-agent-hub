import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ui = require('./cloud-agent-ui.js');

function createMockDocument() {
  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._sync(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._sync(); }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); this._sync(); return false; }
        this._set.add(name); this._sync(); return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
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
      this.dataset = {};
      this.classList = new MockClassList(this);
      this._textContent = '';
      this._className = '';
      this.disabled = false;
      this.title = '';
      this.value = '';
      this.label = '';
      this.href = '';
      this.target = '';
      this.rel = '';
      this.type = '';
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
    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? '');
    }
    appendChild(child) {
      if (child) this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) if (n) this.children.push(n);
    }
    setAttribute(name, value) {
      if (name === 'style' || /^on/i.test(name)) {
        throw new Error(`CSP violation: forbidden attribute ${name}`);
      }
      if (name === 'class') {
        this.className = value;
      }
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
  }

  return {
    createElement(tag) { return new MockElement(tag); },
    createElementNS(ns, tag) { return new MockElement(tag, ns); },
  };
}

test('resolveHostCapabilities preserves backwards-compatible defaults for local DSH and Copilot hosts', () => {
  const dsh = ui.resolveHostCapabilities({ hostId: 'h1', adapterType: 'dsh' });
  assert.equal(dsh.workspaceMode, 'local');
  assert.equal(dsh.relayOnly, false);
  assert.equal(dsh.supportsFileFetch, true);
  assert.equal(dsh.supportsRepoInit, true);
  assert.equal(dsh.supportsMcp, true);
  assert.equal(dsh.supportsSteer, true);
  assert.equal(dsh.allowLocalFolderPicker, true);
  assert.equal(dsh.allowCloudUpload, true);
  assert.equal(dsh.allowQueue, true);
  assert.equal(dsh.allowShare, true);

  const copilot = ui.resolveHostCapabilities({ hostId: 'h2', adapterType: 'copilot-cli' });
  assert.equal(copilot.workspaceMode, 'local');
  assert.equal(copilot.allowCloudUpload, true);
  assert.equal(copilot.supportsFileFetch, true);
});

test('resolveHostCapabilities handles cloud/none workspaceMode and relayOnly on host or session', () => {
  const cloudHost = {
    hostId: 'cloud-1',
    adapterType: 'cloud-assistant',
    adapterLabel: 'Cloud Assistant',
    capabilities: {
      workspaceMode: 'cloud',
      relayOnly: true,
      supportsSteer: false,
      supportsCitations: true,
      supportsExternalArtifacts: true,
    },
  };
  const caps = ui.resolveHostCapabilities(cloudHost);
  assert.equal(caps.workspaceMode, 'cloud');
  assert.equal(caps.relayOnly, true);
  assert.equal(caps.supportsFileFetch, false);
  assert.equal(caps.supportsRepoInit, false);
  assert.equal(caps.supportsMcp, false);
  assert.equal(caps.supportsSteer, false);
  assert.equal(caps.allowLocalFolderPicker, false);
  assert.equal(caps.allowCloudUpload, false);
  assert.equal(caps.allowQueue, true);
  assert.equal(caps.allowShare, false);

  const statelessHost = {
    hostId: 'stateless-1',
    adapterType: 'qa-bot',
    capabilities: { workspaceMode: 'none', supportsMcp: true },
  };
  const statelessCaps = ui.resolveHostCapabilities(statelessHost, { sessionId: 's1', relayOnly: true });
  assert.equal(statelessCaps.workspaceMode, 'none');
  assert.equal(statelessCaps.allowLocalFolderPicker, false);
  assert.equal(statelessCaps.supportsMcp, true);
  assert.equal(statelessCaps.relayOnly, true);
  assert.equal(statelessCaps.allowCloudUpload, false);
  assert.equal(statelessCaps.allowQueue, true);
  assert.equal(statelessCaps.allowShare, false);
});

test('formatAdapterLabel and createAdapterIconSvg handle custom slugs and adapterLabel gracefully', () => {
  assert.equal(ui.formatAdapterLabel({ adapterType: 'dsh' }), 'DSH');
  assert.equal(ui.formatAdapterLabel({ adapterType: 'copilot-cli' }), 'Copilot CLI');
  assert.equal(ui.formatAdapterLabel({ adapterType: 'other' }), 'Other');
  assert.equal(ui.formatAdapterLabel({ adapterType: 'cloud-assistant', adapterLabel: 'Cloud Assistant' }), 'Cloud Assistant');
  assert.equal(ui.formatAdapterLabel({ adapterType: 'custom-relay-v2' }), 'custom-relay-v2');

  const doc = createMockDocument();
  const cloudSvg = ui.createAdapterIconSvg('cloud-assistant', { capabilities: { workspaceMode: 'cloud' } }, doc);
  assert.equal(cloudSvg.tagName, 'SVG');
  assert.equal(cloudSvg.children[0].getAttribute('stroke'), 'currentColor');
  assert.equal(cloudSvg.children.length, 2);

  const dshSvg = ui.createAdapterIconSvg('dsh', null, doc);
  assert.equal(dshSvg.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(dshSvg.getAttribute('fill'), 'currentColor');

  const copilotSvg = ui.createAdapterIconSvg('copilot-cli', null, doc);
  assert.equal(copilotSvg.getAttribute('fill'), 'currentColor');
});

test('populateModelSelect renders grouped <optgroup> when model objects specify group and flat options otherwise', () => {
  const doc = createMockDocument();

  const groupedSelect = doc.createElement('select');
  const groupedHost = {
    hostId: 'cloud-1',
    online: true,
    models: [
      { id: 'fast-1', label: 'Fast Mode', group: 'Standard' },
      { id: 'deep-1', label: 'Deep Reasoner', group: 'Reasoning' },
      { id: 'deep-2', name: 'Deep Research', group: 'Reasoning' },
      { id: 'default-x', label: 'General' },
    ],
  };
  const groupedRes = ui.populateModelSelect(groupedSelect, {
    host: groupedHost,
    session: null,
    editable: false,
    pending: false,
    pref: null,
    selected: 'deep-1',
    doc,
  });
  assert.equal(groupedRes.selectedModel, 'deep-1');
  assert.equal(groupedSelect.value, 'deep-1');
  assert.equal(groupedSelect.children[0].tagName, 'OPTION');
  assert.equal(groupedSelect.children[0].value, '');
  assert.equal(groupedSelect.children[1].tagName, 'OPTION');
  assert.equal(groupedSelect.children[1].value, 'default-x');
  assert.equal(groupedSelect.children[2].tagName, 'OPTGROUP');
  assert.equal(groupedSelect.children[2].label, 'Standard');
  assert.equal(groupedSelect.children[2].children[0].value, 'fast-1');
  assert.equal(groupedSelect.children[2].children[0].textContent, 'Fast Mode');
  assert.equal(groupedSelect.children[3].tagName, 'OPTGROUP');
  assert.equal(groupedSelect.children[3].label, 'Reasoning');
  assert.equal(groupedSelect.children[3].children.length, 2);
  assert.equal(groupedSelect.children[3].children[1].value, 'deep-2');
  assert.equal(groupedSelect.children[3].children[1].textContent, 'Deep Research');

  const flatSelect = doc.createElement('select');
  const flatRes = ui.populateModelSelect(flatSelect, {
    host: { hostId: 'h-flat', online: true, models: ['gpt-5', 'claude-sonnet'] },
    session: null,
    editable: false,
    pending: false,
    pref: null,
    selected: 'gpt-5',
    doc,
  });
  assert.equal(flatRes.selectedModel, 'gpt-5');
});

test('populateSubModeSelect and populateModelSelect separate subModes from models and hide models when unsupported', () => {
  const doc = createMockDocument();
  const subModeSelect = doc.createElement('select');
  const modelSelect = doc.createElement('select');
  const host = {
    hostId: 'multi-mode-1',
    online: true,
    capabilities: {
      subModes: [
        { id: 'chat', label: 'Chat', supportsModelSwitch: false },
        { id: 'tasks', label: 'Tasks', supportsModelSwitch: true },
        { id: 'code', label: 'Code', supportsModelSwitch: true },
      ],
    },
    models: [
      { id: 'model-a', label: 'Model A', subModes: ['tasks', 'code'] },
      { id: 'model-b', label: 'Model B', subModes: ['code'] },
    ],
  };

  // Mode without model switch hides model selector cleanly
  const chatMode = ui.populateSubModeSelect(subModeSelect, { host, selected: 'chat', doc });
  assert.equal(chatMode.selectedSubMode, 'chat');
  assert.equal(subModeSelect.classList.contains('hidden'), false);
  const chatModels = ui.populateModelSelect(modelSelect, {
    host, selected: 'model-a', subMode: chatMode.selectedSubMode, subModes: chatMode.subModes, doc,
  });
  assert.equal(chatModels.selectedModel, '');
  assert.equal(modelSelect.classList.contains('hidden'), true);

  // Tasks mode shows only tasks-eligible models
  const tasksMode = ui.populateSubModeSelect(subModeSelect, { host, selected: 'tasks', doc });
  assert.equal(tasksMode.selectedSubMode, 'tasks');
  const tasksModels = ui.populateModelSelect(modelSelect, {
    host, selected: 'model-a', subMode: tasksMode.selectedSubMode, subModes: tasksMode.subModes, doc,
  });
  assert.equal(tasksModels.selectedModel, 'model-a');
  assert.equal(modelSelect.classList.contains('hidden'), false);
  assert.equal(tasksModels.validIds.has('model-a'), true);
  assert.equal(tasksModels.validIds.has('model-b'), false);

  // Code mode shows both models
  const codeMode = ui.populateSubModeSelect(subModeSelect, { host, selected: 'code', doc });
  const codeModels = ui.populateModelSelect(modelSelect, {
    host, selected: 'model-b', subMode: codeMode.selectedSubMode, subModes: codeMode.subModes, doc,
  });
  assert.equal(codeModels.selectedModel, 'model-b');
  assert.equal(codeModels.validIds.size, 2);

  // Switching to tasks mode with a code-only model resets cleanly to Automatic instead of showing "不可用 · model-b"
  const crossSubModeModels = ui.populateModelSelect(modelSelect, {
    host, selected: 'model-b', subMode: tasksMode.selectedSubMode, subModes: tasksMode.subModes, doc,
  });
  assert.equal(crossSubModeModels.selectedModel, '');
  assert.equal(modelSelect.value, '');
  assert.equal(modelSelect.children.some((opt) => opt.value === 'model-b'), false);

  // Plain host without subModes hides subModeSelect
  const plainSub = ui.populateSubModeSelect(subModeSelect, { host: { hostId: 'plain-1', online: true }, doc });
  assert.equal(plainSub.selectedSubMode, '');
  assert.equal(subModeSelect.classList.contains('hidden'), true);
});

test('populateModelSelect flat baseline check', () => {
  const doc = createMockDocument();
  const flatSelect = doc.createElement('select');
  const flatRes = ui.populateModelSelect(flatSelect, {
    host: { hostId: 'h-flat', online: true, models: ['gpt-5', 'claude-sonnet'] },
    session: null,
    editable: false,
    pending: false,
    pref: null,
    selected: 'gpt-5',
    doc,
  });
  assert.equal(flatRes.selectedModel, 'gpt-5');
  assert.equal(flatSelect.children.every((c) => c.tagName === 'OPTION'), true);
  assert.equal(flatSelect.children.length, 3);
});

test('sanitizeSafeHttpUrl allows only http/https and rejects dangerous schemes', () => {
  assert.equal(ui.sanitizeSafeHttpUrl('https://example.com/docs/a?x=1'), 'https://example.com/docs/a?x=1');
  assert.equal(ui.sanitizeSafeHttpUrl('http://localhost:8080/page'), 'http://localhost:8080/page');
  assert.equal(ui.sanitizeSafeHttpUrl('javascript:alert(1)'), '');
  assert.equal(ui.sanitizeSafeHttpUrl('JAVASCRIPT:void(0)'), '');
  assert.equal(ui.sanitizeSafeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(ui.sanitizeSafeHttpUrl('vbscript:msgbox(1)'), '');
  assert.equal(ui.sanitizeSafeHttpUrl('file:///etc/passwd'), '');
  assert.equal(ui.sanitizeSafeHttpUrl('/relative/path'), '');
  assert.equal(ui.sanitizeSafeHttpUrl(''), '');
});

test('renderCitationsList and renderExternalArtifacts enforce CSP-safe DOM and URL filtering', () => {
  const doc = createMockDocument();

  const citNode = ui.renderCitationsList([
    { title: 'Architecture Spec', url: 'https://example.com/spec', source: 'Docs', label: 'Internal', snippet: 'Section 3.1' },
    { title: 'XSS Attempt', url: 'javascript:alert(1)', source: 'Untrusted' },
    { title: 'Plain Note', source: 'KB' },
  ], doc);
  assert.ok(citNode);
  assert.equal(citNode.className, 'msg-citations');
  const list = citNode.children[1];
  assert.equal(list.children.length, 3);

  // First item: chip containing index + safe https link with target=_blank and rel=noopener noreferrer
  const firstChip = list.children[0];
  assert.equal(firstChip.className, 'msg-citation-chip');
  const firstLink = firstChip.children[1];
  assert.equal(firstLink.tagName, 'A');
  assert.equal(firstLink.href, 'https://example.com/spec');
  assert.equal(firstLink.target, '_blank');
  assert.equal(firstLink.rel, 'noopener noreferrer');
  assert.ok(firstChip.textContent.includes('Architecture Spec'));
  assert.ok(firstChip.textContent.includes('Docs'));
  assert.ok(firstChip.textContent.includes('Internal'));
  assert.ok(firstChip.title.includes('Section 3.1'));

  // Second item: javascript: URL downgraded to non-clickable span
  const secondChip = list.children[1];
  const secondTitle = secondChip.children[1];
  assert.equal(secondTitle.tagName, 'SPAN');
  assert.equal(secondTitle.href, '');
  assert.ok(secondChip.textContent.includes('XSS Attempt'));

  // External artifacts: unsafe URLs dropped completely; valid http(s) rendered as cards
  const artNode = ui.renderExternalArtifacts([
    { title: 'Quarterly Report', url: 'https://example.com/report', kind: 'Document', subtitle: 'Updated today', badge: 'Published' },
    { title: 'Bad Link', url: 'data:text/html,evil', kind: 'Link' },
    { title: 'Bad Script', url: 'javascript:alert(1)' },
  ], doc);
  assert.ok(artNode);
  assert.equal(artNode.className, 'msg-external-artifacts');
  assert.equal(artNode.children.length, 1);
  const card = artNode.children[0];
  assert.equal(card.tagName, 'A');
  assert.equal(card.href, 'https://example.com/report');
  assert.equal(card.target, '_blank');
  assert.equal(card.rel, 'noopener noreferrer');
  assert.ok(card.textContent.includes('Quarterly Report'));
  assert.ok(card.textContent.includes('Updated today'));
  assert.ok(card.textContent.includes('Published'));
  const head = card.children[0];
  assert.equal(head.className, 'msg-artifact-head');
  assert.equal(head.children[head.children.length - 1].tagName, 'SVG');
  assert.equal(card.children[1].className, 'msg-artifact-subtitle');

  // Returns null when all artifacts have invalid URLs
  assert.equal(ui.renderExternalArtifacts([{ title: 'Nope', url: 'javascript:void(0)' }], doc), null);
});

test('createRelaySessionStore maintains user turns, finalizes turn.done, persists externalSessionId, and reconciles session.history', () => {
  const store = ui.createRelaySessionStore();
  const sid = 'sess-relay-1';

  // 1. User sends a turn; backend returns 202 relayOnly with message
  store.recordUserMessage(sid, {
    messageId: 'm-user-1',
    turnId: 't-1',
    role: 'user',
    content: 'Summarize project status',
    createdAt: '2026-04-20T00:00:01Z',
    relayOnly: true,
  });
  // Background GET /messages returns [] — memory must NOT be wiped
  const afterEmptyPoll = store.mergeCloudMessages(sid, []);
  assert.equal(afterEmptyPoll.length, 1);
  assert.equal(afterEmptyPoll[0].content, 'Summarize project status');

  // 2. turn.done arrives with relayOnly, externalSessionId, citations, externalArtifacts
  const done = store.finalizeAssistantTurn(sid, {
    turnId: 't-1',
    hostId: 'cloud-1',
    ts: '2026-04-20T00:00:05Z',
    payload: {
      text: 'Status is green.',
      messageId: 'm-asst-1',
      durationMs: 1420,
      effectiveModel: 'deep-1',
      externalSessionId: 'ext-conv-42',
      citations: [{ title: 'Status Doc', url: 'https://example.com/status', source: 'Wiki' }],
      externalArtifacts: [{ title: 'Dashboard', url: 'https://example.com/dash', kind: 'Page' }],
      relayOnly: true,
    },
  });
  assert.equal(done.externalSessionId, 'ext-conv-42');
  assert.equal(store.getExternalSessionId(sid), 'ext-conv-42');
  assert.equal(done.messages.length, 2);
  assert.equal(done.messages[1].role, 'assistant');
  assert.equal(done.messages[1].content, 'Status is green.');
  assert.equal(done.messages[1].citations.length, 1);
  assert.equal(done.messages[1].externalArtifacts.length, 1);

  // 3. Reconciling host-RAM session.history after refresh restores transcript cleanly with citations & artifacts
  const freshStore = ui.createRelaySessionStore();
  const replayed = freshStore.reconcileHistory(sid, {
    dshSessionId: 'ext-conv-42',
    relayOnly: true,
    messages: [
      { messageId: 'm-user-1', turnId: 't-1', role: 'user', content: 'Summarize project status', createdAt: '2026-04-20T00:00:01Z' },
      {
        messageId: 'm-asst-1',
        turnId: 't-1',
        role: 'assistant',
        content: 'Status is green.',
        createdAt: '2026-04-20T00:00:05Z',
        citations: [{ title: 'Status Doc', url: 'https://example.com/status' }],
        externalArtifacts: [{ title: 'Dashboard', url: 'https://example.com/dash' }],
      },
    ],
  });
  assert.equal(replayed.length, 2);
  assert.equal(freshStore.getExternalSessionId(sid), 'ext-conv-42');
  assert.equal(replayed[1].citations[0].title, 'Status Doc');
  assert.equal(replayed[1].externalArtifacts[0].title, 'Dashboard');

  // 4. recordTurnError accepts both structured objects and string + meta without spreading characters
  const errMsgs = freshStore.recordTurnError(sid, 'Network failed', { turnId: 't-err-1', hostId: 'cloud-1' });
  const errEntry = errMsgs.find((m) => m.turnId === 't-err-1');
  assert.ok(errEntry);
  assert.equal(errEntry.role, 'system');
  assert.equal(errEntry.status, 'failed');
  assert.equal(errEntry.content, 'Network failed');
  assert.equal(errEntry['0'], undefined);

  // 5. Reconciling cross-ID native history (copilot_hist_*) against live relay turns (relay_asst_*)
  // deduplicates in place, preserves live trace/duration/longer commentary, and never appends duplicates at the tail.
  const dedupStore = ui.createRelaySessionStore();
  const dedupSid = 'sess-relay-dedup';
  const finalSummary = 'Implemented the fix in worktree task-8356029-inline-explain-notifications and verified all unit tests pass cleanly.';
  const redactedNative = 'Implemented the fix in worktree ta[REDACTED] and verified all unit tests pass cleanly.';
  const liveMultiSegment = `Checking the repo first.\n\n${finalSummary}`;
  dedupStore.recordUserMessage(dedupSid, {
    messageId: 'relay_user_1',
    turnId: 't-dedup-1',
    role: 'user',
    content: 'Fix the issue',
    createdAt: '2026-04-20T00:00:01Z',
    relayOnly: true,
  });
  dedupStore.finalizeAssistantTurn(dedupSid, {
    turnId: 't-dedup-1',
    hostId: 'local-1',
    ts: '2026-04-20T00:03:25Z',
    payload: {
      messageId: 'relay_asst_1',
      text: liveMultiSegment,
      durationMs: 205000,
      toolEvents: [{ toolName: 'powershell', phase: 'done' }],
      replyTo: { turnId: 't-dedup-1', promptPreview: 'Fix the issue' },
      relayOnly: true,
    },
  });
  const afterReplay = dedupStore.reconcileHistory(dedupSid, {
    dshSessionId: 'ext-dedup-1',
    relayOnly: true,
    messages: [
      { messageId: 'copilot_hist_0', role: 'user', content: 'Fix the issue', createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: redactedNative, createdAt: '2026-04-20T00:03:25Z' },
      { messageId: 'copilot_hist_2', role: 'user', content: 'Next follow-up', createdAt: '2026-04-20T00:04:00Z' },
    ],
  });
  assert.equal(afterReplay.length, 3);
  assert.equal(afterReplay[1].role, 'assistant');
  assert.equal(afterReplay[1].content, liveMultiSegment);
  assert.equal(afterReplay[1].durationMs, 205000);
  assert.equal(afterReplay[1].toolEvents.length, 1);
  assert.equal(afterReplay[1].replyTo.turnId, 't-dedup-1');
  assert.equal(afterReplay[2].content, 'Next follow-up');

  // 6. State-machine replay invariant across repeated reconnects, empty cloud polls,
  // multi-turn history replays, and host restart: count conservation, zero duplicates,
  // and no metadata (toolEvents / durationMs / replyTo / citations) regression.
  const replayAgain = dedupStore.reconcileHistory(dedupSid, {
    dshSessionId: 'ext-dedup-1',
    relayOnly: true,
    messages: [
      { messageId: 'copilot_hist_0', role: 'user', content: 'Fix the issue', createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: redactedNative, createdAt: '2026-04-20T00:03:25Z' },
      { messageId: 'copilot_hist_2', role: 'user', content: 'Next follow-up', createdAt: '2026-04-20T00:04:00Z' },
    ],
  });
  assert.equal(replayAgain.length, 3, 'repeated history replay must be strictly idempotent');
  assert.equal(dedupStore.mergeCloudMessages(dedupSid, []).length, 3, 'empty cloud poll must not wipe replayed transcript');
  dedupStore.finalizeAssistantTurn(dedupSid, {
    turnId: 't-dedup-2',
    hostId: 'local-1',
    ts: '2026-04-20T00:04:10Z',
    payload: {
      messageId: 'relay_asst_2',
      text: 'All green on turn 2.',
      durationMs: 10000,
      citations: [{ title: 'CI Run', url: 'https://example.com/ci' }],
      relayOnly: true,
    },
  });
  const afterSecondTurnReplay = dedupStore.reconcileHistory(dedupSid, {
    dshSessionId: 'ext-dedup-1',
    relayOnly: true,
    messages: [
      { messageId: 'copilot_hist_0', role: 'user', content: 'Fix the issue', createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: redactedNative, createdAt: '2026-04-20T00:03:25Z' },
      { messageId: 'copilot_hist_2', role: 'user', content: 'Next follow-up', createdAt: '2026-04-20T00:04:00Z' },
      { messageId: 'copilot_hist_3', role: 'assistant', content: 'All green on turn 2.', createdAt: '2026-04-20T00:04:10Z' },
    ],
  });
  assert.equal(afterSecondTurnReplay.length, 4, 'multi-turn replay must conserve exact 4-message count with zero duplicates');
  assert.equal(afterSecondTurnReplay[1].durationMs, 205000);
  assert.equal(afterSecondTurnReplay[1].toolEvents.length, 1);
  assert.equal(afterSecondTurnReplay[3].durationMs, 10000);
  assert.equal(afterSecondTurnReplay[3].citations[0].title, 'CI Run');

  // Prefix-truncated (>3000 chars) native replay must match full live reply in-place, and any
  // unmatched older in-memory entry must stay in chronological order instead of jumping after Turn 2.
  const truncStore = CloudAgentUi.createRelaySessionStore();
  const truncSid = 'sess-relay-trunc-1';
  const longReply = `1. Root cause:\n${'X'.repeat(3100)}\n2. Summary table:\n${'Y'.repeat(500)}`;
  truncStore.recordUserMessage(truncSid, {
    messageId: 'relay_u1', turnId: 't_1', role: 'user', content: 'Check migration', createdAt: '2026-04-20T00:00:01Z', relayOnly: true,
  });
  truncStore.finalizeAssistantTurn(truncSid, {
    turnId: 't_1', hostId: 'local-1', ts: '2026-04-20T00:03:00Z',
    payload: {
      messageId: 'relay_a1',
      text: longReply,
      durationMs: 180000,
      toolEvents: [{ toolName: 'powershell', phase: 'done' }],
      reasoningMeta: {
        selectedMode: 'auto',
        requestedEffort: 'auto',
        replyNodeAlias: 'Desktop Node',
        responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
      },
      relayOnly: true,
    },
  });
  truncStore.recordTurnError(truncSid, {
    messageId: 'relay_err_old', turnId: 't_old', content: 'Temporary reconnect notice', createdAt: '2026-04-20T00:04:00Z', relayOnly: true,
  });
  truncStore.recordUserMessage(truncSid, {
    messageId: 'relay_u2', turnId: 't_2', role: 'user', content: 'Archive them all', createdAt: '2026-04-20T00:05:00Z', relayOnly: true,
  });
  truncStore.finalizeAssistantTurn(truncSid, {
    turnId: 't_2', hostId: 'local-1', ts: '2026-04-20T00:11:00Z',
    payload: { messageId: 'relay_a2', text: 'All 27 archived.', durationMs: 383000, relayOnly: true },
  });
  const truncReconciled = truncStore.reconcileHistory(truncSid, {
    dshSessionId: 'ext-trunc-1',
    relayOnly: true,
    messages: [
      { messageId: 'copilot_hist_0', role: 'user', content: 'Check migration', createdAt: '2026-04-20T00:00:01Z' },
      { messageId: 'copilot_hist_1', role: 'assistant', content: longReply.slice(0, 3000), contentTruncated: true, createdAt: '2026-04-20T00:03:00Z' },
      { messageId: 'copilot_hist_2', role: 'user', content: 'Archive them all', createdAt: '2026-04-20T00:05:00Z' },
      { messageId: 'copilot_hist_3', role: 'assistant', content: 'All 27 archived.', createdAt: '2026-04-20T00:11:00Z' },
    ],
  });
  assert.equal(truncReconciled.length, 5);
  assert.equal(truncReconciled[1].content, longReply);
  assert.equal(truncReconciled[1].contentTruncated, undefined);
  assert.equal(truncReconciled[1].durationMs, 180000);
  assert.deepEqual(truncReconciled[1].reasoningMeta, {
    selectedMode: 'auto',
    requestedEffort: 'auto',
    replyNodeAlias: 'Desktop Node',
    responseEvidence: { source: 'primary-assistant-response', model: 'gemini-4-neon' },
  });
  assert.equal(truncReconciled[2].messageId, 'relay_err_old');
  assert.equal(truncReconciled[3].content, 'Archive them all');
  assert.equal(truncReconciled[4].content, 'All 27 archived.');
});

test('cross-host and cross-submode model selection matrix never leaves stale unavailable models', () => {
  const doc = createMockDocument();
  const select = doc.createElement('select');
  const multiModeHost = {
    hostId: 'cloud-multi',
    online: true,
    models: ['Auto', 'Quick', 'Deep', 'Grok'],
    capabilities: {
      workspaceMode: 'cloud',
      relayOnly: true,
      supportsModelSwitch: true,
      subModes: [
        { id: 'chat', label: 'Chat', supportsModelSwitch: true, models: ['Auto', 'Quick', 'Deep', 'Grok'] },
        { id: 'code', label: 'Code', supportsModelSwitch: true, models: ['gpt-6.2', 'gpt-6.2-sol'] },
        { id: 'cowork', label: 'Cowork', supportsModelSwitch: false, models: [] },
      ],
    },
  };
  const otherHost = {
    hostId: 'local-copilot',
    online: true,
    models: ['gpt-6.2-sol', 'claude-sonnet'],
  };

  // 1. Select 'Grok' under chat submode
  const chatCaps = ui.resolveHostCapabilities(multiModeHost, { subMode: 'chat' });
  ui.populateModelSelect(select, {
    host: { ...multiModeHost, models: chatCaps.models || multiModeHost.models },
    session: { subMode: 'chat' },
    editable: false,
    pending: false,
    pref: null,
    selected: 'Grok',
    doc,
  });
  assert.equal(select.value, 'Grok');

  // 2. Switch to code submode (does NOT include 'Grok'): must NOT show 'Grok (不可用)' when per-submode selection resets
  const codeCaps = ui.resolveHostCapabilities(multiModeHost, { subMode: 'code' });
  const codeModels = codeCaps.models || [];
  const nextCodeSelected = codeModels.includes('Grok') ? 'Grok' : '';
  ui.populateModelSelect(select, {
    host: { ...multiModeHost, models: codeModels },
    session: { subMode: 'code' },
    editable: false,
    pending: false,
    pref: null,
    selected: nextCodeSelected,
    doc,
  });
  assert.equal(select.value, '');
  assert.ok(!select.children.some((opt) => String(opt.textContent).includes('Grok')),
    'code submode dropdown must not retain chat-only model Grok');

  // 3. Switch to cowork submode (supportsModelSwitch=false): dropdown hidden & disabled
  const baseCaps = ui.resolveHostCapabilities(multiModeHost, { subMode: 'cowork' });
  const coworkSubMode = (baseCaps.subModes || []).find((m) => m.id === 'cowork');
  const coworkCaps = {
    ...baseCaps,
    supportsModelSwitch: typeof coworkSubMode?.supportsModelSwitch === 'boolean'
      ? coworkSubMode.supportsModelSwitch
      : baseCaps.supportsModelSwitch,
  };
  ui.syncCapabilityControls({ modelSelect: select }, coworkCaps, { sessionId: 's-cowork', hasActiveSession: true });
  assert.equal(select.disabled, true);
  assert.equal(select.classList.contains('hidden'), true);

  // 4. Switch to another host: modelSelect re-enables cleanly with target host models only
  const otherCaps = ui.resolveHostCapabilities(otherHost);
  ui.syncCapabilityControls({ modelSelect: select }, otherCaps, { sessionId: 's-other', hasActiveSession: true });
  ui.populateModelSelect(select, {
    host: otherHost,
    session: null,
    editable: false,
    pending: false,
    pref: null,
    selected: 'gpt-6.2-sol',
    doc,
  });
  assert.equal(select.disabled, false);
  assert.equal(select.classList.contains('hidden'), false);
  assert.equal(select.value, 'gpt-6.2-sol');
});

test('syncCapabilityControls and readAdminAdapterPayload enforce capability visibility and slug validation', () => {
  const doc = createMockDocument();
  const els = {
    folderBtn: doc.createElement('button'),
    mcpSettingsBtn: doc.createElement('button'),
    attachBtn: doc.createElement('button'),
    shareSessionBtn: doc.createElement('button'),
    relayModeBadge: doc.createElement('span'),
    modelSelect: doc.createElement('select'),
  };

  const relayCaps = ui.resolveHostCapabilities({
    adapterType: 'cloud-bot',
    capabilities: { workspaceMode: 'cloud', relayOnly: true, supportsModelSwitch: false, supportsAttachments: false, allowQueue: false },
  });
  assert.equal(relayCaps.supportsModelSwitch, false);
  assert.equal(relayCaps.allowCloudUpload, false);
  assert.equal(relayCaps.allowQueue, false);
  ui.syncCapabilityControls(els, relayCaps, { sessionId: 's1', hasActiveSession: true });
  assert.equal(els.modelSelect.disabled, true);
  assert.equal(els.modelSelect.classList.contains('hidden'), true);
  assert.equal(els.folderBtn.classList.contains('hidden'), true);
  assert.equal(els.mcpSettingsBtn.classList.contains('hidden'), true);
  assert.equal(els.attachBtn.disabled, true);
  assert.equal(els.attachBtn.title, ui.RELAY_ATTACH_TITLE);
  assert.equal(els.shareSessionBtn.classList.contains('hidden'), true);
  assert.equal(els.relayModeBadge.classList.contains('hidden'), false);
  assert.equal(els.relayModeBadge.textContent, 'Relay');

  const localCaps = ui.resolveHostCapabilities({ adapterType: 'dsh' });
  ui.syncCapabilityControls(els, localCaps, { sessionId: 's2', hasActiveSession: true });
  assert.equal(els.folderBtn.classList.contains('hidden'), false);
  assert.equal(els.mcpSettingsBtn.classList.contains('hidden'), false);
  assert.equal(els.attachBtn.disabled, false);
  assert.equal(els.shareSessionBtn.classList.contains('hidden'), false);
  assert.equal(els.relayModeBadge.classList.contains('hidden'), true);
  assert.equal(els.modelSelect.disabled, false);
  assert.equal(els.modelSelect.classList.contains('hidden'), false);

  // Switching from a supportsModelSwitch=false host to an offline/empty-models host must preserve populateModelSelect's disabled state.
  ui.populateModelSelect(els.modelSelect, { host: { hostId: 'h-relay', online: true, models: ['a'] }, session: null, editable: false, pending: false, pref: null, selected: '', doc });
  ui.syncCapabilityControls(els, relayCaps, { sessionId: 's1', hasActiveSession: true });
  assert.equal(els.modelSelect.disabled, true);
  assert.equal(els.modelSelect.classList.contains('hidden'), true);
  // Session refresh calling populateModelSelect directly while still on supportsModelSwitch=false must keep modelSelect hidden & disabled.
  ui.populateModelSelect(els.modelSelect, { host: { hostId: 'h-relay', online: true, models: ['a', 'b'] }, session: null, editable: false, pending: false, pref: null, selected: '', doc });
  assert.equal(els.modelSelect.disabled, true);
  assert.equal(els.modelSelect.classList.contains('hidden'), true);
  ui.populateModelSelect(els.modelSelect, { host: { hostId: 'h-offline', online: false, models: [] }, session: null, editable: false, pending: false, pref: null, selected: '', doc });
  ui.syncCapabilityControls(els, localCaps, { sessionId: 's3', hasActiveSession: true });
  assert.equal(els.modelSelect.disabled, true);
  assert.equal(els.modelSelect.classList.contains('hidden'), false);

  assert.deepEqual(
    ui.readAdminAdapterPayload({
      agentTypeSelect: { value: 'custom' },
      agentCustomTypeInput: { value: 'Cloud-Assistant' },
      agentLabelInput: { value: 'Cloud Assistant' },
    }),
    { adapterType: 'cloud-assistant', adapterLabel: 'Cloud Assistant' },
  );
  const bad = ui.readAdminAdapterPayload({
    agentTypeSelect: { value: 'custom' },
    agentCustomTypeInput: { value: '123_INVALID!' },
    agentLabelInput: { value: '' },
  });
  assert.ok(bad.error);

  // Local workspace + relayOnly preserves local workspace compatibility while disabling cloud uploads & file.fetch
  const localRelayHost = ui.resolveHostCapabilities({
    hostId: 'h-local-relay',
    adapterType: 'copilot-cli',
    capabilities: { workspaceMode: 'local', relayOnly: true, supportsFileFetch: true, supportsFiles: true },
  });
  assert.equal(localRelayHost.workspaceMode, 'local');
  assert.equal(localRelayHost.allowLocalWorkspace, true);
  assert.equal(localRelayHost.relayOnly, true);
  assert.equal(localRelayHost.supportsFileFetch, false);
  assert.equal(localRelayHost.supportsFiles, false);
  assert.equal(localRelayHost.allowLocalFolderPicker, false);
  assert.equal(localRelayHost.allowCloudUpload, false);
  assert.equal(localRelayHost.allowShare, false);

  // Per-session relayOnly on a normal local host also disables supportsFileFetch & supportsFiles
  const localPerSessionRelay = ui.resolveHostCapabilities(
    { hostId: 'h-local', adapterType: 'dsh' },
    { sessionId: 's-relay', relayOnly: true },
  );
  assert.equal(localPerSessionRelay.relayOnly, true);
  assert.equal(localPerSessionRelay.allowLocalWorkspace, true);
  assert.equal(localPerSessionRelay.supportsFileFetch, false);
  assert.equal(localPerSessionRelay.supportsFiles, false);

  // Armed draft Pure Relay shows the topbar badge, enables zero-cloud inline image input on attachment-capable hosts, and hides folder upload before first session creation
  ui.syncCapabilityControls(els, localCaps, { sessionId: '', hasActiveSession: false, draftRelayArmed: true });
  assert.equal(els.relayModeBadge.classList.contains('hidden'), false);
  assert.equal(els.relayModeBadge.textContent, 'Relay');
  assert.equal(els.attachBtn.disabled, false);
  assert.equal(els.attachBtn.title, ui.RELAY_IMAGE_ATTACH_TITLE);
  assert.equal(els.folderBtn.classList.contains('hidden'), true);
  ui.syncCapabilityControls(els, localCaps, { sessionId: '', hasActiveSession: false, draftRelayArmed: false });
  assert.equal(els.relayModeBadge.classList.contains('hidden'), true);
  assert.equal(els.attachBtn.disabled, false);
  assert.equal(els.folderBtn.classList.contains('hidden'), false);
});

test('createRelayModeSection enforces host-forced, draft, empty-session, and post-first-message lock states', async () => {
  const menus = require('./composer-menus.js');
  const doc = createMockDocument();
  const group = doc.createElement('div');
  const toggle = doc.createElement('button');
  const desc = doc.createElement('small');
  const button = doc.createElement('button');
  const toggles = [];

  let currentCtx = { available: false };
  const section = menus.createRelayModeSection({
    group,
    toggle,
    desc,
    button,
    getContext: () => currentCtx,
    onToggle: async (evt) => {
      toggles.push(evt);
    },
  });

  // 1. Unavailable (e.g. room / embed / archived)
  section.render();
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(button.dataset.relay, undefined);

  // 2. Host-enforced relayOnly: hidden from menu (topbar badge indicates Relay), checked & disabled, click is a no-op
  currentCtx = { available: true, hostRelayOnly: true, session: null, hasMessages: false, sessionBusy: false };
  section.render();
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(toggle.getAttribute('aria-disabled'), 'true');
  assert.equal(button.dataset.relay, undefined);
  await section.handleClick();
  assert.equal(toggles.length, 0);

  // 3. Welcome screen draft toggle arms & disarms cleanly
  currentCtx = { available: true, hostRelayOnly: false, session: null, hasMessages: false, sessionBusy: false };
  section.render();
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.equal(toggle.getAttribute('aria-disabled'), 'false');
  assert.equal(button.dataset.relay, undefined);
  await section.handleClick();
  assert.equal(section.isDraftEnabled(), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(button.dataset.relay, 'on');
  assert.equal(toggles.at(-1).mode, 'draft');
  assert.equal(toggles.at(-1).nextEnabled, true);
  assert.equal(section.consumeDraftForNewSession(false), false);
  assert.equal(section.isDraftEnabled(), true);
  assert.equal(section.consumeDraftForNewSession(), true);
  assert.equal(section.isDraftEnabled(), false);

  // 4. Active empty direct session can be toggled ON and OFF before first message
  currentCtx = {
    available: true,
    hostRelayOnly: false,
    session: { sessionId: 's-empty', relayOnly: false, dshSessionId: '' },
    hasMessages: false,
    sessionBusy: false,
  };
  section.render();
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(toggle.getAttribute('aria-disabled'), 'false');
  await section.handleClick();
  assert.equal(toggles.at(-1).mode, 'session');
  assert.equal(toggles.at(-1).nextEnabled, true);

  currentCtx = {
    available: true,
    hostRelayOnly: false,
    session: { sessionId: 's-empty', relayOnly: true, dshSessionId: '' },
    hasMessages: false,
    sessionBusy: false,
  };
  section.render();
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(toggle.getAttribute('aria-disabled'), 'false');
  assert.equal(button.dataset.relay, 'on');
  await section.handleClick();
  assert.equal(toggles.at(-1).mode, 'session');
  assert.equal(toggles.at(-1).nextEnabled, false);

  // 5. Once messages exist or external session is bound, toggle is hidden & locked
  const beforeLocked = toggles.length;
  currentCtx = {
    available: true,
    hostRelayOnly: false,
    session: { sessionId: 's-used', relayOnly: true, dshSessionId: 'ext-1' },
    hasMessages: true,
    sessionBusy: false,
  };
  section.render();
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(toggle.getAttribute('aria-disabled'), 'true');
  assert.equal(button.dataset.relay, undefined);
  await section.handleClick();
  assert.equal(toggles.length, beforeLocked);

  currentCtx = {
    available: true,
    hostRelayOnly: false,
    session: { sessionId: 's-used-plain', relayOnly: false, dshSessionId: 'ext-2' },
    hasMessages: true,
    sessionBusy: false,
  };
  section.render();
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.equal(toggle.getAttribute('aria-disabled'), 'true');
  await section.handleClick();
  assert.equal(toggles.length, beforeLocked);
});

test('createRelaySessionController clears staged cloud attachments when arming draft Pure Relay or upgrading an empty session', async () => {
  const menus = require('./composer-menus.js');
  const doc = createMockDocument();
  const menu = doc.createElement('div');
  const group = doc.createElement('div');
  const toggle = doc.createElement('button');
  const desc = doc.createElement('small');
  menu.querySelector = (sel) => ({ '#composer-relay-group': group, '#composer-relay-toggle': toggle, '#composer-relay-desc': desc }[sel] || null);
  const button = doc.createElement('button');

  const state = {
    selectedHostId: 'h-1',
    activeSessionId: null,
    sessions: [],
    messages: [],
    queuedTurns: [],
    pendingAttachments: [{ attachmentId: 'att-1', filename: 'secret.pdf' }],
    gameRoom: { active: false },
  };
  let renderedAttachments = 0;
  const savedDrafts = [];
  const toasts = [];
  const relayStore = ui.createRelaySessionStore();
  const controller = menus.createRelaySessionController({
    menu,
    button,
    state,
    els: { promptInput: { value: '' } },
    relayStore,
    embedMode: false,
    getActiveSession: () => state.sessions.find((s) => s.sessionId === state.activeSessionId) || null,
    getHostInfo: () => ({ hostId: 'h-1', adapterType: 'dsh' }),
    isRoomSession: () => false,
    isReadonlyWatchSession: () => false,
    api: async (_url, opts) => ({ session: { sessionId: 's-1', ...JSON.parse(opts.body) } }),
    saveDraft: (sid, text) => savedDrafts.push([sid, text]),
    createNewSession: async () => {},
    autoResizePrompt: () => {},
    renderHosts: () => {},
    renderPendingAttachments: () => { renderedAttachments += 1; },
    syncComposerActionButtons: () => {},
    showToast: (msg) => toasts.push(msg),
  });

  // Draft mode: arming Pure Relay clears staged attachments & draft
  await controller.handleClick();
  assert.equal(controller.isDraftEnabled(), true);
  assert.equal(state.pendingAttachments.length, 0);
  assert.equal(renderedAttachments, 1);
  assert.deepEqual(savedDrafts.at(-1), ['', '']);

  // Empty active session upgrade: PATCHes relayOnly=true and clears staged attachments
  state.activeSessionId = 's-1';
  state.sessions.push({ sessionId: 's-1', hostId: 'h-1', relayOnly: false, dshSessionId: '' });
  state.pendingAttachments = [{ attachmentId: 'att-2', filename: 'notes.txt' }];
  await controller.handleClick();
  assert.equal(state.sessions[0].relayOnly, true);
  assert.equal(state.pendingAttachments.length, 0);
  assert.equal(renderedAttachments, 2);
  assert.deepEqual(savedDrafts.at(-1), ['s-1', '']);
  assert.ok(toasts.some((t) => t.includes('待上传附件')));
});

test('dispatchTurn rollback re-arms draft Pure Relay and suppresses localStorage draft writes on failed first turn', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const appSrc = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const extract = (name) => {
    const start = appSrc.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `expected ${name} in web/app.js`);
    const end = appSrc.indexOf('\n  }\n', start);
    assert.ok(end > start, `expected closing brace for ${name}`);
    return appSrc.slice(start, end + 4);
  };
  let draftRelayArmed = true;
  const deleted = [];
  const savedDrafts = [];
  const alerts = [];
  const state = {
    selectedHostId: 'h-1',
    activeSessionId: null,
    sendingTurn: false,
    sessions: [],
    messages: [],
    sessionStreams: new Map(),
    roomStreams: new Map(),
    streamingTurnId: null,
    retiredTraceTurns: new Set(),
    pendingAttachments: [],
    pendingReplyTo: null,
    selectedModel: '',
    executionMode: 'autopilot',
    defaultExecutionMode: 'autopilot',
    autoScrollPinned: false,
  };
  const els = { sendBtn: { disabled: false }, steerBtn: { disabled: false }, promptInput: { value: '' }, chatTitle: { textContent: '' } };
  const ctx = vm.createContext({
    state,
    els,
    relaySection: { isDraftEnabled: () => draftRelayArmed, setDraftEnabled: (v) => { draftRelayArmed = Boolean(v); } },
    createNewSession: async () => {
      draftRelayArmed = false;
      state.sessions.unshift({ sessionId: 's-fresh-relay', hostId: 'h-1', relayOnly: true });
      state.activeSessionId = 's-fresh-relay';
    },
    canEditComposerReasoning: () => false,
    getActiveSession: () => state.sessions.find((s) => s.sessionId === state.activeSessionId) || null,
    getHostInfo: () => ({ hostId: 'h-1', adapterType: 'dsh' }),
    getActiveCapabilities: (h, s) => ui.resolveHostCapabilities(h, s),
    api: async (url, opts) => {
      if (opts?.method === 'DELETE') { deleted.push(url); return {}; }
      throw new Error('offline');
    },
    mergeAttachmentFields: (a) => a,
    isSameMessage: (a, b) => a.messageId === b.messageId,
    readDraft: () => '',
    saveDraft: (sid, text) => savedDrafts.push([sid, text]),
    saveActiveSessionId: () => {},
    syncSessionQuery: () => {},
    renderCopilotQuota: () => {},
    renderSessions: () => {},
    renderMessages: () => {},
    renderStreamingControls: () => {},
    autoResizePrompt: () => {},
    renderPendingAttachments: () => {},
    renderReplyQuoteBanner: () => {},
    refreshQueue: () => {},
    alert: (msg) => alerts.push(msg),
    Date,
    Math,
    Promise,
    encodeURIComponent,
  });
  vm.runInContext(`${extract('composerModelOverride')}\n${extract('getComposerReasoningOverride')}\n${extract('dispatchTurn')}`, ctx);

  await ctx.dispatchTurn({ prompt: 'secret relay prompt' });
  assert.equal(state.activeSessionId, null);
  assert.equal(state.sessions.length, 0);
  assert.equal(draftRelayArmed, true);
  assert.equal(els.promptInput.value, 'secret relay prompt');
  assert.equal(savedDrafts.length, 0);
  assert.deepEqual(deleted, ['/api/sessions/s-fresh-relay']);
  assert.equal(alerts.length, 1);
});

test('CloudAgentSelectors SSOT strips auto case-insensitively, resolves host defaultModel, and reads chatPreferences.model (#1461)', () => {
  const host = {
    defaultModel: 'gpt-6.3-astra',
    models: ['auto', 'AUTO', 'gpt-6.3-astra', { id: 'github-copilot/gpt-6.2-sol', label: 'GPT 6.2' }],
  };
  assert.deepEqual(ui.extractHostModelIds(host), ['gpt-6.3-astra', 'github-copilot/gpt-6.2-sol']);
  assert.equal(ui.resolveHostDefaultModel(host), 'gpt-6.3-astra');
  assert.equal(ui.resolveHostDefaultModel({ defaultModel: 'auto', models: ['auto', 'gpt-6.2-sol'] }), '');
  assert.deepEqual(ui.readSessionModelPreference({
    preferredModel: 'legacy-model',
    chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'gemini-4-neon' } } },
  }), { mode: 'pinned', id: 'gemini-4-neon' });
  assert.deepEqual(ui.readSessionModelPreference({
    preferredModel: 'legacy-model',
    chatPreferences: { model: { revision: 3, value: { mode: 'automatic' } } },
  }), { mode: 'automatic', id: '' });
});


