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
  assert.equal(caps.allowQueue, false);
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
  assert.equal(statelessCaps.allowQueue, false);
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
});
