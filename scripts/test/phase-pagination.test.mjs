import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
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

  // Ordinary direct chat does NOT cross-paginate
  assert.equal(PhasePagination.getEarlierPagePlan({ hasMore: false, nextBeforeCursor: null }, {
    activeSessionId: 'd1', activeSession: { sessionId: 'd1', kind: 'direct', previousSessionId: 'd0' }, sessions: [], isProjectLead, isArchivedChatPhase,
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
