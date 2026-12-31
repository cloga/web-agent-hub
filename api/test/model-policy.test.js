'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const { fitHostRecordToBudget } = require('../src/lib/storeShared');
const { mergeAgentWithHeartbeat } = require('../src/functions/hosts');
const { extractSessionCompactionContext, isCrossModelFamily } = require('../src/lib/compactionDecide');
const { resolveAutoWakeModelRouting } = require('../src/lib/workOrderFollowupBatch');
const {
  sanitizeModelId,
  isAutoModelId,
  extractHostModelIds,
  matchHostModel,
  readSessionConfiguredModel,
  resolveEffectiveHostModel,
  resolveSessionModel,
  resolveWorkOrderNodeModel,
  resolveHostDefaultModel,
} = require('../src/lib/modelPolicy');

test('modelPolicy: sanitizeModelId, isAutoModelId, and extractHostModelIds normalize uniformly (#1461)', () => {
  assert.equal(isAutoModelId('auto'), true);
  assert.equal(isAutoModelId(' AUTO '), true);
  assert.equal(isAutoModelId('gpt-6.2-sol'), false);

  assert.equal(sanitizeModelId('  gpt-6.2-sol\r\n '), 'gpt-6.2-sol');
  assert.equal(sanitizeModelId('auto', { rejectAuto: true }), '');
  assert.equal(sanitizeModelId('x'.repeat(160)).length, 120);

  const host = {
    modelsSource: 'live',
    models: [
      ' auto ',
      'gpt-6.3-astra',
      { id: 'github-copilot/gpt-6.2-sol', label: 'GPT 6.2' },
      { name: 'gemini-4-neon' },
      'gpt-6.3-astra',
      '',
    ],
  };
  assert.deepEqual(extractHostModelIds(host), [
    'auto',
    'gpt-6.3-astra',
    'github-copilot/gpt-6.2-sol',
    'gemini-4-neon',
  ]);
  assert.deepEqual(extractHostModelIds(host, { excludeAuto: true }), [
    'gpt-6.3-astra',
    'github-copilot/gpt-6.2-sol',
    'gemini-4-neon',
  ]);
  assert.deepEqual(extractHostModelIds({ ...host, modelsSource: 'fallback' }, { liveOnly: true }), []);
  assert.deepEqual(extractHostModelIds({ ...host, modelsTruncated: true }, { liveOnly: true }), []);
});

test('modelPolicy: matchHostModel supports exact, suffix, fail-open and fail-closed policies (#1461)', () => {
  const host = { modelsSource: 'live', models: ['github-copilot/gpt-6.3-astra', 'gemini-4-neon'] };
  assert.equal(matchHostModel(host, 'gpt-6.3-astra', { liveOnly: true, allowSuffixMatch: true }).modelId, 'github-copilot/gpt-6.3-astra');
  assert.equal(matchHostModel(host, 'gpt-6.3-astra', { liveOnly: true, allowSuffixMatch: false }).matched, false);
  assert.equal(matchHostModel({ models: [] }, 'gpt-6.3-astra', { emptyCatalogPolicy: 'fail_open' }).matched, true);
  assert.equal(matchHostModel({ models: [] }, 'gpt-6.3-astra', { emptyCatalogPolicy: 'fail_closed' }).matched, false);
});

test('modelPolicy: readSessionConfiguredModel and resolveSessionModel prioritize chatPreferences.model over legacy preferredModel (#1461)', () => {
  const host = { modelsSource: 'live', models: ['gpt-6.3-astra', 'gemini-4-neon'] };

  const pinnedSession = {
    isSuperMaster: true,
    preferredModel: 'legacy-model',
    chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'gpt-6.3-astra' } } },
  };
  assert.deepEqual(readSessionConfiguredModel(pinnedSession), {
    mode: 'pinned', model: 'gpt-6.3-astra', source: 'chatPreferences',
  });
  assert.equal(resolveSessionModel({ session: pinnedSession, host }).effectiveModel, 'gpt-6.3-astra');

  const autoSession = {
    isSuperMaster: true,
    preferredModel: 'gpt-6.3-astra',
    chatPreferences: { model: { revision: 3, value: { mode: 'automatic' } } },
  };
  assert.deepEqual(readSessionConfiguredModel(autoSession), {
    mode: 'automatic', model: '', source: 'chatPreferences',
  });
  const autoRes = resolveSessionModel({ session: autoSession, host });
  assert.equal(autoRes.effectiveModel, '');
  assert.equal(autoRes.useHostDefaultModel, true);

  const unsupportedPinned = {
    isSuperMaster: true,
    chatPreferences: { model: { revision: 1, value: { mode: 'pinned', id: 'unknown-model' } } },
  };
  const fallbackRes = resolveSessionModel({ session: unsupportedPinned, host });
  assert.equal(fallbackRes.effectiveModel, '');
  assert.equal(fallbackRes.fallback, true);
  assert.equal(fallbackRes.useHostDefaultModel, true);

  // Explicit bodyModel='auto' requests host default instead of forwarding literal 'auto'.
  const bodyAutoRes = resolveSessionModel({ session: pinnedSession, host, bodyModel: 'auto' });
  assert.equal(bodyAutoRes.effectiveModel, '');
  assert.equal(bodyAutoRes.useHostDefaultModel, true);
});

test('modelPolicy: resolveWorkOrderNodeModel and resolveHostDefaultModel unify work-order and default resolution (#1461)', () => {
  assert.equal(resolveWorkOrderNodeModel({
    hostId: 'h1',
    modelOverride: 'gemini-4-neon',
    modelOverrides: { h1: 'gpt-6.3-astra' },
    participantModel: 'gpt-6.2-sol',
  }), 'gpt-6.3-astra');
  assert.equal(resolveWorkOrderNodeModel({
    hostId: 'h1',
    modelOverride: 'gemini-4-neon',
    modelOverrides: {},
    participantModel: 'gpt-6.2-sol',
  }), 'gemini-4-neon');
  assert.equal(resolveWorkOrderNodeModel({
    hostId: 'h1',
    modelOverride: 'auto',
    modelOverrides: {},
    participantModel: 'gpt-6.2-sol',
  }), 'gpt-6.2-sol');
  assert.equal(resolveHostDefaultModel({ defaultModel: 'auto', models: ['auto', 'gpt-6.2-sol'] }, { allowFirstFallback: true }), 'gpt-6.2-sol');
  assert.equal(resolveHostDefaultModel({ defaultModel: 'gpt-6.3-astra', models: ['auto', 'gpt-6.2-sol'] }), 'gpt-6.3-astra');
});

test('host catalog persistence: clears sticky modelsSource, persists/projects defaultModel & modelsSource, and downgrades on 28KB truncation (#1461)', async () => {
  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    models: ['gpt-6.3-astra', 'gemini-4-neon'],
    modelsSource: 'live',
    defaultModel: 'gpt-6.3-astra',
  });
  const liveHost = await store.getHost('host-a');
  assert.equal(liveHost.modelsSource, 'live');
  assert.equal(liveHost.defaultModel, 'gpt-6.3-astra');

  const projected = mergeAgentWithHeartbeat(null, liveHost, Date.now(), { role: 'owner', memberId: 'owner' });
  assert.equal(projected.modelsSource, 'live');
  assert.equal(projected.defaultModel, 'gpt-6.3-astra');

  // Fresh heartbeat with models array but no modelsSource must NOT keep sticky 'live' or stale defaultModel.
  await store.upsertHost({
    hostId: 'host-a',
    adapterType: 'copilot-cli',
    models: ['gpt-6.2-sol'],
  });
  const afterMissingSource = await store.getHost('host-a');
  assert.equal(afterMissingSource.modelsSource, undefined);
  assert.equal(afterMissingSource.defaultModel, undefined);

  // Oversized host record whose models get trimmed must mark modelsTruncated=true and downgrade modelsSource from 'live'.
  const oversized = {
    hostId: 'host-big',
    modelsSource: 'live',
    models: Array.from({ length: 50 }, (_, i) => `provider/very-long-model-identifier-${String(i).padStart(2, '0')}-${'a'.repeat(80)}`),
    workspaces: Array.from({ length: 20 }, (_, i) => `ws_${i}_${'x'.repeat(1200)}`),
  };
  const trimmed = fitHostRecordToBudget(oversized, 4000);
  assert.equal(trimmed.modelsTruncated, true);
  assert.equal(trimmed.modelsSource, 'fallback');
  assert.deepEqual(extractHostModelIds(trimmed, { liveOnly: true }), []);
});

test('downstream consumers honor chatPreferences.model over legacy preferredModel (#1461)', () => {
  // 1. compactionDecide reads chatPreferences.model pinned id for nextModel and recognizes grok/mai-code families.
  const inputs = extractSessionCompactionContext({
    preferredModel: 'claude-opus-4.6',
    chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'gemini-4-neon' } } },
    compactionState: { storedUsageTokens: 50000, contextWindow: 100000, prevModel: 'claude-opus-4.6' },
  }, [], {});
  assert.equal(inputs.nextModel, 'gemini-4-neon');
  assert.equal(isCrossModelFamily('grok-4.7', 'mai-code-2'), true);

  // 2. workOrderFollowupBatch reads chatPreferences.model pinned strong preference.
  const routing = resolveAutoWakeModelRouting({
    riskClass: 'high',
    hostRecord: { modelsSource: 'live', models: ['gpt-6.3-astra', 'gpt-6.2-sol'] },
    session: {
      preferredModel: 'gpt-6.3-astra',
      chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'gpt-6.2-sol' } } },
    },
  });
  assert.equal(routing.allowed, true);
  assert.equal(routing.confirmedModel, 'gpt-6.2-sol');
});
