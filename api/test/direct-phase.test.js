'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/memoryStore');
const {
  JOURNAL_WARNING_BYTES,
  normalizeJournalBytes,
  evaluateDirectPhaseRolloverRecommendation,
  rolloverDirectSession,
} = require('../src/lib/directPhase');
const { createDirectTurnSubmitter } = require('../src/lib/sessionDirectTurn');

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
});
