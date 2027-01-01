'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const {
  DIRECT_PHASE_PROFILES,
  JOURNAL_WARNING_BYTES,
  isSessionBoundToStackChan,
  normalizeJournalBytes,
  evaluateDirectPhaseRolloverRecommendation,
  rolloverDirectSession,
} = require('../src/lib/directPhase');
const { buildSessionCompactionStatePatch } = require('../src/lib/compactionDecide');
const { createDirectTurnSubmitter } = require('../src/lib/sessionDirectTurn');

test('direct turn.start forwards only the stored phase profile for typed turns', async () => {
  const store = new MemoryStore();
  const member = { memberId: 'owner', role: 'owner' };
  const submit = createDirectTurnSubmitter({});
  for (const phaseProfile of ['stackchan', '']) {
    const session = await store.createSession({
      sessionId: phaseProfile || 'ordinary', memberId: member.memberId, kind: 'direct', hostId: 'host', phaseProfile,
    });
    let turn;
    const result = await submit({
      store, session, member, hostMap: new Map(), nodeMap: new Map(), body: { phaseProfile: 'stackchan' },
      prompt: 'status', attachments: [], executionMode: 'readonly', deliveryMode: 'normal',
      memberPayload: member, options: {}, messageIdentity: {},
      dispatchPreparedTurn: async (_store, _host, envelope) => { turn = envelope; return { sent: true }; },
    });
    assert.equal(result.status, 202);
    assert.equal(turn.type, 'turn.start');
    assert.equal(turn.payload.phaseProfile, phaseProfile || undefined);
    assert.equal(turn.payload.prompt, 'status');
    assert.equal(result.jsonBody.message.content, 'status');
  }
});

test('normalizeJournalBytes accepts non-negative integers and rejects invalid values', () => {
  assert.equal(normalizeJournalBytes(0), 0);
  assert.equal(normalizeJournalBytes(JOURNAL_WARNING_BYTES), 262144000);
  assert.equal(normalizeJournalBytes(123.9), 123);
  assert.equal(normalizeJournalBytes(-1), null);
  assert.equal(normalizeJournalBytes(''), null);
  assert.equal(normalizeJournalBytes(null), null);
  assert.equal(normalizeJournalBytes(NaN), null);
});

test('rolloverDirectSession creates a clean successor phase, archives predecessor, migrates favorite, and blocks archived sends', async () => {
  const store = new MemoryStore();
  const member = { memberId: 'owner-1', displayName: 'Owner', role: 'owner', workspaceKey: 'owner-1' };
  const phase1 = await store.createSession({
    sessionId: 's_direct_p1',
    memberId: member.memberId,
    kind: 'direct',
    hostId: 'home-copilot',
    agentType: 'copilot',
    workspaceId: 'ws-1',
    workspaceTitle: 'My Repo',
    workspacePath: '/repo',
    dshSessionId: 'native-old-uuid',
    title: 'Trinity Alpha',
    preferredModel: 'gpt-5.4',
  });
  await store.updateSession(phase1.sessionId, { journalBytes: 220 * 1024 * 1024, titleCustom: true });
  await store.saveSessionFavorites(member.memberId, 0, [
    { key: JSON.stringify([phase1.sessionId]), sessionId: phase1.sessionId },
  ]);

  const freshPhase1 = await store.getSession(phase1.sessionId);
  const result = await rolloverDirectSession(store, freshPhase1, member, { reason: 'journal_size' });

  assert.ok(result.session.sessionId);
  assert.notEqual(result.session.sessionId, phase1.sessionId);
  assert.equal(result.session.previousSessionId, phase1.sessionId);
  assert.equal(result.session.phaseNumber, 2);
  assert.equal(result.session.phaseRootSessionId, phase1.sessionId);
  assert.equal(result.session.dshSessionId, '');
  assert.equal(result.session.title, 'Trinity Alpha');
  assert.equal(result.session.titleCustom, true);
  assert.equal(result.session.preferredModel, 'gpt-5.4');
  assert.equal(result.message.role, 'system');
  assert.equal(result.message.resetMeta.previousSessionId, phase1.sessionId);

  const archived = await store.getSession(phase1.sessionId);
  assert.ok(archived.archivedAt);
  assert.equal(archived.nextSessionId, result.session.sessionId);

  // Favorite migrated seamlessly to successor phase
  const favs = await store.getSessionFavorites(member.memberId);
  assert.equal(favs.refs.length, 1);
  assert.equal(favs.refs[0].sessionId, result.session.sessionId);

  // Submitting a turn to archived direct phase is rejected with 409 DIRECT_PHASE_ARCHIVED
  const submitDirectTurn = createDirectTurnSubmitter({ submitTurnForMember: async () => ({ status: 202, jsonBody: {} }) });
  const rejected = await submitDirectTurn({
    store, session: archived, member, hostMap: new Map(), nodeMap: new Map(),
    body: {}, prompt: 'hello', attachments: [], pageContext: null,
    executionMode: 'autopilot', deliveryMode: 'normal', memberPayload: {}, options: {}, messageIdentity: {},
    dispatchPreparedTurn: async () => ({ sent: false }),
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.jsonBody.code, 'DIRECT_PHASE_ARCHIVED');
  assert.equal(rejected.jsonBody.nextSessionId, result.session.sessionId);
});

test('rolloverDirectSession rejects when host reports session active or queued turns exist', async () => {
  const store = new MemoryStore();
  const member = { memberId: 'owner-1', role: 'owner' };
  const active = await store.createSession({
    sessionId: 's_direct_busy',
    memberId: member.memberId,
    kind: 'direct',
    hostId: 'home-copilot',
    agentType: 'copilot',
  });
  await assert.rejects(
    () => rolloverDirectSession(store, active, member, { host: { activeSessionIds: ['s_direct_busy'] } }),
    (err) => err && err.status === 409 && err.code === 'DIRECT_SESSION_BUSY',
  );

  await store.updateSession(active.sessionId, { queuedTurns: [{ id: 'q1', prompt: 'queued' }] });
  const withQueue = await store.getSession(active.sessionId);
  await assert.rejects(
    () => rolloverDirectSession(store, withQueue, member),
    (err) => err && err.status === 409 && err.code === 'DIRECT_SESSION_BUSY',
  );
});

test('evaluateDirectPhaseRolloverRecommendation mirrors canonical journalBytes and TTFT criteria', () => {
  const baseSession = { sessionId: 's_1', kind: 'direct', journalBytes: 1000 };
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, []), null);
  assert.equal(evaluateDirectPhaseRolloverRecommendation({ ...baseSession, kind: 'room', journalBytes: JOURNAL_WARNING_BYTES }, []), null);
  assert.equal(evaluateDirectPhaseRolloverRecommendation({ ...baseSession, archivedAt: '2026-01-01T00:00:00Z', journalBytes: JOURNAL_WARNING_BYTES }, []), null);

  const byJournal = evaluateDirectPhaseRolloverRecommendation({ ...baseSession, journalBytes: JOURNAL_WARNING_BYTES }, []);
  assert.equal(byJournal?.recommended, true);
  assert.equal(byJournal?.reason, 'journal_size');
  assert.equal(byJournal?.overJournal, true);

  // 2 slow turns (>= 45s) in last 5 assistant turns triggers slow_ttft; tool wait subtraction avoids false positive
  const toolWaitOnly = [
    { role: 'assistant', reasoningMeta: { ttftMs: 50_000, durationMs: 60_000 }, turnTelemetry: { latencyBreakdown: { toolWaitMs: 40_000 } } },
    { role: 'assistant', reasoningMeta: { ttftMs: 50_000, durationMs: 60_000 }, turnTelemetry: { latencyBreakdown: { toolWaitMs: 40_000 } } },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, toolWaitOnly), null);

  const slowMsgs = [
    { role: 'assistant', reasoningMeta: { ttftMs: 48_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 12_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 52_000 } },
  ];
  const byTtft = evaluateDirectPhaseRolloverRecommendation(baseSession, slowMsgs);
  assert.equal(byTtft?.recommended, true);
  assert.equal(byTtft?.reason, 'slow_ttft');
  assert.equal(byTtft?.ttftSlowCount, 2);
  assert.equal(byTtft?.maxTtftSec, 52);

  // Sliding-window TTFT edge cases (survives warm-cache hit, ages out after 4 fast turns, ignores prior phases & tool-heavy legacy turns, preserves null durationMs)
  const withWarmHit = [
    { role: 'assistant', reasoningMeta: { ttftMs: 10_000 } },
    { role: 'user', content: 'next' },
    { role: 'assistant', reasoningMeta: { ttftMs: 45_000 } },
    { role: 'assistant', status: 'failed', reasoningMeta: { ttftMs: 5_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 126_800 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 9_200 } },
  ];
  const warmRec = evaluateDirectPhaseRolloverRecommendation(baseSession, withWarmHit);
  assert.equal(warmRec?.overTtft, true);
  assert.equal(warmRec?.ttftSlowCount, 2);
  assert.equal(warmRec?.ttftWindow, 4);
  assert.equal(warmRec?.maxTtftSec, 127);

  const agedOut = [
    { role: 'assistant', reasoningMeta: { ttftMs: 120_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 118_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 8_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 7_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 6_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 9_000 } },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, agedOut), null);

  const crossPhase = [
    { role: 'assistant', _phaseSessionId: 's_prev', reasoningMeta: { ttftMs: 90_000 } },
    { role: 'assistant', _phaseSessionId: 's_1', reasoningMeta: { ttftMs: 55_000 } },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, crossPhase), null);

  const legacyPersistedToolHeavy = [
    {
      role: 'assistant',
      reasoningMeta: {
        ttftMs: 123_000,
        durationMs: 126_000,
        toolBreakdown: [{ tool: 'cordis_inspect', calls: 2, latency: { totalMs: 118_000, maxMs: 90_000 } }],
      },
    },
    {
      role: 'assistant',
      durationMs: 72_000,
      reasoningMeta: { ttftMs: 68_000 },
      toolEvents: [{ durationMs: 40_000 }, { durationMs: 22_000 }],
    },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, legacyPersistedToolHeavy), null);

  const genuineSlowWithNullDuration = [
    { role: 'assistant', reasoningMeta: { ttftMs: 52_000, durationMs: null }, turnTelemetry: { durationMs: null, latencyBreakdown: { toolWaitMs: 1000 } } },
    { role: 'assistant', reasoningMeta: { ttftMs: 48_000, durationMs: null }, turnTelemetry: { durationMs: null, latencyBreakdown: { toolWaitMs: 1000 } } },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(baseSession, genuineSlowWithNullDuration)?.overTtft, true);
});

test('scenario-specific direct phase profiles apply tighter thresholds for stackchan and message-count safety valve for direct', async () => {
  assert.equal(DIRECT_PHASE_PROFILES.stackchan.journalWarningBytes, 50 * 1024 * 1024);
  assert.equal(DIRECT_PHASE_PROFILES.stackchan.ttftWarningMs, 15_000);
  assert.equal(DIRECT_PHASE_PROFILES.stackchan.compactionThresholdRatio, 0.6);
  assert.equal(DIRECT_PHASE_PROFILES.stackchan.messageWarningCount, 80);

  // Direct profile does NOT trigger at stackchan thresholds (60MB / 18s TTFT / 65% context / 90 messages)
  const midSession = {
    sessionId: 's_mid',
    kind: 'direct',
    journalBytes: 60 * 1024 * 1024,
    messageCount: 90,
    preferredModel: 'gpt-5.4',
    compactionState: { storedUsageTokens: 130_000, contextWindow: 200_000, prevModel: 'gpt-5.4' },
  };
  const midMsgs = [
    { role: 'assistant', reasoningMeta: { ttftMs: 18_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 19_000 } },
  ];
  assert.equal(evaluateDirectPhaseRolloverRecommendation(midSession, midMsgs), null);

  // Same session under stackchan profile triggers across journal, ttft, compaction, and messageCount
  const scAll = evaluateDirectPhaseRolloverRecommendation(midSession, midMsgs, { profile: 'stackchan' });
  assert.equal(scAll?.recommended, true);
  assert.equal(scAll?.profile, 'stackchan');
  assert.equal(scAll?.overJournal, true);
  assert.equal(scAll?.overTtft, true);
  assert.equal(scAll?.overCompaction, true);
  assert.equal(scAll?.overMessages, true);
  assert.equal(scAll?.thresholds?.messageWarningCount, 80);

  // Message-count safety valve triggers on DSH fast-model StackChan sessions even with only a 20-message page
  const dshVoiceSession = { sessionId: 's_sc_dsh', kind: 'direct', phaseProfile: 'stackchan', messageCount: 80 };
  const page20 = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', reasoningMeta: { ttftMs: 3200 } }));
  const scByMsgs = evaluateDirectPhaseRolloverRecommendation(dshVoiceSession, page20);
  assert.equal(scByMsgs?.recommended, true);
  assert.equal(scByMsgs?.profile, 'stackchan');
  assert.equal(scByMsgs?.reason, 'message_count');
  assert.equal(scByMsgs?.overMessages, true);
  assert.equal(scByMsgs?.messageCount, 80);

  // Direct coding session also gets 400-message safety valve when journalBytes/compactionState are unavailable
  const dshCodingSession = { sessionId: 's_direct_dsh', kind: 'direct', messageCount: 400 };
  const directByMsgs = evaluateDirectPhaseRolloverRecommendation(dshCodingSession, page20);
  assert.equal(directByMsgs?.recommended, true);
  assert.equal(directByMsgs?.profile, 'direct');
  assert.equal(directByMsgs?.reason, 'message_count');

  // Persisted compactionState patch from host tokenUsage activates compaction_pressure on same-family turns
  const patch = buildSessionCompactionStatePatch(
    { sessionId: 's_tok', kind: 'direct', preferredModel: 'deepseek-official/deepseek-flash' },
    { effectiveModel: 'deepseek-official/deepseek-flash', turnTelemetry: { tokenUsage: { inputTokens: 82_000, contextLimit: 128_000 } } },
    { role: 'assistant', status: 'completed', effectiveModel: 'deepseek-official/deepseek-flash' },
  );
  assert.equal(patch?.storedUsageTokens, 82_000);
  assert.equal(patch?.contextWindow, 128_000);
  const scByCompaction = evaluateDirectPhaseRolloverRecommendation(
    { sessionId: 's_tok', kind: 'direct', phaseProfile: 'stackchan', preferredModel: 'deepseek-official/deepseek-flash', compactionState: patch },
    [],
  );
  assert.equal(scByCompaction?.recommended, true);
  assert.equal(scByCompaction?.reason, 'compaction_pressure');
  assert.equal(scByCompaction?.overCompaction, true);

  // rolloverDirectSession preserves phaseProfile across phases and clears compactionState/messageCount
  const store = new MemoryStore();
  const member = { memberId: 'owner-1', role: 'owner', workspaceKey: 'owner-1' };
  const p1 = await store.createSession({
    sessionId: 's_sc_p1',
    memberId: member.memberId,
    kind: 'direct',
    hostId: 'home-dell-7400-dsh',
    agentType: 'dsh',
    phaseProfile: 'stackchan',
  });
  await store.updateSession(p1.sessionId, { compactionState: patch, messageCount: 120 });
  const rolled = await rolloverDirectSession(store, await store.getSession(p1.sessionId), member, { reason: 'auto_message_count' });
  assert.equal(rolled.session.phaseProfile, 'stackchan');
  assert.equal(rolled.session.compactionState, undefined);
  assert.equal(rolled.session.journalBytes ?? 0, 0);

  // isSessionBoundToStackChan recognizes StackChan-bound sessions and ignores camera-only devices
  await store.saveDeviceRegistry(undefined, {
    devices: {
      'stackchan-dell-7400': {
        deviceId: 'stackchan-dell-7400',
        kind: 'stackchan',
        computeBinding: { hostId: 'home-dell-7400-dsh', sessionId: 's_bound_sc' },
      },
      'cam-1': {
        deviceId: 'cam-1',
        kind: 'camera',
        activeSession: { sessionId: 's_cam_only' },
      },
    },
  });
  assert.equal(await isSessionBoundToStackChan(store, 's_bound_sc'), true);
  assert.equal(await isSessionBoundToStackChan(store, 's_cam_only'), false);
  assert.equal(await isSessionBoundToStackChan(store, 's_unrelated'), false);

  // Finding 2 regression: once server-side authorizedGrant/desiredConfig detaches or rebinds StackChan away
  // from s_old, stale heartbeat activeSession/computeBinding (including offline sibling relays) MUST revert to false.
  const prevReg = await store.getDeviceRegistry();
  const savedUnbind = await store.saveDeviceRegistry(prevReg?.etag, {
    devices: {
      'stackchan-dell-7400': {
        deviceId: 'stackchan-dell-7400',
        kind: 'stackchan',
        activeSession: { sessionId: 's_old' },
        computeBinding: { hostId: 'home-dell-7400-dsh', sessionId: 's_old' },
        authorizedGrant: { memberId: 'owner-1', allowedHostId: 'home-dell-7400-dsh', allowedSessionId: '', createdSessionId: '' },
        desiredConfig: { computeBinding: { hostId: 'home-dell-7400-dsh', sessionId: '' } },
      },
      'stackchan-offline-sibling': {
        deviceId: 'stackchan-offline-sibling',
        kind: 'stackchan',
        activeSession: { sessionId: 's_old' },
        computeBinding: { hostId: 'home-dell-7400-dsh', sessionId: 's_old' },
        authorizedGrant: { memberId: 'owner-1', allowedHostId: 'home-dell-7400-dsh', allowedSessionId: 's_new', createdSessionId: '' },
        desiredConfig: { activeSession: { sessionId: 's_new' }, computeBinding: { hostId: 'home-dell-7400-dsh', sessionId: 's_new' } },
      },
    },
  });
  assert.equal(savedUnbind, true);
  assert.equal(await isSessionBoundToStackChan(store, 's_old'), false);
  assert.equal(await isSessionBoundToStackChan(store, 's_new'), true);

  // Finding 1 regression: Copilot-CLI sessionUsage.currentTokens (and legacy turnTelemetry.tokenUsage.contextPct
  // fallback) MUST take precedence over low uncached inputTokens so 85% occupancy triggers compaction_pressure.
  const copilotBodyWithSessionUsage = {
    effectiveModel: 'claude-sonnet-4',
    sessionUsage: { currentTokens: 170_000, tokenLimit: 200_000, inputTokens: 12_000, outputTokens: 400 },
    turnTelemetry: { tokenUsage: { inputTokens: 12_000, cachedInputTokens: 158_000, outputTokens: 400, contextLimit: 200_000, contextPct: 85 } },
  };
  const copilotPatch = buildSessionCompactionStatePatch(
    { sessionId: 's_cp_1', kind: 'direct', preferredModel: 'claude-sonnet-4' },
    copilotBodyWithSessionUsage,
    { role: 'assistant', status: 'completed', effectiveModel: 'claude-sonnet-4' },
  );
  assert.equal(copilotPatch?.storedUsageTokens, 170_000);
  assert.equal(copilotPatch?.contextWindow, 200_000);
  const cpDirectRec = evaluateDirectPhaseRolloverRecommendation(
    { sessionId: 's_cp_1', kind: 'direct', preferredModel: 'claude-sonnet-4', compactionState: copilotPatch },
    [],
  );
  assert.equal(cpDirectRec?.recommended, true);
  assert.equal(cpDirectRec?.reason, 'compaction_pressure');

  // Legacy adapter omitting sessionUsage still derives 85% occupancy from contextPct + contextLimit
  const legacyPctPatch = buildSessionCompactionStatePatch(
    { sessionId: 's_cp_legacy', kind: 'direct', preferredModel: 'claude-sonnet-4' },
    {
      effectiveModel: 'claude-sonnet-4',
      turnTelemetry: { tokenUsage: { inputTokens: 12_000, cachedInputTokens: 158_000, contextLimit: 200_000, contextPct: 85 } },
    },
    { role: 'assistant', status: 'completed', effectiveModel: 'claude-sonnet-4' },
  );
  assert.equal(legacyPctPatch?.storedUsageTokens, 170_000);

  // Finding 4 regression: StackChan anti-thrash suspension preserves thrashPhase='suspended' while usage
  // stays above StackChan's 60% threshold (76,800 / 128,000), and only re-arms once it drops below 60%.
  const suspendedStackChanSession = {
    sessionId: 's_sc_thrash',
    kind: 'direct',
    phaseProfile: 'stackchan',
    preferredModel: 'deepseek-official/deepseek-flash',
    compactionState: {
      storedUsageTokens: 90_000,
      contextWindow: 128_000,
      prevModel: 'deepseek-official/deepseek-flash',
      thrashPhase: 'suspended',
      thrashSuspendedAtTokens: 90_000,
    },
  };
  const stillAbove60 = buildSessionCompactionStatePatch(
    suspendedStackChanSession,
    { effectiveModel: 'deepseek-official/deepseek-flash', turnTelemetry: { tokenUsage: { inputTokens: 85_000, contextLimit: 128_000 } } },
    { role: 'assistant', status: 'completed', effectiveModel: 'deepseek-official/deepseek-flash' },
  );
  assert.equal(stillAbove60?.thrashPhase, 'suspended');
  assert.equal(stillAbove60?.thrashSuspendedAtTokens, 90_000);
  assert.equal(
    evaluateDirectPhaseRolloverRecommendation({ ...suspendedStackChanSession, compactionState: stillAbove60 }, []),
    null,
  );

  const droppedBelow60 = buildSessionCompactionStatePatch(
    suspendedStackChanSession,
    { effectiveModel: 'deepseek-official/deepseek-flash', turnTelemetry: { tokenUsage: { inputTokens: 70_000, contextLimit: 128_000 } } },
    { role: 'assistant', status: 'completed', effectiveModel: 'deepseek-official/deepseek-flash' },
  );
  assert.equal(droppedBelow60?.thrashPhase, undefined);
});

test('unified backend SSOT phaseRolloverPolicy evaluates Chief, Project Lead, Direct, and StackChan identically and wires GET /messages (#1451)', async () => {
  const phasePolicy = require('../src/lib/phaseRolloverPolicy');
  const { createListMessagesHandler } = require('../src/lib/sessionMessageHelpers');

  // 1. Chief (Super Master) and Project Lead use the exact same SSOT evaluator as direct chat
  const chief = {
    sessionId: 's_chief_ssot',
    kind: 'direct',
    isSuperMaster: true,
    memberId: 'owner-1',
    hostId: 'home-copilot',
    messageCount: 449,
    journalBytes: 1024,
  };
  const projectLead = {
    sessionId: 's_proj_ssot',
    kind: 'direct',
    sessionRole: 'project_coordinator',
    projectId: 'proj_1',
    memberId: 'owner-1',
    hostId: 'home-copilot',
    preferredModel: 'claude-sonnet-4',
    compactionState: { storedUsageTokens: 170_000, contextWindow: 200_000, prevModel: 'claude-sonnet-4' },
  };
  const direct = {
    sessionId: 's_direct_ssot',
    kind: 'direct',
    memberId: 'owner-1',
    hostId: 'home-copilot',
    messageCount: 405,
  };

  const chiefRec = phasePolicy.evaluateSessionPhaseRolloverRecommendation(chief, []);
  assert.equal(chiefRec?.recommended, true);
  assert.equal(chiefRec?.sessionKind, 'super_master');
  assert.equal(chiefRec?.canStartNewSession, false);
  assert.equal(chiefRec?.reason, 'message_count');
  assert.equal(chiefRec?.messageCount, 449);
  assert.equal(chiefRec?.thresholds?.messageWarningCount, 400);

  const projRec = phasePolicy.evaluateSessionPhaseRolloverRecommendation(projectLead, []);
  assert.equal(projRec?.recommended, true);
  assert.equal(projRec?.sessionKind, 'project_coordinator');
  assert.equal(projRec?.canStartNewSession, false);
  assert.equal(projRec?.reason, 'compaction_pressure');
  assert.equal(projRec?.overCompaction, true);
  assert.equal(projRec?.compactionPct, 85);

  const directRec = phasePolicy.evaluateSessionPhaseRolloverRecommendation(direct, []);
  assert.equal(directRec?.recommended, true);
  assert.equal(directRec?.sessionKind, 'direct');
  assert.equal(directRec?.canStartNewSession, true);

  // Archived, room, work-order execution, and verifier sessions are excluded
  assert.equal(phasePolicy.evaluateSessionPhaseRolloverRecommendation({ ...chief, archivedAt: '2026-12-31T00:00:00Z' }, []), null);
  assert.equal(phasePolicy.evaluateSessionPhaseRolloverRecommendation({ ...projectLead, rolloverTargetId: 's_next' }, []), null);
  assert.equal(phasePolicy.evaluateSessionPhaseRolloverRecommendation({ ...direct, kind: 'room' }, []), null);
  assert.equal(phasePolicy.evaluateSessionPhaseRolloverRecommendation({ ...direct, workOrderId: 'wo_1', workOrderRoomId: 'r_1' }, []), null);
  assert.equal(phasePolicy.evaluateSessionPhaseRolloverRecommendation({ ...direct, sessionRole: 'super_master_verifier' }, []), null);

  // 2. GET /api/sessions/{id}/messages emits canonical rolloverRecommendation for Chief & Project Lead too
  const auth = require('../src/lib/auth');
  const { getStore } = require('../src/lib/store');
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'phase-ssot-test-secret';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner-1', displayName: 'Owner', role: 'owner', pin: '1234' },
  ]);
  try {
    const store = getStore();
    await store.createSession(chief);
    await store.updateSession(chief.sessionId, { messageCount: 449 });
    await store.createSession(projectLead);
    await store.updateSession(projectLead.sessionId, { compactionState: projectLead.compactionState });

    const listHandler = createListMessagesHandler({
      reconcileRoomBatchTimeout: async () => null,
      computeRoomBusyMeta: () => ({}),
    });
    const cookie = auth.buildSessionCookie(auth.signSessionToken('owner-1'), { secure: false }).split(';')[0];
    const makeReq = (sid) => ({
      params: { sessionId: sid },
      url: `https://hub.example/api/sessions/${sid}/messages`,
      headers: { get: (k) => (String(k || '').toLowerCase() === 'cookie' ? cookie : '') },
    });

    const chiefRes = await listHandler(makeReq(chief.sessionId));
    assert.equal(chiefRes.status, 200);
    assert.equal(chiefRes.jsonBody.rolloverRecommendation?.recommended, true);
    assert.equal(chiefRes.jsonBody.rolloverRecommendation?.sessionKind, 'super_master');
    assert.equal(chiefRes.jsonBody.rolloverRecommendation?.reason, 'message_count');
    assert.equal(chiefRes.jsonBody.rolloverRecommendation?.canStartNewSession, false);

    const projRes = await listHandler(makeReq(projectLead.sessionId));
    assert.equal(projRes.status, 200);
    assert.equal(projRes.jsonBody.rolloverRecommendation?.recommended, true);
    assert.equal(projRes.jsonBody.rolloverRecommendation?.sessionKind, 'project_coordinator');
    assert.equal(projRes.jsonBody.rolloverRecommendation?.reason, 'compaction_pressure');
    assert.equal(projRes.jsonBody.rolloverRecommendation?.compactionPct, 85);

    // 3. P0 regression: handleDirectSessionRollover executes cleanly without ReferenceError on ROUTED_FOLLOWUP_ROLE
    const { handleDirectSessionRollover } = require('../src/lib/directPhase');
    const directToRoll = { ...direct, sessionId: 's_direct_http_rollover' };
    await store.createSession(directToRoll);
    const rolloverRes = await handleDirectSessionRollover({
      params: { sessionId: directToRoll.sessionId },
      url: `https://hub.example/api/sessions/${directToRoll.sessionId}/rollover`,
      headers: { get: (k) => (String(k || '').toLowerCase() === 'cookie' ? cookie : '') },
      json: async () => ({ reason: 'message_count' }),
    });
    assert.equal(rolloverRes.status, 201);
    assert.ok(rolloverRes.jsonBody.session?.sessionId);
    assert.equal(rolloverRes.jsonBody.session?.previousSessionId, directToRoll.sessionId);
  } finally {
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  }
});

