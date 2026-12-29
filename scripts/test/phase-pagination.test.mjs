import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PhasePagination = require('../../web/phase-pagination.js');

const isProjectLead = (s) => Boolean(s && s.sessionRole === 'project_coordinator' && !s.isSuperMaster);
const isArchivedChatPhase = (s) => Boolean((s?.isSuperMaster || isProjectLead(s)) && (s.archivedAt || s.rolloverTargetId));

test('active Chief session paginates seamlessly across multiple phases (Phase 3 -> Phase 2 -> Phase 1)', async () => {
  const phase1 = { sessionId: 'p1', isSuperMaster: true, archivedAt: '2026-12-23T00:00:00Z', nextSessionId: 'p2' };
  const phase2 = { sessionId: 'p2', isSuperMaster: true, archivedAt: '2026-12-24T00:00:00Z', previousSessionId: 'p1', nextSessionId: 'p3' };
  const phase3 = { sessionId: 'p3', isSuperMaster: true, previousSessionId: 'p2' };
  const sessions = [phase1, phase2, phase3];

  const paging = { hasMore: true, nextBeforeCursor: 'p3-m2', loading: false, hasNewer: false, viewingOlder: false };
  const ctx = {
    activeSessionId: 'p3',
    activeSession: phase3,
    sessions,
    messages: [{ messageId: 'm2', seq: 2, role: 'user', content: 'Phase 3 latest' }],
    isProjectLead,
    isArchivedChatPhase,
  };

  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url.includes('/p3/messages') && url.includes('before=p3-m2')) {
      return {
        session: phase3,
        messages: [{ messageId: 'm1', seq: 1, role: 'system', content: 'Reset', resetMeta: { previousSessionId: 'p2' } }],
        hasMore: false,
        nextBeforeCursor: null,
      };
    }
    if (url.includes('/p2/messages') && !url.includes('before=')) {
      return {
        session: phase2,
        messages: [{ messageId: 'm2', seq: 50, role: 'assistant', content: 'Phase 2 tail' }],
        hasMore: true,
        nextBeforeCursor: 'p2-m50',
      };
    }
    if (url.includes('/p2/messages') && url.includes('before=p2-m50')) {
      return {
        session: phase2,
        messages: [{ messageId: 'm1', seq: 10, role: 'user', content: 'Phase 2 earlier' }],
        hasMore: false,
        nextBeforeCursor: null,
      };
    }
    if (url.includes('/p1/messages')) {
      return {
        session: phase1,
        messages: [{ messageId: 'm1', seq: 99, role: 'user', content: 'Phase 1 msg' }],
        hasMore: false,
        nextBeforeCursor: null,
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // Step 1: within Phase 3
  let plan = PhasePagination.getEarlierPagePlan(paging, ctx);
  assert.deepEqual(plan, { canLoad: true, isCrossPhase: false, targetSessionId: 'p3', beforeCursor: 'p3-m2', label: '加载更早消息' });
  const r1 = await PhasePagination.fetchEarlierPage(paging, ctx, api);
  PhasePagination.applyEarlierPageResult(paging, r1);
  assert.equal(r1.isCrossPhase, false);
  assert.equal(r1.phaseOrder, 0);

  // Step 2: Phase 3 exhausted -> offers cross-phase load into Phase 2
  plan = PhasePagination.getEarlierPagePlan(paging, ctx);
  assert.deepEqual(plan, { canLoad: true, isCrossPhase: true, targetSessionId: 'p2', beforeCursor: null, label: '加载上一阶段消息' });
  const r2 = await PhasePagination.fetchEarlierPage(paging, ctx, api);
  PhasePagination.applyEarlierPageResult(paging, r2);
  assert.equal(r2.isCrossPhase, true);
  assert.equal(r2.phaseOrder, -1);
  assert.equal(r2.messages[0]._phaseOrder, -1);
  assert.equal(r2.messages[0]._phaseSessionId, 'p2');
  assert.equal(paging.cursorSessionId, 'p2');

  // Step 3: paginate within Phase 2
  plan = PhasePagination.getEarlierPagePlan(paging, ctx);
  assert.deepEqual(plan, { canLoad: true, isCrossPhase: false, targetSessionId: 'p2', beforeCursor: 'p2-m50', label: '加载更早消息' });
  const r3 = await PhasePagination.fetchEarlierPage(paging, ctx, api);
  PhasePagination.applyEarlierPageResult(paging, r3);
  assert.equal(r3.isCrossPhase, false);
  assert.equal(r3.messages[0]._phaseOrder, -1);
  assert.equal(r3.messages[0]._phaseSessionId, 'p2');

  // Step 4: Phase 2 exhausted -> crosses into Phase 1
  plan = PhasePagination.getEarlierPagePlan(paging, ctx);
  assert.deepEqual(plan, { canLoad: true, isCrossPhase: true, targetSessionId: 'p1', beforeCursor: null, label: '加载上一阶段消息' });
  const r4 = await PhasePagination.fetchEarlierPage(paging, ctx, api);
  PhasePagination.applyEarlierPageResult(paging, r4);
  assert.equal(r4.phaseOrder, -2);
  assert.equal(r4.messages[0]._phaseOrder, -2);

  // Step 5: Phase 1 exhausted and no earlier phase -> stops cleanly
  plan = PhasePagination.getEarlierPagePlan(paging, ctx);
  assert.equal(plan.canLoad, false);
  assert.equal(calls.length, 4);

  // Phase ordering places Phase 1 (seq 99) before Phase 2 (seq 10, 50) before Phase 3 (seq 1, 2)
  const combined = [...ctx.messages, ...r1.messages, ...r2.messages, ...r3.messages, ...r4.messages];
  combined.sort((a, b) => PhasePagination.comparePhaseOrder(a, b) || (a.seq - b.seq));
  assert.deepEqual(combined.map((m) => m.content), [
    'Phase 1 msg',
    'Phase 2 earlier',
    'Phase 2 tail',
    'Reset',
    'Phase 3 latest',
  ]);
  assert.equal(PhasePagination.samePhaseScope(r2.messages[0], ctx.messages[0]), false);
});

test('skips empty intermediate phases and guards against cycles, archived views, ordinary chats, and out-of-scope Project Lead phases', async () => {
  // Empty intermediate phase skipped automatically
  const p1 = { sessionId: 'p1', isSuperMaster: true, archivedAt: '2026-12-23T00:00:00Z' };
  const p2Empty = { sessionId: 'p2', isSuperMaster: true, archivedAt: '2026-12-24T00:00:00Z', previousSessionId: 'p1' };
  const p3 = { sessionId: 'p3', isSuperMaster: true, previousSessionId: 'p2' };
  const paging = { hasMore: false, nextBeforeCursor: null };
  const ctx = { activeSessionId: 'p3', activeSession: p3, sessions: [p1, p2Empty, p3], messages: [], isProjectLead, isArchivedChatPhase };
  const res = await PhasePagination.fetchEarlierPage(paging, ctx, async (url) => (
    url.includes('/p2/') ? { session: p2Empty, messages: [], hasMore: false, nextBeforeCursor: null }
      : { session: p1, messages: [{ messageId: 'm1', seq: 1, role: 'user', content: 'from p1' }], hasMore: false, nextBeforeCursor: null }
  ));
  assert.equal(res.sessionId, 'p1');
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].content, 'from p1');

  // Cycle protection
  const cycA = { sessionId: 'cycA', isSuperMaster: true, previousSessionId: 'cycB' };
  const cycB = { sessionId: 'cycB', isSuperMaster: true, archivedAt: '2026-12-24T00:00:00Z', previousSessionId: 'cycA' };
  assert.equal(PhasePagination.resolvePreviousPhaseId('cycB', {
    activeSession: cycA,
    sessions: [cycA, cycB],
    paging: { loadedPhaseIds: new Set(['cycB']) },
    isProjectLead,
    isArchivedChatPhase,
  }), '');

  // Archived phase view does NOT cross-paginate (keeps single-phase search & nav bar semantics)
  assert.equal(PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
    activeSessionId: 'p2', activeSession: p2Empty, sessions: [p1, p2Empty, p3], isProjectLead, isArchivedChatPhase,
  }).canLoad, false);

  // Active direct chat WITH previousSessionId DOES support cross-phase pagination
  assert.deepEqual(
    PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
      activeSessionId: 'd1', activeSession: { sessionId: 'd1', kind: 'direct', previousSessionId: 'd0' }, sessions: [], isProjectLead, isArchivedChatPhase,
    }),
    { canLoad: true, isCrossPhase: true, targetSessionId: 'd0', beforeCursor: null, label: '加载上一阶段消息' },
  );

  // Ordinary direct chat WITHOUT previousSessionId does NOT cross-paginate
  assert.equal(PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
    activeSessionId: 'd1', activeSession: { sessionId: 'd1', kind: 'direct' }, sessions: [], isProjectLead, isArchivedChatPhase,
  }).canLoad, false);

  // Archived direct chat does NOT cross-paginate
  assert.equal(PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
    activeSessionId: 'd1', activeSession: { sessionId: 'd1', kind: 'direct', previousSessionId: 'd0', archivedAt: '2026-12-25T00:00:00Z' }, sessions: [], isProjectLead,
    isArchivedChatPhase: (s) => Boolean(s && s.kind !== 'room' && (s.archivedAt || s.rolloverTargetId)),
  }).canLoad, false);

  // Project Lead enforces projectPhaseInView scope check
  const plCurr = { sessionId: 'pl2', sessionRole: 'project_coordinator', projectId: 'proj-1', previousSessionId: 'pl-other' };
  assert.equal(PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
    activeSessionId: 'pl2',
    activeSession: plCurr,
    sessions: [plCurr],
    isProjectLead,
    isArchivedChatPhase,
    projectPhaseInView: () => false,
  }).canLoad, false);
});

test('web/index.html loads /phase-pagination.js cleanly before /app.js without manual ?v=', () => {
  const html = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const ppIdx = html.indexOf('<script src="/phase-pagination.js" defer></script>');
  const appIdx = html.indexOf('<script src="/app.js" defer></script>');
  assert.ok(ppIdx > 0, 'phase-pagination.js script tag missing');
  assert.ok(ppIdx < appIdx, 'phase-pagination.js must load before app.js');
});

test('orderDirectHistoryBySequence preserves cross-phase order and avoids stream TypeError', () => {
  const dhSrc = fs.readFileSync(new URL('../../web/direct-history.js', import.meta.url), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(dhSrc, ctx);
  const helpers = ctx.window.HubDirectHistory({
    confirmedNativeMessageIds: new WeakMap(),
    nativeAssistantPrompts: new WeakMap(),
    getMessageTimestampMs: (m) => Date.parse(m?.createdAt || '') || 0,
    isTurnTerminalMessage: () => true,
    normalizeAssistantTextForMatch: (t) => String(t || '').trim(),
    normalizeUserTextForMatch: (t) => String(t || '').trim(),
    sameDirectUserId: (a, b) => Boolean(a?.messageId && a.messageId === b?.messageId),
  });
  const rows = [
    { messageId: 'p2-1', role: 'user', seq: 1, createdAt: '2026-12-25T10:00:00Z', content: 'P2 Q1' },
    { messageId: 'p2-native', role: 'assistant', _nativeHistory: true, createdAt: '2026-12-25T10:00:05Z', content: 'P2 native' },
    { messageId: 'p2-2', role: 'assistant', seq: 2, createdAt: '2026-12-25T10:00:10Z', content: 'P2 A1' },
    // Earlier phase rows (no turnId on user row + seq restarting at 1 + older timestamps)
    { messageId: 'p1-1', role: 'user', seq: 1, _phaseOrder: -1, _phaseSessionId: 'pl1', createdAt: '2026-12-24T10:00:00Z', content: 'P1 Q1' },
    { messageId: 'p1-2', role: 'assistant', seq: 2, _phaseOrder: -1, _phaseSessionId: 'pl1', createdAt: '2026-12-24T10:00:05Z', content: 'P1 A1' },
    { messageId: 'p1-3', role: 'user', seq: 3, _phaseOrder: -1, _phaseSessionId: 'pl1', createdAt: '2026-12-24T09:59:00Z', content: 'P1 Q2 inverted' },
  ];
  const ordered = helpers.orderDirectHistoryBySequence(rows, undefined);
  assert.deepEqual(
    ordered.map((r) => r.messageId),
    ['p1-1', 'p1-2', 'p1-3', 'p2-1', 'p2-native', 'p2-2'],
  );

  // matchDirectAssistantMessage must not match across different phases
  const existing = [{ messageId: 'hub-a', role: 'assistant', content: 'Same reply', createdAt: '2026-12-25T10:00:00Z', _phaseSessionId: '' }];
  const candidate = { messageId: 'nat-a', role: 'assistant', _nativeHistory: true, content: 'Same reply', createdAt: '2026-12-25T10:00:01Z', _phaseSessionId: 'pl1' };
  assert.equal(helpers.matchDirectAssistantMessage(existing, candidate, existing, []).index, -1);
});

test('web/app.js scopes renderKey by _phaseSessionId and guards all earlier-phase pages', () => {
  const appSrc = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /row\.dataset\.renderKey \|\|= `\$\{m\?\._phaseSessionId \|\| state\.activeSessionId\}:\$\{identity\}`/);
  assert.match(appSrc, /const isEarlierPhase = pageResult\.phaseOrder < 0;/);
});

test('250MB journal warning threshold, formatting, and dismissal rules', () => {
  assert.equal(PhasePagination.JOURNAL_WARNING_BYTES, 250 * 1024 * 1024);
  assert.equal(PhasePagination.formatJournalSizeMb(220 * 1024 * 1024), '220');
  assert.equal(PhasePagination.formatJournalSizeMb(250 * 1024 * 1024), '250');

  const below = { sessionId: 's1', journalBytes: 249 * 1024 * 1024 };
  const above = { sessionId: 's2', journalBytes: 260 * 1024 * 1024 };
  assert.equal(PhasePagination.shouldShowJournalWarning(below), false);
  assert.equal(PhasePagination.shouldShowJournalWarning(above), true);
  assert.equal(PhasePagination.shouldShowJournalWarning(above, { isRoom: true }), false);
  assert.equal(PhasePagination.shouldShowJournalWarning(above, { isArchived: true }), false);
  assert.equal(PhasePagination.shouldShowJournalWarning(above, { isReadonly: true }), false);

  const dismissed = new Map([['s2', true]]);
  assert.equal(PhasePagination.shouldShowJournalWarning(above, { dismissedBySession: dismissed }), false);

  // resolveCurrentPhaseId resolves direct-chat active successor instead of Super Master
  const d1 = { sessionId: 'd1', kind: 'direct', archivedAt: '2026-12-24T00:00:00Z', nextSessionId: 'd2' };
  const d2 = { sessionId: 'd2', kind: 'direct', archivedAt: '2026-12-25T00:00:00Z', previousSessionId: 'd1', nextSessionId: 'd3', phaseRootSessionId: 'd1' };
  const d3 = { sessionId: 'd3', kind: 'direct', previousSessionId: 'd2', phaseRootSessionId: 'd1' };
  const isArchived = (s) => Boolean(s && s.kind !== 'room' && (s.archivedAt || s.rolloverTargetId));
  assert.equal(
    PhasePagination.resolveCurrentPhaseId(d1, [d1, d2, d3], {
      isProjectLead: () => false,
      isArchivedChatPhase: isArchived,
      sameProjectPhaseScope: () => false,
      getCurrentSuperMasterSession: () => ({ sessionId: 'sm-live' }),
    }),
    'd3',
  );
});

test('sliding-window slow TTFT (>= 45s in at least 2 of last 5 turns) survives warm-cache hits and ignores prior phases', () => {
  assert.equal(PhasePagination.TTFT_WARNING_MS, 45 * 1000);
  assert.equal(PhasePagination.TTFT_WARNING_WINDOW, 5);
  assert.equal(PhasePagination.TTFT_WARNING_MIN_SLOW, 2);

  const session = { sessionId: 's-cur', journalBytes: 40 * 1024 * 1024 };
  const singleSlow = [
    { role: 'assistant', reasoningMeta: { ttftMs: 12_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 60_000 } },
  ];
  assert.equal(PhasePagination.shouldShowJournalWarning(session, { messages: singleSlow }), false);

  // Two slow turns followed by a 9s warm-cache hit still trigger within the 5-turn window.
  const withWarmHit = [
    { role: 'assistant', reasoningMeta: { ttftMs: 10_000 } },
    { role: 'user', content: 'next' },
    { role: 'assistant', reasoningMeta: { ttftMs: 45_000 } },
    { role: 'assistant', status: 'failed', reasoningMeta: { ttftMs: 5_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 126_800 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 9_200 } },
  ];
  const reason = PhasePagination.getRolloverWarningReason(session, { messages: withWarmHit });
  assert.ok(reason);
  assert.equal(reason.overJournal, false);
  assert.equal(reason.overTtft, true);
  assert.equal(reason.ttftSlowCount, 2);
  assert.equal(reason.ttftWindow, 4);
  assert.equal(reason.maxTtftSec, 127);

  // Once 4 fast turns push the earlier slow turns out of the 5-turn window, warning clears.
  const agedOut = [
    { role: 'assistant', reasoningMeta: { ttftMs: 120_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 118_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 8_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 7_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 6_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 9_000 } },
  ];
  assert.equal(PhasePagination.shouldShowJournalWarning(session, { messages: agedOut }), false);

  // Earlier phase slow messages do not count toward the current phase window.
  const crossPhase = [
    { role: 'assistant', _phaseSessionId: 's-prev', reasoningMeta: { ttftMs: 90_000 } },
    { role: 'assistant', _phaseSessionId: 's-cur', reasoningMeta: { ttftMs: 55_000 } },
  ];
  assert.equal(PhasePagination.shouldShowJournalWarning(session, { messages: crossPhase }), false);

  // Legacy tool-heavy turns whose recorded ttftMs included tool/approval waits must not falsely trigger rollover
  // (covers real persisted reasoningMeta.toolBreakdown, toolEvents, and ledger turnTelemetry shapes).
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
  assert.equal(PhasePagination.shouldShowJournalWarning(session, { messages: legacyPersistedToolHeavy }), false);

  // Null durationMs must NOT coerce to 0 and mask genuinely slow TTFT turns.
  const genuineSlowWithNullDuration = [
    { role: 'assistant', reasoningMeta: { ttftMs: 52_000, durationMs: null }, turnTelemetry: { durationMs: null, latencyBreakdown: { toolWaitMs: 1000 } } },
    { role: 'assistant', reasoningMeta: { ttftMs: 48_000, durationMs: null }, turnTelemetry: { durationMs: null, latencyBreakdown: { toolWaitMs: 1000 } } },
  ];
  assert.equal(PhasePagination.shouldShowJournalWarning(session, { messages: genuineSlowWithNullDuration }), true);
});

test('matchesRedactedNativeText deduplicates secret-redacted native prompts and assistant replies', () => {
  const dhSrc = fs.readFileSync(new URL('../../web/direct-history.js', import.meta.url), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(dhSrc, ctx);
  const confirmed = new WeakMap();
  const nativePrompts = new WeakMap();
  const helpers = ctx.window.HubDirectHistory({
    confirmedNativeMessageIds: confirmed,
    nativeAssistantPrompts: nativePrompts,
    getMessageTimestampMs: (m) => Date.parse(m?.createdAt || '') || 0,
    isTurnTerminalMessage: () => true,
    normalizeAssistantTextForMatch: (t) => String(t || '').trim(),
    normalizeUserTextForMatch: (t) => String(t || '').trim(),
    sameDirectUserId: (a, b) => Boolean(a?.messageId && a.messageId === b?.messageId)
      || Boolean(a?._nativeHistory && confirmed.get(b)?.has(a.messageId))
      || Boolean(b?._nativeHistory && confirmed.get(a)?.has(b.messageId)),
  });

  const hubPromptText = '改 1 行配置 CONFIG_OTA_URL="<gw>/xiaozhi/ota/?token=<OTA_TOKEN>" 刷入一次';
  const nativePromptText = '改 1 行配置 CONFIG_OTA_URL="<gw>/xiaozhi/ota/?[REDACTED]" 刷入一次';
  assert.equal(helpers.matchesRedactedNativeText(hubPromptText, nativePromptText), true);
  assert.equal(helpers.matchesRedactedNativeText('a=1 b=secret1 c=secret2 end', 'a=1 b=[REDACTED] c=[REDACTED:API_KEY] end'), true);
  assert.equal(helpers.matchesRedactedNativeText('a=1 b=secret1 trailing extra', 'a=1 b=[REDACTED]', { allowPrefix: true }), true);
  assert.equal(helpers.matchesRedactedNativeText('unrelated message', '[REDACTED]'), false);
  assert.equal(helpers.matchesRedactedNativeText('unrelated message', '[REDACTED:API_KEY]'), false);
  assert.equal(helpers.matchesRedactedNativeText(hubPromptText, '不同的提示词 ?[REDACTED] 刷入一次'), false);

  // Deduplicates redacted native assistant reply paired via its matched user prompt
  const hubUser = { messageId: 'm_u1', turnId: 't1', role: 'user', content: hubPromptText, createdAt: '2026-12-27T10:34:49.000Z' };
  const nativeUser = { messageId: 'nat_u1', _nativeHistory: true, role: 'user', content: nativePromptText, createdAt: '2026-12-27T10:34:57.000Z' };
  confirmed.set(hubUser, new Set(['nat_u1']));
  const hubReply = { messageId: 'm_a1', turnId: 't1', role: 'assistant', content: 'URL: https://gw.example/?token=abc123 done', createdAt: '2026-12-27T10:46:02.000Z' };
  const nativeReply = { messageId: 'nat_a1', _nativeHistory: true, role: 'assistant', content: 'URL: https://gw.example/?[REDACTED] done', createdAt: '2026-12-27T10:45:58.000Z' };
  nativePrompts.set(nativeReply, nativeUser);
  const existing = [hubUser, hubReply];
  assert.equal(helpers.matchDirectAssistantMessage(existing, nativeReply, existing, []).index, 1);
});

test('getRolloverWarningReason honors stackchan scenario thresholds and canonical Hub rolloverRecommendation', () => {
  const stackchanSession = { sessionId: 's_sc_ui', phaseProfile: 'stackchan', messageCount: 84, journalBytes: 1024 };
  const byMessages = PhasePagination.getRolloverWarningReason(stackchanSession, { messages: [] });
  assert.ok(byMessages);
  assert.equal(byMessages.profile, 'stackchan');
  assert.equal(byMessages.reason, 'message_count');
  assert.equal(byMessages.overMessages, true);
  assert.equal(byMessages.thresholds.messageWarningCount, 80);

  // StackChan TTFT threshold is 15s (vs 45s for standard direct chat)
  const slowVoiceMsgs = [
    { role: 'assistant', reasoningMeta: { ttftMs: 16_000 } },
    { role: 'assistant', reasoningMeta: { ttftMs: 17_500 } },
  ];
  assert.equal(PhasePagination.shouldShowJournalWarning({ sessionId: 's_dir', journalBytes: 0 }, { messages: slowVoiceMsgs }), false);
  const byVoiceTtft = PhasePagination.getRolloverWarningReason(
    { sessionId: 's_sc_ttft', phaseProfile: 'stackchan', journalBytes: 0 },
    { messages: slowVoiceMsgs },
  );
  assert.equal(byVoiceTtft?.overTtft, true);
  assert.equal(byVoiceTtft?.reason, 'slow_ttft');

  // Canonical Hub compaction_pressure recommendation surfaces cleanly in Web UI banner evaluation
  const byServerCompaction = PhasePagination.getRolloverWarningReason(
    { sessionId: 's_sc_cmp', journalBytes: 0, compactionState: { contextWindow: 128_000 } },
    {
      messages: [],
      recommendation: {
        recommended: true,
        profile: 'stackchan',
        reason: 'compaction_pressure',
        overJournal: false,
        overTtft: false,
        overCompaction: true,
        overMessages: false,
        compaction: { shouldCompact: true, effectiveTokens: 83_200 },
        thresholds: { journalWarningBytes: 50 * 1024 * 1024, ttftWarningMs: 15_000, compactionThresholdRatio: 0.6, messageWarningCount: 80 },
      },
    },
  );
  assert.equal(byServerCompaction?.overCompaction, true);
  assert.equal(byServerCompaction?.reason, 'compaction_pressure');
  assert.equal(byServerCompaction?.compactionPct, 65);
});


