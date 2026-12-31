'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const { fitHostRecordToBudget } = require('../src/lib/storeShared');
const { mergeAgentWithHeartbeat } = require('../src/functions/hosts');
const { extractSessionCompactionContext, isCrossModelFamily } = require('../src/lib/compactionDecide');
const { resolveAutoWakeModelRouting, flushCoalescedFollowupBatches } = require('../src/lib/workOrderFollowupBatch');
const { FOLLOWUP_STATUSES } = require('../src/lib/workOrderFollowup');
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
  MODEL_ROUTING_MODES,
  DEFAULT_MODEL_ROUTING_MODE,
  MODEL_TIERS,
  MODEL_TIER_PREFERENCES,
  classifyTaskModelTier,
  resolveTaskModelRouting,
} = require('../src/lib/modelPolicy');
const { normalizeSuperMasterPolicy, validateSuperMasterPolicyInput, buildSuperMasterSystemPrompt } = require('../src/lib/superMaster');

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

test('Project Lead cross-host validation, auto-only catalog fail-open, legacy auto defaultModel omission, and modelLocked chatPreferences invalidation (#1461)', async () => {
  // 1. Project Lead (isSuperMaster: false) with pinned model unsupported on verifier host falls back when validateAgainstHost: true.
  const projectLeadSession = {
    isSuperMaster: false,
    sessionRole: 'project_coordinator',
    chatPreferences: { model: { revision: 1, value: { mode: 'pinned', id: 'deepseek/deepseek-reasoner' } } },
  };
  const verifierHost = {
    hostId: 'copilot-b',
    adapterType: 'copilot-cli',
    modelsSource: 'live',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
  };
  const res = resolveSessionModel({ session: projectLeadSession, host: verifierHost, validateAgainstHost: true });
  assert.equal(res.effectiveModel, '');
  assert.equal(res.fallback, true);
  assert.equal(res.useHostDefaultModel, true);

  // 2. Host catalog containing only ['auto'] is treated as empty under fail_open.
  const autoOnlyMatch = matchHostModel({ models: ['auto'] }, 'gpt-6.3-astra', { emptyCatalogPolicy: 'fail_open' });
  assert.equal(autoOnlyMatch.matched, true);
  assert.equal(autoOnlyMatch.modelId, 'gpt-6.3-astra');

  // 3. mergeAgentWithHeartbeat omits defaultModel cleanly if stored record contains legacy 'auto'.
  const projectedAuto = mergeAgentWithHeartbeat(
    null,
    { hostId: 'h-legacy', models: ['auto', 'gpt-6.2-sol'], defaultModel: 'auto', lastSeenAt: new Date().toISOString() },
    Date.now(),
    { role: 'owner', memberId: 'owner' },
  );
  assert.equal(Object.hasOwn(projectedAuto, 'defaultModel'), false);

  // 4. workOrderFollowupBatch authorizeDispatch rejects stale model when chatPreferences.model mutates on a modelLocked session.
  const store = new MemoryStore();
  await store.upsertHost({
    hostId: 'host-sm',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { sdkAvailable: true },
    modelsSource: 'live',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
  });
  const sm = await store.createSession({
    sessionId: 'sm_locked_1',
    memberId: 'owner',
    hostId: 'host-sm',
    title: 'Chief',
    isSuperMaster: true,
    preferredModel: 'gpt-6.3-astra',
    chatPreferences: { model: { revision: 1, value: { mode: 'pinned', id: 'gpt-6.3-astra' } } },
  });
  store.sessions.get(sm.sessionId).modelLocked = true;
  const pastIso = new Date(Date.now() - 120_000).toISOString();
  const wo = await store.createWorkOrder(sm.sessionId, {
    roomId: sm.sessionId,
    workOrderId: 'wo_lock_1',
    title: 'Locked test order',
    status: 'completed',
    verificationStatus: 'verified',
    sourceSessionId: sm.sessionId,
    superMasterSessionId: sm.sessionId,
    createdAt: pastIso,
    updatedAt: pastIso,
    followupHook: {
      followupId: 'fu_lock_1',
      ownerSuperMasterSessionId: sm.sessionId,
      ownerMemberId: 'owner',
      status: FOLLOWUP_STATUSES.WAKE_PENDING,
      precondition: { kind: 'verified' },
      nextGoal: 'continue',
      registeredAt: pastIso,
      triggeredAt: pastIso,
      updatedAt: pastIso,
      wakeQueuedAtMs: Date.now() - 120_000,
      wakeTrigger: 'verified',
      wakeEventKey: 'ev_lock_1',
      wakeAttempts: 0,
      wakeLeaseSeq: 0,
      wakeLeaseUntil: 0,
      riskClass: 'high',
    },
  });

  let authorizeResult = null;
  await flushCoalescedFollowupBatches({
    store,
    orders: [wo],
    nowMs: Date.now(),
    immediateBacklog: true,
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: {}, member: { memberId: 'owner', role: 'owner' } }),
    dispatch: async (_store, _hostId, _env, opts) => {
      // Verify authorizeDispatch succeeds before mutation, then fails once chatPreferences.model mutates without changing preferredModel.
      assert.equal(await opts.authorizeDispatch(), true);
      await store.updateSession(sm.sessionId, {
        chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'gpt-6.2-sol' } } },
      });
      authorizeResult = await opts.authorizeDispatch();
      return { ok: false, delivered: false };
    },
  });
  assert.equal(authorizeResult, false, 'authorizeDispatch must reject when chatPreferences.model changed on a modelLocked session');
});

test('Stage 2 modelPolicy: classifyTaskModelTier maps roles and complexity/risk consistently across 3 tiers (#1462)', () => {
  assert.deepEqual(MODEL_ROUTING_MODES, ['tiered', 'host_default']);
  assert.equal(DEFAULT_MODEL_ROUTING_MODE, 'tiered');
  assert.deepEqual(MODEL_TIERS, ['light', 'standard', 'strong']);
  assert.equal(MODEL_TIER_PREFERENCES.light[0], 'gemini-4-neon');
  assert.equal(MODEL_TIER_PREFERENCES.standard[0], 'gpt-6.2-sol');
  assert.equal(MODEL_TIER_PREFERENCES.strong[0], 'gpt-6.3-astra');

  assert.equal(classifyTaskModelTier({ role: 'dispatch_task', reasoningEffort: 'medium' }).tier, 'light');
  assert.equal(classifyTaskModelTier({ role: 'dispatch_task', reasoningEffort: 'high' }).tier, 'standard');
  assert.equal(classifyTaskModelTier({ role: 'dispatch_task', reasoningEffort: 'xhigh' }).tier, 'strong');
  assert.equal(classifyTaskModelTier({ role: 'verifier', reasoningEffort: 'medium' }).tier, 'light');
  assert.equal(classifyTaskModelTier({ role: 'verifier', reasoningEffort: 'high' }).tier, 'standard');
  assert.equal(classifyTaskModelTier({ role: 'verifier', reasoningEffort: 'xhigh' }).tier, 'strong');
  assert.equal(classifyTaskModelTier({ role: 'ask_agents', reasoningEffort: 'low' }).tier, 'light');
  assert.equal(classifyTaskModelTier({ role: 'ask_agents', reasoningEffort: 'medium' }).tier, 'standard');
  assert.equal(classifyTaskModelTier({ role: 'lead_triage', reasoningEffort: 'high' }).tier, 'standard');
  assert.equal(classifyTaskModelTier({ role: 'lead_triage', reasoningEffort: 'high', isHighRisk: true }).tier, 'strong');
  assert.equal(classifyTaskModelTier({ role: 'auto_wake', riskClass: 'low' }).tier, 'light');
  assert.equal(classifyTaskModelTier({ role: 'auto_wake', riskClass: 'high' }).tier, 'strong');
});

test('Stage 2 modelPolicy: resolveTaskModelRouting enforces precedence, live entitlement, DSH suffix match, and host_default policy switch (#1462)', () => {
  const copilotLive = {
    hostId: 'h-cop', adapterType: 'copilot-cli', modelsSource: 'live',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon'],
  };
  const dshLive = {
    hostId: 'h-dsh', adapterType: 'dsh', modelsSource: 'live',
    models: ['github-copilot/gpt-6.2-sol', 'google/gemini-4-neon', 'anthropic/claude-opus-4.6'],
  };
  const fallbackHost = {
    hostId: 'h-old', adapterType: 'copilot-cli', modelsSource: 'fallback',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon'],
  };

  // 1. Explicit override wins over everything
  const explicit = resolveTaskModelRouting({
    role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: copilotLive,
    explicitModel: 'gemini-4-neon', participantModel: 'gpt-6.2-sol',
  });
  assert.equal(explicit.model, 'gemini-4-neon');
  assert.equal(explicit.source, 'explicit_override');

  // 2. Participant config wins over auto tier
  const participant = resolveTaskModelRouting({
    role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: copilotLive,
    participantModel: 'gpt-6.2-sol',
  });
  assert.equal(participant.model, 'gpt-6.2-sol');
  assert.equal(participant.source, 'participant_config');

  // 3. Auto tier picks exact tier model on live Copilot host
  assert.equal(resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'medium', hostRecord: copilotLive }).model, 'gemini-4-neon');
  assert.equal(resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'high', hostRecord: copilotLive }).model, 'gpt-6.2-sol');
  assert.equal(resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: copilotLive }).model, 'gpt-6.3-astra');

  // 4. DSH provider/model suffix matching + tier fallback within same tier (claude-opus-4.6 for strong)
  assert.equal(resolveTaskModelRouting({ role: 'ask_agents', reasoningEffort: 'low', hostRecord: dshLive }).model, 'google/gemini-4-neon');
  assert.equal(resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'high', hostRecord: dshLive }).model, 'github-copilot/gpt-6.2-sol');
  const dshStrong = resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: dshLive });
  assert.equal(dshStrong.model, 'github-copilot/gpt-6.2-sol');
  assert.equal(dshStrong.code, 'OK_TIER_FALLBACK');

  // 5. Session pinned preference honored when preferSessionPinned=true and supported; falls through to auto tier when unsupported on verifier host
  const smPinnedSupported = {
    isSuperMaster: true,
    chatPreferences: { model: { revision: 1, value: { mode: 'pinned', id: 'gpt-6.2-sol' } } },
  };
  const verPinned = resolveTaskModelRouting({
    role: 'verifier', reasoningEffort: 'xhigh', hostRecord: copilotLive,
    session: smPinnedSupported, preferSessionPinned: true,
  });
  assert.equal(verPinned.model, 'gpt-6.2-sol');
  assert.equal(verPinned.source, 'session_pinned');

  const smPinnedUnsupported = {
    isSuperMaster: true,
    chatPreferences: { model: { revision: 1, value: { mode: 'pinned', id: 'deepseek/deepseek-reasoner' } } },
  };
  const verFallbackTier = resolveTaskModelRouting({
    role: 'verifier', reasoningEffort: 'xhigh', hostRecord: copilotLive,
    session: smPinnedUnsupported, preferSessionPinned: true,
  });
  assert.equal(verFallbackTier.model, 'gpt-6.3-astra');
  assert.equal(verFallbackTier.source, 'auto_tier');

  // 6. Non-live or truncated host falls back safely to host default (empty string)
  const nonLive = resolveTaskModelRouting({ role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: fallbackHost });
  assert.equal(nonLive.model, '');
  assert.equal(nonLive.source, 'host_default_fallback');
  assert.equal(nonLive.code, 'MODEL_ENTITLEMENT_UNCONFIRMED');

  // 7. Reversible policy switch modelRoutingMode='host_default' disables automatic tiering
  const disabledByPolicy = resolveTaskModelRouting({
    role: 'dispatch_task', reasoningEffort: 'xhigh', hostRecord: copilotLive,
    policy: { modelRoutingMode: 'host_default' },
  });
  assert.equal(disabledByPolicy.model, '');
  assert.equal(disabledByPolicy.source, 'host_default_policy');
});

test('Stage 2 Super Master policy validates modelRoutingMode and prompt stays within golden budget (#1462)', () => {
  assert.equal(normalizeSuperMasterPolicy({}).modelRoutingMode, 'tiered');
  assert.equal(normalizeSuperMasterPolicy({ modelRoutingMode: 'host_default' }).modelRoutingMode, 'host_default');
  assert.equal(normalizeSuperMasterPolicy({ modelRoutingMode: 'bogus' }).modelRoutingMode, 'tiered');

  const valid = validateSuperMasterPolicyInput({ modelRoutingMode: 'host_default' });
  assert.equal(valid.ok, true);
  assert.equal(valid.policy.modelRoutingMode, 'host_default');

  const invalid = validateSuperMasterPolicyInput({ modelRoutingMode: 'unknown_mode' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_MODEL_ROUTING_MODE');

  const prompt = buildSuperMasterSystemPrompt(valid.policy, '');
  assert.ok(prompt.length <= 6800, `SuperMasterSystemPrompt exceeded budget: ${prompt.length}`);
});

test('Stage 2 end-to-end: workOrders, singleton followup, and ask_agents route tiered models on live hosts (#1462)', async () => {
  const { wakeWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
  const { handleSuperMasterAsk } = require('../src/functions/superMaster');
  const { handleCreateWorkOrder } = require('../src/functions/workOrders');
  const { resetStoreForTest } = require('../src/lib/store');
  const { buildSessionCookie, signSessionToken, sha256Hex } = require('../src/lib/auth');

  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'host-live', displayName: 'Live Host', adapterType: 'copilot-cli', allowedMembers: ['*'], tokenHash: `sha256:${sha256Hex('stage2-host-token')}` });
  await store.upsertHost({
    hostId: 'host-live',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: {
      sdkAvailable: true,
      readonlyCapable: true,
      canCreatePr: true,
      toolchains: { node: '22.0', git: '2.47', gh: 'auth:owner' },
      ghPrOwners: ['owner'],
    },
    capabilities: { readonlyAsk: true },
    modelsSource: 'live',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon'],
    workspaceTree: [{
      workspaceId: 'ws_repo',
      title: 'repo',
      path: 'C:/repo',
      git: { repo: 'owner/repo', remoteHost: 'github.com', branch: 'main', commit: 'abc1234', pushHealth: 'ok', canGitPush: true, canCreatePr: true },
      sessions: [],
    }],
  });
  const sm = await store.createSession({
    sessionId: 'sm_stage2_1',
    memberId: 'owner',
    hostId: 'host-live',
    title: 'Chief',
    isSuperMaster: true,
  });

  // 1. Singleton followup wake injects live high-risk tier model (gpt-6.3-astra) and blocks unentitled explicit_lock.
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const wo = await store.createWorkOrder(sm.sessionId, {
    roomId: sm.sessionId,
    workOrderId: 'wo_s2_fu',
    title: 'Stage 2 singleton wake test',
    status: 'completed',
    verificationStatus: 'verified',
    sourceSessionId: sm.sessionId,
    superMasterSessionId: sm.sessionId,
    createdAt: pastIso,
    updatedAt: pastIso,
    followupHook: {
      followupId: 'fu_s2_1',
      ownerSuperMasterSessionId: sm.sessionId,
      ownerMemberId: 'owner',
      status: FOLLOWUP_STATUSES.WAKE_PENDING,
      precondition: { kind: 'pr_merged', repo: 'owner/repo', prNumber: 42 },
      preconditionSatisfied: true,
      nextGoal: 'verify deploy',
      registeredAt: pastIso,
      triggeredAt: pastIso,
      updatedAt: pastIso,
      wakeTrigger: 'pr_merged',
      wakeEventKey: 'ev_s2_1',
      wakeAttempts: 0,
      wakeLeaseSeq: 0,
      wakeLeaseUntil: 0,
      riskClass: 'high',
    },
  });
  let singletonEnvelope = null;
  await wakeWorkOrderFollowup({
    store,
    order: wo,
    nowMs: Date.now(),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: {}, member: { memberId: 'owner', role: 'owner' } }),
    dispatch: async (_s, _h, env) => { singletonEnvelope = env; return { ok: true, delivered: true }; },
  });
  assert.equal(singletonEnvelope?.payload?.model, 'gpt-6.3-astra');
  assert.equal(singletonEnvelope?.payload?.autoWakeModelRouting?.code, 'OK');

  // Explicit lock to an unentitled model on singleton wake must NOT silently fall back.
  let lockedDispatched = false;
  const woLocked = await store.createWorkOrder(sm.sessionId, {
    roomId: sm.sessionId,
    workOrderId: 'wo_s2_fu_locked',
    title: 'Locked singleton wake',
    status: 'completed',
    verificationStatus: 'verified',
    sourceSessionId: sm.sessionId,
    superMasterSessionId: sm.sessionId,
    createdAt: pastIso,
    updatedAt: pastIso,
    followupHook: {
      followupId: 'fu_s2_locked',
      ownerSuperMasterSessionId: sm.sessionId,
      ownerMemberId: 'owner',
      status: FOLLOWUP_STATUSES.WAKE_PENDING,
      precondition: { kind: 'verified' },
      preconditionSatisfied: true,
      nextGoal: 'noop',
      registeredAt: pastIso,
      triggeredAt: pastIso,
      updatedAt: pastIso,
      wakeTrigger: 'verified',
      wakeEventKey: 'ev_s2_locked',
      wakeAttempts: 0,
      wakeLeaseSeq: 0,
      wakeLeaseUntil: 0,
      riskClass: 'high',
    },
  });
  await wakeWorkOrderFollowup({
    store,
    order: woLocked,
    nowMs: Date.now(),
    authorizeRunner: async () => true,
    buildRunnerContext: async () => ({ policy: { lockedAutoWakeModel: 'nonexistent-locked-model' }, member: { memberId: 'owner', role: 'owner' } }),
    dispatch: async () => { lockedDispatched = true; return { ok: true, delivered: true }; },
  });
  assert.equal(lockedDispatched, false, 'singleton wake must block on unentitled explicit lock');

  // 2. End-to-end workOrders + ask_agents tier routing with live PubSub capture.
  const sentEnvelopes = [];
  const prevPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevHostToken = process.env.HUB_HOST_TOKEN;
  const origFetch = globalThis.fetch;
  resetStoreForTest(store);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit-test.webpubsub.azure.com;AccessKey=unit-test-secret-key;Version=1.0;';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', displayName: 'Owner', role: 'owner' }]);
  process.env.HUB_SESSION_SECRET = 'stage2-test-secret-0123456789abcdef';
  process.env.HUB_HOST_TOKEN = 'stage2-host-token';
  const smSourceMsg = await store.appendMessage(sm.sessionId, {
    messageId: 'm_sm_src_1462', role: 'user', senderType: 'member', senderId: 'owner', content: 'dispatch work',
  });
  globalThis.fetch = async (_url, init) => {
    try { sentEnvelopes.push(JSON.parse(String(init?.body || '{}'))); } catch {}
    return { ok: true, status: 202, text: async () => '' };
  };
  try {
    const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const makeAuthedReq = (body, params = {}) => ({
      headers: { get: (k) => (String(k).toLowerCase() === 'cookie' ? cookie : '') },
      params,
      json: async () => body,
    });
    const makeChiefHostReq = (body, params = {}) => ({
      headers: {
        get: (k) => {
          const lk = String(k).toLowerCase();
          if (lk === 'x-hub-host-token') return 'stage2-host-token';
          if (lk === 'x-hub-host-id') return 'host-live';
          return '';
        },
      },
      params,
      json: async () => body,
    });

    // 2a. dispatch_task: pure docs -> light (gemini-4-neon), refactor -> strong (gpt-6.3-astra), candidateHostIds + explicit modelOverride -> override wins
    const docsRes = await handleCreateWorkOrder(makeAuthedReq({
      targetHostId: 'host-live',
      projectRepo: 'owner/repo',
      title: '纯文档 typo 微调',
      prompt: '纯文档文案微调，仅改 README 错别字',
      acceptanceCriteria: ['README typo fixed'],
      independentTask: true,
    }, { sessionId: sm.sessionId }));
    assert.equal(docsRes.status, 201);
    assert.equal(docsRes.jsonBody.workOrder.configSnapshot.nodes['host-live'].model, 'gemini-4-neon');
    assert.equal(docsRes.jsonBody.workOrder.configSnapshot.modelRouting.tier, 'light');

    const refactorRes = await handleCreateWorkOrder(makeAuthedReq({
      targetHostId: 'host-live',
      projectRepo: 'owner/repo',
      taskType: 'refactor',
      title: '核心架构重构',
      prompt: '重构调度核心架构并消除循环依赖',
      acceptanceCriteria: ['zero circular deps and tests pass'],
      independentTask: true,
    }, { sessionId: sm.sessionId }));
    assert.equal(refactorRes.status, 201);
    assert.equal(refactorRes.jsonBody.workOrder.configSnapshot.nodes['host-live'].model, 'gpt-6.3-astra');
    assert.equal(refactorRes.jsonBody.workOrder.configSnapshot.modelRouting.tier, 'strong');

    const candidateOverrideRes = await handleCreateWorkOrder(makeChiefHostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: smSourceMsg.messageId,
      candidateHostIds: ['host-live'],
      projectRepo: 'owner/repo',
      taskType: 'implementation',
      title: 'Candidate override impl',
      prompt: 'Implement feature with explicit model override',
      modelOverride: 'gemini-4-neon',
      acceptanceCriteria: ['feature works and passes tests'],
      independentTask: true,
    }, { sessionId: sm.sessionId }));
    assert.equal(candidateOverrideRes.status, 201);
    assert.equal(candidateOverrideRes.jsonBody.workOrder.configSnapshot.nodes['host-live'].model, 'gemini-4-neon');
    assert.equal(candidateOverrideRes.jsonBody.workOrder.configSnapshot.modelRouting.source, 'explicit_override');

    const candidateAutoRes = await handleCreateWorkOrder(makeChiefHostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: smSourceMsg.messageId,
      candidateHostIds: ['host-live'],
      projectRepo: 'owner/repo',
      taskType: 'implementation',
      title: 'Candidate standard impl',
      prompt: 'Add standard API endpoint with tests',
      acceptanceCriteria: ['endpoint passes tests'],
      independentTask: true,
    }, { sessionId: sm.sessionId }));
    assert.equal(candidateAutoRes.status, 201);
    assert.equal(candidateAutoRes.jsonBody.workOrder.configSnapshot.nodes['host-live'].model, 'gpt-6.2-sol');
    assert.equal(candidateAutoRes.jsonBody.workOrder.configSnapshot.modelRouting.tier, 'standard');

    // 2b. ask_agents: lookup -> light (gemini-4-neon), analysis -> standard (gpt-6.2-sol), host_default policy -> undefined
    sentEnvelopes.length = 0;
    const lookupRes = await handleSuperMasterAsk(makeChiefHostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: smSourceMsg.messageId,
      targets: ['host-live'],
      question: '在线吗？',
      async: true,
      timeoutMs: 15000,
    }));
    assert.equal(lookupRes.status, 200);
    assert.equal(sentEnvelopes.at(-1)?.payload?.model, 'gemini-4-neon');
    assert.equal(sentEnvelopes.at(-1)?.payload?.modelRouting?.tier, 'light');

    const analysisRes = await handleSuperMasterAsk(makeChiefHostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: smSourceMsg.messageId,
      targets: ['host-live'],
      question: '排查 api/src 日志报错的根因',
      async: true,
      timeoutMs: 15000,
    }));
    assert.equal(analysisRes.status, 200);
    assert.equal(sentEnvelopes.at(-1)?.payload?.model, 'gpt-6.2-sol');
    assert.equal(sentEnvelopes.at(-1)?.payload?.modelRouting?.tier, 'standard');

    await store.saveSuperMasterPolicy('owner', { modelRoutingMode: 'host_default' });
    const hostDefRes = await handleSuperMasterAsk(makeChiefHostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: smSourceMsg.messageId,
      targets: ['host-live'],
      question: '排查 api/src 日志报错的根因',
      async: true,
      timeoutMs: 15000,
    }));
    assert.equal(hostDefRes.status, 200);
    assert.equal(sentEnvelopes.at(-1)?.payload?.model, undefined);
  } finally {
    globalThis.fetch = origFetch;
    if (prevPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevPubSub;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevHostToken === undefined) delete process.env.HUB_HOST_TOKEN;
    else process.env.HUB_HOST_TOKEN = prevHostToken;
    resetStoreForTest(null);
  }
});

test('Stage 2 Critic regressions: queued candidateHostIds keeps modelOverride, singleton wake blocks high-risk downgrade, wakeLeadTriage strips policy, and PUT policy preserves modelRoutingMode (#1462)', async () => {
  const { wakeWorkOrderFollowup } = require('../src/lib/workOrderFollowup');
  const { wakeLeadTriage, LEAD_TRIAGE } = require('../src/lib/leadTriage');
  const { handleSuperMasterPolicyPut } = require('../src/functions/superMaster');
  const { handleCreateWorkOrder, promoteQueuedBlockedWorkOrder } = require('../src/functions/workOrders');
  const { resetStoreForTest } = require('../src/lib/store');
  const { buildSessionCookie, signSessionToken, sha256Hex } = require('../src/lib/auth');

  const store = new MemoryStore();
  await store.saveAgentNode({ agentId: 'host-q', displayName: 'Queued Host', adapterType: 'copilot-cli', allowedMembers: ['*'], tokenHash: `sha256:${sha256Hex('tok-q')}` });
  await store.upsertHost({
    hostId: 'host-q',
    adapterType: 'copilot-cli',
    online: true,
    busy: true,
    activeTurnsCount: 8,
    maxConcurrentTurns: 1,
    controlPlane: {
      sdkAvailable: true,
      readonlyCapable: true,
      canCreatePr: true,
      toolchains: { node: '22.0', git: '2.47', gh: 'auth:owner' },
      ghPrOwners: ['owner'],
    },
    modelsSource: 'live',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon'],
    workspaceTree: [{
      workspaceId: 'ws_q',
      title: 'repo',
      path: 'C:/repo',
      git: { repo: 'owner/repo', remoteHost: 'github.com', branch: 'main', commit: 'abc1234', pushHealth: 'ok', canGitPush: true, canCreatePr: true },
      sessions: [],
    }],
  });
  await store.saveAgentNode({ agentId: 'host-light', displayName: 'Light Host', adapterType: 'copilot-cli', allowedMembers: ['*'] });
  await store.upsertHost({
    hostId: 'host-light',
    adapterType: 'copilot-cli',
    online: true,
    controlPlane: { sdkAvailable: true },
    modelsSource: 'live',
    models: ['gemini-4-neon'],
  });

  const sm = await store.createSession({
    sessionId: 'sm_reg_1462',
    memberId: 'owner',
    hostId: 'host-q',
    title: 'Chief',
    isSuperMaster: true,
  });
  const smLight = await store.createSession({
    sessionId: 'sm_light_1462',
    memberId: 'owner',
    hostId: 'host-light',
    title: 'Chief Light',
    isSuperMaster: true,
  });
  const srcMsg = await store.appendMessage(sm.sessionId, {
    messageId: 'm_reg_src', role: 'user', senderType: 'member', senderId: 'owner', content: 'run queued order',
  });

  const prevPubSub = process.env.WEB_PUBSUB_CONNECTION_STRING;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const origFetch = globalThis.fetch;
  resetStoreForTest(store);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://unit-test.webpubsub.azure.com;AccessKey=unit-test-secret-key;Version=1.0;';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', displayName: 'Owner', role: 'owner' }]);
  process.env.HUB_SESSION_SECRET = 'stage2-reg-secret-0123456789abcdef';
  globalThis.fetch = async () => ({ ok: true, status: 202, text: async () => '' });
  try {
    // P1-1: candidateHostIds + singular modelOverride enters queued_blocked via unmet dependency, then preserves explicit_override on dequeue.
    const prereqIso = new Date().toISOString();
    const prereqOrder = await store.createWorkOrder(sm.sessionId, {
      roomId: sm.sessionId,
      workOrderId: 'wo_prereq_1462',
      title: 'Prereq order',
      status: 'running',
      verificationStatus: 'pending',
      createdAt: prereqIso,
      updatedAt: prereqIso,
    });
    const hostReq = (body, params = {}) => ({
      headers: {
        get: (k) => {
          const lk = String(k).toLowerCase();
          if (lk === 'x-hub-host-token') return 'tok-q';
          if (lk === 'x-hub-host-id') return 'host-q';
          return '';
        },
      },
      params,
      json: async () => body,
    });
    const queuedRes = await handleCreateWorkOrder(hostReq({
      superMasterSessionId: sm.sessionId,
      sourceMessageId: srcMsg.messageId,
      candidateHostIds: ['host-q'],
      projectRepo: 'owner/repo',
      taskType: 'implementation',
      title: 'Queued candidate override',
      prompt: 'Implement queued feature with explicit override',
      modelOverride: 'gemini-4-neon',
      dependsOn: [{ kind: 'terminal', workOrderId: prereqOrder.workOrderId }],
      acceptanceCriteria: ['works after dequeue'],
      independentTask: true,
    }, { sessionId: sm.sessionId }));
    assert.equal(queuedRes.status, 201);
    assert.equal(queuedRes.jsonBody.workOrder.status, 'queued_blocked');
    assert.equal(queuedRes.jsonBody.workOrder.queuedDispatchSpec.modelOverride, 'gemini-4-neon');

    await store.mutateWorkOrder(sm.sessionId, prereqOrder.workOrderId, () => ({ patch: { status: 'completed', updatedAt: new Date().toISOString() } }));
    const promoted = await promoteQueuedBlockedWorkOrder(store, sm.sessionId, queuedRes.jsonBody.workOrder.workOrderId, { nowMs: Date.now() });
    assert.equal(promoted.changed, true);
    assert.equal(promoted.workOrder.configSnapshot.nodes['host-q'].model, 'gemini-4-neon');
    assert.equal(promoted.workOrder.configSnapshot.modelRouting.source, 'explicit_override');

    // P1-2: singleton high-risk auto-wake blocks when live host has no strong models (HIGH_RISK_MODEL_UNENTITLED_NO_DOWNGRADE).
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const woNoStrong = await store.createWorkOrder(smLight.sessionId, {
      roomId: smLight.sessionId,
      workOrderId: 'wo_no_strong',
      title: 'High risk wake on light-only host',
      status: 'completed',
      verificationStatus: 'verified',
      sourceSessionId: smLight.sessionId,
      superMasterSessionId: smLight.sessionId,
      createdAt: pastIso,
      updatedAt: pastIso,
      followupHook: {
        followupId: 'fu_no_strong',
        ownerSuperMasterSessionId: smLight.sessionId,
        ownerMemberId: 'owner',
        status: FOLLOWUP_STATUSES.WAKE_PENDING,
        precondition: { kind: 'pr_merged', repo: 'owner/repo', prNumber: 99 },
        preconditionSatisfied: true,
        nextGoal: 'verify release',
        registeredAt: pastIso,
        triggeredAt: pastIso,
        updatedAt: pastIso,
        wakeTrigger: 'pr_merged',
        wakeEventKey: 'ev_no_strong',
        wakeAttempts: 0,
        wakeLeaseSeq: 0,
        wakeLeaseUntil: 0,
        riskClass: 'high',
      },
    });
    let downgradedDispatched = false;
    await wakeWorkOrderFollowup({
      store,
      order: woNoStrong,
      nowMs: Date.now(),
      authorizeRunner: async () => true,
      buildRunnerContext: async () => ({ policy: {}, member: { memberId: 'owner', role: 'owner' } }),
      dispatch: async () => { downgradedDispatched = true; return { ok: true, delivered: true }; },
    });
    assert.equal(downgradedDispatched, false, 'singleton high-risk wake must block on HIGH_RISK_MODEL_UNENTITLED_NO_DOWNGRADE');

    // P1-3: wakeLeadTriage routes model & modelRouting and NEVER leaks policy into TURN_START payload.
    const triageOrder = await store.createWorkOrder(sm.sessionId, {
      roomId: sm.sessionId,
      workOrderId: 'wo_triage_1462',
      title: 'Triage order',
      status: 'failed',
      triageState: LEAD_TRIAGE,
      verificationStatus: LEAD_TRIAGE,
      verificationAttempts: 1,
      triageReason: 'worker failed tests',
      triageAttempts: 1,
      triageSessionId: 'sm_triage_1462',
      triageTurnId: 't_triage_1462',
      lastTriagedAt: new Date().toISOString(),
      sourceSessionId: sm.sessionId,
      dispatchedBySuperMasterSessionId: sm.sessionId,
      ownerKind: 'super_master',
      createdAt: pastIso,
      updatedAt: pastIso,
    });
    let triageEnv = null;
    await wakeLeadTriage({
      store,
      order: triageOrder,
      authorizeRunner: async () => true,
      buildRunnerContext: async () => ({
        member: { memberId: 'owner', role: 'owner' },
        policy: { modelRoutingMode: 'tiered', customGuards: ['secret-guard'], capabilityPacks: [{ repo: 'org/priv' }] },
        superMasterSystemPrompt: 'triage prompt',
        recoveryCandidates: [],
      }),
      dispatch: async (_s, _h, env) => { triageEnv = env; return { ok: true, delivered: true }; },
    });
    assert.ok(triageEnv, 'wakeLeadTriage should dispatch TURN_START');
    assert.equal(triageEnv.payload.model, 'gpt-6.3-astra');
    assert.equal(triageEnv.payload.modelRouting.tier, 'strong');
    assert.equal(Object.hasOwn(triageEnv.payload, 'policy'), false, 'TURN_START payload must NOT leak global policy object');

    // P2-1: PUT /api/super-master/policy without modelRoutingMode preserves previously saved host_default rollback switch.
    const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const putPolicy = (body) => handleSuperMasterPolicyPut({
      headers: { get: (k) => (String(k).toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => body,
    });
    const setRollback = await putPolicy({ modelRoutingMode: 'host_default', reasoningEffort: 'high' });
    assert.equal(setRollback.status, 200);
    assert.equal(setRollback.jsonBody.policy.modelRoutingMode, 'host_default');

    const unrelatedWebSave = await putPolicy({ reasoningEffort: 'adaptive', parallelVerification: true });
    assert.equal(unrelatedWebSave.status, 200);
    assert.equal(unrelatedWebSave.jsonBody.policy.modelRoutingMode, 'host_default');
  } finally {
    globalThis.fetch = origFetch;
    if (prevPubSub === undefined) delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    else process.env.WEB_PUBSUB_CONNECTION_STRING = prevPubSub;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    resetStoreForTest(null);
  }
});
