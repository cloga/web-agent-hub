'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const {
  MAX_DECISIONS,
  DEFAULT_OPTIONS,
  createHumanDecision,
  listHumanDecisions,
  resolveHumanDecision,
} = require('../src/lib/humanDecisions');
const {
  handleCreateHumanDecision,
  handleListHumanDecisions,
  handleResolveHumanDecision,
} = require('../src/functions/decisions');
const { indexedTable } = require('./helpers/indexed-table');

function azureFixture() {
  const { table, metrics } = indexedTable();
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {},
    sessionsTable: table,
  });
  return { store: makeStore(), peer: makeStore(), metrics };
}

for (const [name, fixture] of [
  ['MemoryStore', () => { const store = new MemoryStore(); return { store, peer: store }; }],
  ['AzureStorageStore', azureFixture],
]) {
  test(`${name}: create, validate, dedup, CAS parity, list/sort, ACL, resolve, dismiss, and eviction`, async () => {
    const { store, peer, metrics } = fixture();
    const t0 = Date.parse('2026-12-28T02:00:00.000Z');

    // Empty store returns empty list and 0 pendingCount
    const empty = await listHumanDecisions(store, { memberId: 'alice' });
    assert.deepEqual(empty, { items: [], pendingCount: 0 });

    // Validation failures
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: '', summary: 'ok' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'x'.repeat(121), summary: 'ok' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: '' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'x'.repeat(501) })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', category: 'bogus' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', prUrl: 'http://github.com/a/b/pull/1' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', prUrl: 'https://evil.com/a/b/pull/1' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', prUrl: 'https://github.com/a/b/issues/1' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', prNumber: 0 })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', headSha: 'abc' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', headSha: 'zzzzzzz' })).status, 400);
    assert.equal((await createHumanDecision(store, { memberId: 'alice', title: 'ok', summary: 'ok', options: [] })).status, 400);
    assert.equal((await createHumanDecision(store, {
      memberId: 'alice',
      title: 'ok',
      summary: 'ok',
      options: [
        { id: 'a', label: 'A', style: 'primary' },
        { id: 'b', label: 'B', style: 'secondary' },
        { id: 'c', label: 'C', style: 'danger' },
        { id: 'd', label: 'D', style: 'secondary' },
      ],
    })).status, 400);
    assert.equal((await createHumanDecision(store, {
      memberId: 'alice',
      title: 'ok',
      summary: 'ok',
      options: [{ id: 'a', label: 'A', style: 'neon' }],
    })).status, 400);

    // Create with default options and GitHub PR metadata
    const c1 = await createHumanDecision(store, {
      memberId: 'alice',
      sourceSessionId: 's_1',
      sourceTurnId: 't_1',
      sourceSessionTitle: 'Release PR',
      title: 'Approve L3 merge for #42',
      summary: 'Touches owner_protected gate file.',
      category: 'l3_merge',
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/42',
      prNumber: 42,
      headSha: 'ABCDEF1234567890',
      now: t0,
    });
    assert.equal(c1.ok, true);
    assert.equal(c1.deduplicated, false);
    assert.equal(c1.decision.headSha, 'abcdef1234567890');
    assert.deepEqual(c1.decision.options, DEFAULT_OPTIONS);
    assert.equal(c1.decision.status, 'pending');

    // Dedup by (sourceSessionId, title, headSha) while pending
    const c1Dup = await createHumanDecision(peer, {
      memberId: 'alice',
      sourceSessionId: 's_1',
      title: 'Approve L3 merge for #42',
      summary: 'Different summary should still dedup',
      headSha: 'abcdef1234567890',
      now: t0 + 500,
    });
    assert.equal(c1Dup.ok, true);
    assert.equal(c1Dup.deduplicated, true);
    assert.equal(c1Dup.decision.decisionId, c1.decision.decisionId);

    // Concurrent creation via store and peer (CAS retry parity) + ADO PR URL
    const [c2, c3] = await Promise.all([
      createHumanDecision(store, {
        memberId: 'alice',
        sourceSessionId: 's_2',
        title: 'Choose layout variant',
        summary: 'Left vs right drawer',
        category: 'design_choice',
        prUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/99',
        prNumber: 99,
        options: [
          { id: 'left', label: 'Left Drawer', style: 'primary' },
          { id: 'right', label: 'Right Drawer', style: 'secondary' },
        ],
        now: t0 + 2000,
      }),
      createHumanDecision(peer, {
        memberId: 'bob',
        sourceSessionId: 's_bob',
        title: 'Restart home host',
        summary: 'Needs reboot after kernel update',
        category: 'host_action',
        now: t0 + 1000,
      }),
    ]);
    assert.equal(c2.ok, true);
    assert.equal(c3.ok, true);

    // ACL isolation on list
    const aliceList = await listHumanDecisions(store, { memberId: 'alice' });
    assert.equal(aliceList.pendingCount, 2);
    assert.deepEqual(aliceList.items.map((d) => d.decisionId), [c2.decision.decisionId, c1.decision.decisionId]);

    const bobList = await listHumanDecisions(store, { memberId: 'bob' });
    assert.equal(bobList.pendingCount, 1);
    assert.deepEqual(bobList.items.map((d) => d.decisionId), [c3.decision.decisionId]);

    const ownerAll = await listHumanDecisions(store, { memberId: 'owner', includeAll: true });
    assert.equal(ownerAll.pendingCount, 3);
    assert.deepEqual(ownerAll.items.map((d) => d.decisionId), [
      c2.decision.decisionId,
      c3.decision.decisionId,
      c1.decision.decisionId,
    ]);

    // ACL isolation on resolve: bob cannot resolve alice's decision
    const forbidden = await resolveHumanDecision(store, {
      decisionId: c1.decision.decisionId,
      member: { memberId: 'bob', role: 'family' },
      optionId: 'approve',
      now: t0 + 3000,
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.status, 403);

    // Missing decision -> 404; invalid optionId -> 400
    assert.equal((await resolveHumanDecision(store, {
      decisionId: 'dec_missing',
      member: { memberId: 'alice', role: 'family' },
      optionId: 'approve',
    })).status, 404);
    assert.equal((await resolveHumanDecision(store, {
      decisionId: c1.decision.decisionId,
      member: { memberId: 'alice', role: 'family' },
      optionId: 'nonexistent',
    })).status, 400);

    // Resolve c2 by alice
    const r2 = await resolveHumanDecision(store, {
      decisionId: c2.decision.decisionId,
      member: { memberId: 'alice', role: 'family' },
      optionId: 'left',
      note: 'Cleaner on mobile',
      now: t0 + 4000,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.alreadyResolved, false);
    assert.equal(r2.item.status, 'resolved');
    assert.deepEqual(r2.item.chosenOption, { id: 'left', label: 'Left Drawer', style: 'primary' });
    assert.equal(r2.item.note, 'Cleaner on mobile');
    assert.equal(r2.item.resolvedBy, 'alice');

    // Idempotent double-resolve
    const r2Again = await resolveHumanDecision(peer, {
      decisionId: c2.decision.decisionId,
      member: { memberId: 'alice', role: 'family' },
      optionId: 'right',
      now: t0 + 5000,
    });
    assert.equal(r2Again.ok, true);
    assert.equal(r2Again.alreadyResolved, true);
    assert.equal(r2Again.item.chosenOption.id, 'left');

    // Pending items sort before resolved items; status=pending filters appropriately
    const aliceAfterResolve = await listHumanDecisions(store, { memberId: 'alice' });
    assert.equal(aliceAfterResolve.pendingCount, 1);
    assert.deepEqual(aliceAfterResolve.items.map((d) => [d.decisionId, d.status]), [
      [c1.decision.decisionId, 'pending'],
      [c2.decision.decisionId, 'resolved'],
    ]);
    const alicePendingOnly = await listHumanDecisions(store, { memberId: 'alice', status: 'pending' });
    assert.equal(alicePendingOnly.pendingCount, 1);
    assert.equal(alicePendingOnly.items.length, 1);

    // Owner can dismiss bob's decision
    const d3 = await resolveHumanDecision(store, {
      decisionId: c3.decision.decisionId,
      member: { memberId: 'owner', role: 'owner' },
      action: 'dismiss',
      note: 'No longer needed',
      now: t0 + 6000,
    });
    assert.equal(d3.ok, true);
    assert.equal(d3.alreadyResolved, false);
    assert.equal(d3.item.status, 'dismissed');
    assert.equal(d3.item.chosenOption, null);

    if (metrics) {
      assert.ok(metrics.reads.every(([pk, rk]) => pk === 'decisions' && rk === 'human-decisions'));
      assert.equal(metrics.queries.length, 0);
    }
  });
}

test('Eviction removes oldest resolved/dismissed item when MAX_DECISIONS is exceeded', async () => {
  const store = new MemoryStore();
  const baseTime = Date.parse('2026-12-28T00:00:00.000Z');
  const firstIds = [];
  for (let i = 0; i < MAX_DECISIONS; i += 1) {
    const res = await createHumanDecision(store, {
      memberId: 'owner',
      title: `Decision #${i}`,
      summary: `Summary ${i}`,
      now: baseTime + i * 1000,
    });
    assert.equal(res.ok, true);
    if (i < 2) {
      firstIds.push(res.decision.decisionId);
      await resolveHumanDecision(store, {
        decisionId: res.decision.decisionId,
        member: { memberId: 'owner', role: 'owner' },
        optionId: 'approve',
        now: baseTime + 500_000 + i * 1000,
      });
    }
  }
  const extra = await createHumanDecision(store, {
    memberId: 'owner',
    title: 'Decision overflow',
    summary: 'Should evict Decision #0',
    now: baseTime + 900_000,
  });
  assert.equal(extra.ok, true);
  const { items } = await listHumanDecisions(store, { memberId: 'owner', includeAll: true });
  assert.equal(items.length, MAX_DECISIONS);
  assert.equal(items.some((d) => d.decisionId === firstIds[0]), false);
  assert.equal(items.some((d) => d.decisionId === firstIds[1]), true);
  assert.equal(items.some((d) => d.decisionId === extra.decision.decisionId), true);
});

test('Aggregator collects WorkOrder pending decisions & Session pendingApproval and deduplicates standalone items', async () => {
  const { collectDerivedPendingDecisions, mergeStandaloneAndDerivedDecisions } = require('../src/lib/humanDecisionAggregator');
  const now = Date.parse('2026-12-28T14:00:00.000Z');
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
        { sessionId: 's_chat', memberId: 'owner', hostId: 'host-a', kind: 'direct', title: 'StackChan Debug', pendingApproval: true, updatedAt: new Date(now - 5000).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
    async listWorkOrders(roomId) {
      if (roomId !== 's_chief') return [];
      return [
        {
          workOrderId: 'wo_l3',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'L3 Merge PR #42',
          status: 'waiting',
          prNumber: 42,
          prUrl: 'https://github.com/cloga/web-agent-hub/pull/42',
          headSha: 'abcdef1234567890abcdef1234567890abcdef12',
          humanDecisions: [{ id: 'hd_1', status: 'pending', type: 'l3_merge', reason: 'Owner approval required for protected path' }],
          updatedAt: new Date(now - 1000).toISOString(),
        },
        {
          workOrderId: 'wo_blocked',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'Blocked order',
          status: 'blocked',
          blockedReason: 'Need OAuth login',
          updatedAt: new Date(now - 2000).toISOString(),
        },
        {
          workOrderId: 'wo_done',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'Completed order',
          status: 'completed',
          updatedAt: new Date(now - 3000).toISOString(),
        },
      ];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });
  assert.equal(derived.length, 3);
  assert.ok(derived.some((d) => d.sourceKind === 'session' && d.sourceSessionId === 's_chat' && d.actionTarget?.kind === 'session_attention' && d.actionTarget?.canDismiss === true));
  assert.ok(derived.some((d) => d.sourceKind === 'work_order' && d.workOrderId === 'wo_l3' && d.category === 'l3_merge' && d.prNumber === 42));
  assert.ok(derived.some((d) => d.sourceKind === 'work_order' && d.workOrderId === 'wo_blocked'));

  // Standalone item with same sourceSessionId + prNumber deduplicates the derived wo_l3 item
  const standalone = [{
    decisionId: 'dec_explicit',
    status: 'pending',
    title: 'Explicit L3 PR #42',
    sourceSessionId: 's_chief',
    prNumber: 42,
    createdAt: new Date(now).toISOString(),
  }];
  const merged = mergeStandaloneAndDerivedDecisions(standalone, derived, { statusFilter: 'all' });
  assert.equal(merged.pendingCount, 3);
  assert.equal(merged.items.filter((d) => d.prNumber === 42).length, 1);
  assert.equal(merged.items.find((d) => d.prNumber === 42).decisionId, 'dec_explicit');

  // status=resolved preserves true pendingCount across standalone + derived items
  const resolvedOnly = mergeStandaloneAndDerivedDecisions(
    [...standalone, { decisionId: 'dec_done', status: 'resolved', title: 'Done', createdAt: new Date(now).toISOString() }],
    derived,
    { statusFilter: 'resolved' },
  );
  assert.equal(resolvedOnly.items.length, 1);
  assert.equal(resolvedOnly.items[0].decisionId, 'dec_done');
  assert.equal(resolvedOnly.pendingCount, 3);

  // Non-owner hiddenWorkspaces + retired/cancelled work orders are strictly excluded
  const familyMember = { memberId: 'alice', role: 'family', allowedHosts: ['host-a'] };
  const aclStore = {
    async listSessionsForMember() {
      return [{ sessionId: 's_room', memberId: 'alice', hostId: 'host-a', kind: 'room', participants: ['host-a'], title: 'Room', updatedAt: new Date(now).toISOString() }];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['alice'], hiddenWorkspaces: { alice: ['ws_secret'] } }]; },
    async listWorkOrders() {
      return [
        { workOrderId: 'wo_secret', roomId: 's_room', hostId: 'host-a', workspaceId: 'ws_secret', title: 'Secret PR', status: 'blocked', updatedAt: new Date(now).toISOString() },
        { workOrderId: 'wo_arch', roomId: 's_room', hostId: 'host-a', title: 'Archived', status: 'blocked', archivedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
        { workOrderId: 'wo_canc', roomId: 's_room', hostId: 'host-a', title: 'Cancelled', status: 'blocked', cancelledAt: new Date(now).toISOString(), humanDecisions: [{ id: 'd1', status: 'pending' }], updatedAt: new Date(now).toISOString() },
        { workOrderId: 'wo_sup', roomId: 's_room', hostId: 'host-a', title: 'Superseded', status: 'blocked', supersededAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
      ];
    },
  };
  const leaked = await collectDerivedPendingDecisions(aclStore, familyMember, { now });
  assert.deepEqual(leaked, []);
});

test('HTTP routes support host-session create, member ACLs, resolve write-back, dismiss, and double-resolve', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-decisions-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a'] },
      { role: 'kid', memberId: 'bob', displayName: 'Bob' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-a': 'token-a',
      'host-b': 'token-b',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.upsertHost({
    hostId: 'host-a',
    displayName: 'Host A',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
  });

  await store.createSession({
    sessionId: 'sess_alice',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Alice Feature Work',
  });
  await store.createSession({
    sessionId: 'sess_archived',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Old Session',
  });
  await store.updateSession('sess_archived', { archivedAt: new Date().toISOString() });

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const aliceHeaders = { cookie: `hub_session=${signSessionToken('alice')}` };
  const bobHeaders = { cookie: `hub_session=${signSessionToken('bob')}` };
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'token-a' };
  const hostBHeaders = { 'x-hub-host-id': 'host-b', 'x-hub-host-token': 'token-b' };

  // Unauthenticated calls -> 401
  assert.equal((await handleCreateHumanDecision({ headers: {}, json: async () => ({ title: 'A', summary: 'B' }) })).status, 401);
  assert.equal((await handleListHumanDecisions({ headers: {} })).status, 401);
  assert.equal((await handleResolveHumanDecision({ headers: {}, params: { decisionId: 'dec_1' }, json: async () => ({ optionId: 'approve' }) })).status, 401);

  // Host auth requires valid unarchived session owned by that host
  assert.equal((await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({ title: 'No session', summary: 'Missing sessionId' }),
  })).status, 401);
  assert.equal((await handleCreateHumanDecision({
    headers: hostBHeaders,
    json: async () => ({ sessionId: 'sess_alice', title: 'Wrong host', summary: 'Host B cannot use Host A session' }),
  })).status, 401);
  assert.equal((await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({ sessionId: 'sess_archived', title: 'Archived', summary: 'Cannot use archived session' }),
  })).status, 401);

  // Valid host-session create -> 201 and auto-populates sourceSessionTitle
  const createRes = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_alice',
      sourceTurnId: 'turn_9',
      title: 'Merge PR #88',
      summary: 'Ready for L3 sign-off',
      category: 'l3_merge',
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/88',
      prNumber: 88,
      headSha: '0123456789abcdef0123456789abcdef01234567',
    }),
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers['Cache-Control'], 'no-store');
  assert.equal(createRes.jsonBody.ok, true);
  assert.equal(createRes.jsonBody.decision.memberId, 'alice');
  assert.equal(createRes.jsonBody.decision.sourceSessionTitle, 'Alice Feature Work');
  const decId = createRes.jsonBody.decision.decisionId;

  // Dedup via POST returns 200
  const dedupRes = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_alice',
      title: 'Merge PR #88',
      summary: 'Duplicate call',
      headSha: '0123456789abcdef0123456789abcdef01234567',
    }),
  });
  assert.equal(dedupRes.status, 200);
  assert.equal(dedupRes.jsonBody.decision.decisionId, decId);

  // GET /api/decisions ACL isolation
  const bobList = await handleListHumanDecisions({ headers: bobHeaders, query: { status: 'all' } });
  assert.equal(bobList.status, 200);
  assert.equal(bobList.headers['Cache-Control'], 'no-store');
  assert.equal(bobList.jsonBody.pendingCount, 0);
  assert.equal(bobList.jsonBody.decisions.length, 0);

  const aliceList = await handleListHumanDecisions({ headers: aliceHeaders, query: { status: 'pending' } });
  assert.equal(aliceList.status, 200);
  assert.equal(aliceList.jsonBody.pendingCount, 1);
  assert.equal(aliceList.jsonBody.decisions.length, 1);

  const ownerList = await handleListHumanDecisions({ headers: ownerHeaders });
  assert.equal(ownerList.status, 200);
  assert.equal(ownerList.jsonBody.pendingCount, 1);

  // Non-owner cannot attach another member's sessionId when creating a decision (prevents cross-member write-back injection)
  const bobForge = await handleCreateHumanDecision({
    headers: bobHeaders,
    json: async () => ({
      sessionId: 'sess_alice',
      title: 'Forged cross-member write-back',
      summary: 'Attempt to inject message into Alice session',
    }),
  });
  assert.equal(bobForge.status, 403);

  // Non-owner cannot resolve another member's decision
  const bobResolve = await handleResolveHumanDecision({
    headers: bobHeaders,
    params: { decisionId: decId },
    json: async () => ({ optionId: 'approve' }),
  });
  assert.equal(bobResolve.status, 403);

  // Alice resolves -> 200, auto-wakes idle source session with exact message & pending turn
  const resolveRes = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: decId },
    json: async () => ({ optionId: 'approve', note: 'LGTM' }),
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.jsonBody.ok, true);
  assert.equal(resolveRes.jsonBody.alreadyResolved, false);
  assert.equal(resolveRes.jsonBody.writeBackOk, true);
  assert.equal(resolveRes.jsonBody.turnDispatched, true);
  assert.equal(resolveRes.jsonBody.turnQueued, false);
  assert.equal(resolveRes.jsonBody.sessionWakeStatus, 'dispatched');
  assert.ok(resolveRes.jsonBody.wakeTurnId);
  assert.equal(resolveRes.jsonBody.decision.status, 'resolved');

  const msgsAfterFirst = await store.listMessages('sess_alice');
  assert.equal(msgsAfterFirst.length, 1);
  assert.equal(msgsAfterFirst[0].role, 'user');
  assert.match(
    msgsAfterFirst[0].content,
    /^\[待你拍板已处理\] Merge PR #88 → 确认批准（备注：LGTM） \[PR #88: https:\/\/github\.com\/cloga\/web-agent-hub\/pull\/88\] \[SHA: 0123456789abcdef0123456789abcdef01234567\]\n\[自动闭环指令\].*--match-head-commit 0123456789abcdef0123456789abcdef01234567/,
  );
  assert.equal(resolveRes.jsonBody.decision.wakeStatus, 'dispatched');
  assert.equal(resolveRes.jsonBody.decision.wakeTurnId, resolveRes.jsonBody.wakeTurnId);
  const pendingTurnsAfterFirst = await store.listPendingTurns('host-a');
  assert.equal(pendingTurnsAfterFirst.length, 1);
  assert.equal(pendingTurnsAfterFirst[0].envelope.type, 'turn.start');
  assert.equal(
    pendingTurnsAfterFirst[0].envelope.payload.prompt,
    msgsAfterFirst[0].content,
  );

  // Idempotent double-resolve -> alreadyResolved: true, writeBackOk: false, no duplicate message/turn
  const doubleResolve = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: decId },
    json: async () => ({ optionId: 'defer' }),
  });
  assert.equal(doubleResolve.status, 200);
  assert.equal(doubleResolve.jsonBody.alreadyResolved, true);
  assert.equal(doubleResolve.jsonBody.writeBackOk, false);
  assert.equal(doubleResolve.jsonBody.turnDispatched, false);
  assert.equal(doubleResolve.jsonBody.turnQueued, false);
  assert.equal(doubleResolve.jsonBody.sessionWakeStatus, 'skipped');
  assert.equal((await store.listMessages('sess_alice')).length, 1);
  assert.equal((await store.listPendingTurns('host-a')).length, 1);

  // Member-cookie create + dismiss + passive write-back only (no extra Agent turn)
  const memberCreate = await handleCreateHumanDecision({
    headers: aliceHeaders,
    json: async () => ({
      sessionId: 'sess_alice',
      title: 'Pick icon',
      summary: 'Circle vs square',
    }),
  });
  assert.equal(memberCreate.status, 201);
  const dismissRes = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: memberCreate.jsonBody.decision.decisionId },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(dismissRes.status, 200);
  assert.equal(dismissRes.jsonBody.decision.status, 'dismissed');
  assert.equal(dismissRes.jsonBody.writeBackOk, true);
  assert.equal(dismissRes.jsonBody.turnDispatched, false);
  assert.equal(dismissRes.jsonBody.turnQueued, false);
  assert.equal(dismissRes.jsonBody.sessionWakeStatus, 'dismissed');
  const msgsAfterDismiss = await store.listMessages('sess_alice');
  assert.equal(msgsAfterDismiss.length, 2);
  assert.equal(msgsAfterDismiss[1].content, '[待你拍板已处理] Pick icon → 已忽略');
  assert.equal((await store.listPendingTurns('host-a')).length, 1);

  // Resolve after source session is archived still succeeds with writeBackOk: false
  await store.createSession({ sessionId: 'sess_temp_archive', memberId: 'owner', hostId: 'host-a', title: 'Temp Session' });
  const orphanCreate = await handleCreateHumanDecision({
    headers: ownerHeaders,
    json: async () => ({
      sourceSessionId: 'sess_temp_archive',
      title: 'Orphan decision',
      summary: 'Source session archived before resolve',
    }),
  });
  assert.equal(orphanCreate.status, 201);
  await store.updateSession('sess_temp_archive', { archivedAt: new Date().toISOString() });
  const orphanResolve = await handleResolveHumanDecision({
    headers: ownerHeaders,
    params: { decisionId: orphanCreate.jsonBody.decision.decisionId },
    json: async () => ({ optionId: 'approve' }),
  });
  assert.equal(orphanResolve.status, 200);
  assert.equal(orphanResolve.jsonBody.writeBackOk, false);
  assert.equal(orphanResolve.jsonBody.turnDispatched, false);
  assert.equal(orphanResolve.jsonBody.sessionWakeStatus, 'skipped');
  assert.equal(orphanResolve.jsonBody.decision.status, 'resolved');
});

test('Phase 1: approvalId/hostId persistence, dedup, member resolve dispatches turn.approval_decision, and host sync-close skips write-back/dispatch', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-decisions-approval-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-a': 'token-a',
      'host-b': 'token-b',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.createSession({
    sessionId: 'sess_approval',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Approval Sync Session',
  });
  await store.createSession({
    sessionId: 'sess_approval_b',
    memberId: 'alice',
    hostId: 'host-b',
    title: 'Host B Session',
  });

  const aliceHeaders = { cookie: `hub_session=${signSessionToken('alice')}` };
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'token-a' };
  const hostBHeaders = { 'x-hub-host-id': 'host-b', 'x-hub-host-token': 'token-b' };

  const approvalOptions = [
    { id: 'allowed-once', label: '允许一次', style: 'primary' },
    { id: 'rejected', label: '拒绝', style: 'danger' },
  ];

  // Member POST /api/decisions cannot inject approvalId or hostId
  const memberSpoof = await handleCreateHumanDecision({
    headers: aliceHeaders,
    json: async () => ({
      sessionId: 'sess_approval',
      approvalId: 'apr_spoofed',
      hostId: 'host-b',
      title: 'Standalone member decision',
      summary: 'Must not bind approvalId or hostId',
      category: 'host_action',
      options: approvalOptions,
    }),
  });
  assert.equal(memberSpoof.status, 201);
  assert.equal(memberSpoof.jsonBody.decision.approvalId, undefined);
  assert.equal(memberSpoof.jsonBody.decision.hostId, undefined);

  // Host A cannot sync-close a standalone decision without approvalId -> 403
  const hostCloseStandalone = await handleResolveHumanDecision({
    headers: hostAHeaders,
    params: { decisionId: memberSpoof.jsonBody.decision.decisionId },
    json: async () => ({ sessionId: 'sess_approval', optionId: 'allowed-once' }),
  });
  assert.equal(hostCloseStandalone.status, 403);

  // Create approval-bound decision via host token -> persists approvalId and binds hostId to caller.hostId (ignoring body.hostId)
  const created1 = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_approval',
      sourceTurnId: 'turn_ap_1',
      approvalId: 'apr_001',
      hostId: 'host-b',
      title: 'Run shell command',
      summary: 'rm -rf dist',
      category: 'host_action',
      options: approvalOptions,
    }),
  });
  assert.equal(created1.status, 201);
  assert.equal(created1.jsonBody.decision.approvalId, 'apr_001');
  assert.equal(created1.jsonBody.decision.hostId, 'host-a');

  // Duplicate call with same approvalId deduplicates cleanly -> 200
  const created1Dup = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_approval',
      approvalId: 'apr_001',
      title: 'Run shell command (retry)',
      summary: 'rm -rf dist',
      category: 'host_action',
      options: approvalOptions,
    }),
  });
  assert.equal(created1Dup.status, 200);
  assert.equal(created1Dup.jsonBody.decision.decisionId, created1.jsonBody.decision.decisionId);

  // Distinct approvalId with same title in same session does NOT falsely deduplicate
  const created2 = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_approval',
      sourceTurnId: 'turn_ap_2',
      approvalId: 'apr_002',
      title: 'Run shell command',
      summary: 'npm publish',
      category: 'host_action',
      options: approvalOptions,
    }),
  });
  assert.equal(created2.status, 201);
  assert.notEqual(created2.jsonBody.decision.decisionId, created1.jsonBody.decision.decisionId);

  // Host B creates an approval-bound decision on its own session
  const createdHostB = await handleCreateHumanDecision({
    headers: hostBHeaders,
    json: async () => ({
      sessionId: 'sess_approval_b',
      approvalId: 'apr_b_001',
      title: 'Host B command',
      summary: 'run build',
      category: 'host_action',
      options: approvalOptions,
    }),
  });
  assert.equal(createdHostB.status, 201);
  assert.equal(createdHostB.jsonBody.decision.hostId, 'host-b');

  // Member resolves apr_001 with allowed-once -> dispatches turn.approval_decision to host:host-a
  const dispatched = [];
  const fakeSendToGroup = async (args) => {
    dispatched.push(args);
    return { sent: true, status: 202 };
  };
  const resolveMember = await handleResolveHumanDecision(
    {
      headers: aliceHeaders,
      params: { decisionId: created1.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'allowed-once' }),
    },
    { sendToGroupImpl: fakeSendToGroup },
  );
  assert.equal(resolveMember.status, 200);
  assert.equal(resolveMember.jsonBody.approvalDispatched, true);
  assert.equal(resolveMember.jsonBody.writeBackOk, true);
  assert.equal(resolveMember.jsonBody.turnDispatched, false);
  assert.equal(resolveMember.jsonBody.turnQueued, false);
  assert.equal(resolveMember.jsonBody.sessionWakeStatus, 'approval_dispatched');
  assert.equal((await store.listPendingTurns('host-a')).length, 0);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].group, 'host:host-a');
  assert.equal(dispatched[0].message.type, 'turn.approval_decision');
  assert.equal(dispatched[0].message.sessionId, 'sess_approval');
  assert.equal(dispatched[0].message.hostId, 'host-a');
  assert.equal(dispatched[0].message.turnId, 'turn_ap_1');
  assert.deepEqual(dispatched[0].message.payload, {
    approvalId: 'apr_001',
    decision: 'allowed-once',
    fromInbox: true,
  });

  // Host A cannot sync-close Host B's decision (even using Host A's own valid session for Alice) -> 403
  const crossHostSync = await handleResolveHumanDecision(
    {
      headers: hostAHeaders,
      params: { decisionId: createdHostB.jsonBody.decision.decisionId },
      json: async () => ({ sessionId: 'sess_approval', optionId: 'rejected' }),
    },
    { sendToGroupImpl: fakeSendToGroup },
  );
  assert.equal(crossHostSync.status, 403);

  // Member without access to host-b resolves Host B's decision -> does NOT dispatch turn.approval_decision
  const resolveUnauthorizedHost = await handleResolveHumanDecision(
    {
      headers: aliceHeaders,
      params: { decisionId: createdHostB.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'allowed-once' }),
    },
    { sendToGroupImpl: fakeSendToGroup },
  );
  assert.equal(resolveUnauthorizedHost.status, 200);
  assert.equal(resolveUnauthorizedHost.jsonBody.approvalDispatched, false);
  assert.equal(resolveUnauthorizedHost.jsonBody.writeBackOk, false);
  assert.equal((await store.listMessages('sess_approval_b')).length, 0);
  assert.equal(dispatched.length, 1);

  const msgsBeforeSyncClose = await store.listMessages('sess_approval');
  assert.equal(msgsBeforeSyncClose.length, 1);

  // Wrong host using Host A's sessionId cannot sync-close -> 401
  const wrongHostSync = await handleResolveHumanDecision(
    {
      headers: hostBHeaders,
      params: { decisionId: created2.jsonBody.decision.decisionId },
      json: async () => ({ sessionId: 'sess_approval', optionId: 'rejected' }),
    },
    { sendToGroupImpl: fakeSendToGroup },
  );
  assert.equal(wrongHostSync.status, 401);

  // Host-authenticated sync-close resolves without write-back or re-dispatching turn.approval_decision
  const hostSync = await handleResolveHumanDecision(
    {
      headers: hostAHeaders,
      params: { decisionId: created2.jsonBody.decision.decisionId },
      json: async () => ({ sessionId: 'sess_approval', optionId: 'rejected' }),
    },
    { sendToGroupImpl: fakeSendToGroup },
  );
  assert.equal(hostSync.status, 200);
  assert.equal(hostSync.jsonBody.ok, true);
  assert.equal(hostSync.jsonBody.alreadyResolved, false);
  assert.equal(hostSync.jsonBody.writeBackOk, false);
  assert.equal(hostSync.jsonBody.approvalDispatched, false);
  assert.equal(hostSync.jsonBody.decision.status, 'resolved');
  assert.equal(hostSync.jsonBody.decision.chosenOption.id, 'rejected');
  assert.equal(dispatched.length, 1);
  assert.equal((await store.listMessages('sess_approval')).length, 1);
});

test('Phase 2: Aggregator emits actionable work_order_l3 metadata for awaiting L3 approval with 40-char SHA only', async () => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const now = Date.parse('2026-12-28T15:00:00.000Z');
  const updatedIso = new Date(now - 1000).toISOString();
  const fullSha = 'abcdef1234567890abcdef1234567890abcdef12';
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
    async listWorkOrders() {
      return [
        {
          workOrderId: 'wo_l3_ready',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'L3 Merge PR #101',
          status: 'waiting',
          riskTier: 'L3',
          pendingHumanApproval: true,
          prNumber: 101,
          headSha: fullSha,
          humanDecisionVersion: 3,
          updatedAt: updatedIso,
        },
        {
          workOrderId: 'wo_l3_merge_state',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'Update billing policy PR #103',
          status: 'completed',
          pendingHumanApproval: true,
          mergeState: { status: 'awaiting_l3_approval', headSha: fullSha },
          prNumber: 103,
          humanDecisions: [{ id: 'hd_prev', status: 'applied' }],
          updatedAt: updatedIso,
        },
        {
          workOrderId: 'wo_l3_short_sha',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'L3 Merge PR #102',
          status: 'waiting',
          riskTier: 'L3',
          pendingHumanApproval: true,
          prNumber: 102,
          headSha: 'abcdef12',
          updatedAt: updatedIso,
        },
        {
          workOrderId: 'wo_blocked_mentions_merge',
          roomId: 's_chief',
          hostId: 'host-a',
          title: 'Blocked merge conflict on PR #104',
          status: 'blocked',
          blockedReason: 'Need rebase before merge',
          headSha: fullSha,
          updatedAt: updatedIso,
        },
      ];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });
  assert.equal(derived.length, 4);

  const l3Ready = derived.find((d) => d.workOrderId === 'wo_l3_ready');
  assert.equal(l3Ready.readOnlyActions, false);
  assert.deepEqual(l3Ready.options, [
    { id: 'approve', label: '批准合并 (绑定 SHA)', style: 'primary' },
    { id: 'rework', label: '退回修改', style: 'danger' },
  ]);
  assert.deepEqual(l3Ready.actionTarget, {
    kind: 'work_order_l3',
    roomId: 's_chief',
    workOrderId: 'wo_l3_ready',
    headSha: fullSha,
    expectedUpdatedAt: updatedIso,
    expectedDecisionVersion: 3,
    canResolve: true,
  });

  // pendingHumanApproval + mergeState.awaiting_l3_approval without 'l3'/'merge' in title -> l3_merge, version 0 (not humanDecisions.length)
  const l3MergeState = derived.find((d) => d.workOrderId === 'wo_l3_merge_state');
  assert.equal(l3MergeState.category, 'l3_merge');
  assert.equal(l3MergeState.readOnlyActions, false);
  assert.deepEqual(l3MergeState.actionTarget, {
    kind: 'work_order_l3',
    roomId: 's_chief',
    workOrderId: 'wo_l3_merge_state',
    headSha: fullSha,
    expectedUpdatedAt: updatedIso,
    expectedDecisionVersion: 0,
    canResolve: true,
  });

  // Short SHA L3 still forbids approve/rework options (fail-closed) but exposes canResolve so it never deadlocks (#1357)
  const l3Short = derived.find((d) => d.workOrderId === 'wo_l3_short_sha');
  assert.equal(l3Short.readOnlyActions, false);
  assert.deepEqual(l3Short.options, []);
  assert.deepEqual(l3Short.actionTarget, {
    kind: 'work_order_l3',
    roomId: 's_chief',
    workOrderId: 'wo_l3_short_sha',
    expectedUpdatedAt: updatedIso,
    expectedDecisionVersion: 0,
    canResolve: true,
  });

  // Blocked order mentioning 'merge' without pendingHumanApproval must NEVER become work_order_l3 or allow approve; exposes safe one-click continue + dismiss/resolve
  const blockedMerge = derived.find((d) => d.workOrderId === 'wo_blocked_mentions_merge');
  assert.equal(blockedMerge.readOnlyActions, false);
  assert.deepEqual(blockedMerge.options, []);
  assert.equal(blockedMerge.actionTarget.kind, 'work_order_decision');
  assert.equal(blockedMerge.actionTarget.canApprove, false);
  assert.equal(blockedMerge.actionTarget.canRework, false);
  assert.equal(blockedMerge.actionTarget.canResolve, true);
  assert.equal(blockedMerge.actionTarget.canContinue, true);
});

test('Standalone decision resolve queues busy sessions, enforces host ACLs, supports relayOnly, and falls back on transient queue errors', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-decisions-wake-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'host-a': 'token-a',
      'host-b': 'token-b',
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.createSession({
    sessionId: 'sess_busy',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Busy Feature Session',
  });
  await store.updateSession('sess_busy', {
    queueActiveTurns: {
      t_running_1: {
        hostId: 'host-a',
        memberId: 'alice',
        startedAt: new Date().toISOString(),
      },
    },
  });
  await store.createSession({
    sessionId: 'sess_forbidden_host',
    memberId: 'alice',
    hostId: 'host-b',
    title: 'Revoked Host Session',
  });
  await store.createSession({
    sessionId: 'sess_fallback',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Fallback Session',
  });
  await store.createSession({
    sessionId: 'sess_relay',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Relay Session',
    relayOnly: true,
  });

  const aliceHeaders = { cookie: `hub_session=${signSessionToken('alice')}` };
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'token-a' };
  const hostBHeaders = { 'x-hub-host-id': 'host-b', 'x-hub-host-token': 'token-b' };

  // 1. Busy session: queues safely behind active turn without duplicating static message
  const busyDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_busy',
      title: 'Deploy canary',
      summary: 'Wait for current turn then proceed',
      options: [{ id: 'go', label: '允许发布', style: 'primary' }],
    }),
  });
  assert.equal(busyDec.status, 201);
  const busyResolve = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: busyDec.jsonBody.decision.decisionId },
    json: async () => ({ optionId: 'go', note: '先灰度 10%' }),
  });
  assert.equal(busyResolve.status, 200);
  assert.equal(busyResolve.jsonBody.writeBackOk, true);
  assert.equal(busyResolve.jsonBody.turnQueued, true);
  assert.equal(busyResolve.jsonBody.turnDispatched, false);
  assert.equal(busyResolve.jsonBody.sessionWakeStatus, 'queued');
  assert.ok(busyResolve.jsonBody.wakeTurnId);
  const busySessionAfter = await store.getSession('sess_busy');
  assert.equal(busySessionAfter.queuedTurns.length, 1);
  assert.match(
    busySessionAfter.queuedTurns[0].prompt,
    /^\[待你拍板已处理\] Deploy canary → 允许发布（备注：先灰度 10%\]?\）?\n\[自动闭环指令\]/,
  );
  assert.equal(busyResolve.jsonBody.decision.wakeStatus, 'queued');
  assert.equal(busyResolve.jsonBody.decision.wakeTurnId, busyResolve.jsonBody.wakeTurnId);
  assert.equal(
    busySessionAfter.queuedTurns[0].clientItemId,
    `decision_${busyDec.jsonBody.decision.decisionId}`,
  );
  assert.equal((await store.listMessages('sess_busy')).length, 0);
  assert.equal((await store.listPendingTurns('host-a')).length, 0);

  // 2. Unauthorized host ACL (403): fail-closed, never bypasses ACL to write message or dispatch turn
  const forbiddenDec = await handleCreateHumanDecision({
    headers: hostBHeaders,
    json: async () => ({
      sessionId: 'sess_forbidden_host',
      title: 'Run on revoked host',
      summary: 'Alice no longer has access to host-b',
    }),
  });
  assert.equal(forbiddenDec.status, 201);
  const forbiddenResolve = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: forbiddenDec.jsonBody.decision.decisionId },
    json: async () => ({ optionId: 'approve' }),
  });
  assert.equal(forbiddenResolve.status, 200);
  assert.equal(forbiddenResolve.jsonBody.writeBackOk, false);
  assert.equal(forbiddenResolve.jsonBody.turnDispatched, false);
  assert.equal(forbiddenResolve.jsonBody.turnQueued, false);
  assert.equal(forbiddenResolve.jsonBody.sessionWakeStatus, 'forbidden');
  assert.match(forbiddenResolve.jsonBody.wakeError || '', /Host not permitted/i);
  assert.equal((await store.listMessages('sess_forbidden_host')).length, 0);
  assert.equal((await store.listPendingTurns('host-b')).length, 0);

  // 3. Transient queue error (e.g. queue full 409 / 503): gracefully falls back to passive transcript write-back
  const fallbackDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_fallback',
      title: 'Queue busy fallback',
      summary: 'Test graceful degradation',
    }),
  });
  assert.equal(fallbackDec.status, 201);
  const fallbackResolve = await handleResolveHumanDecision(
    {
      headers: aliceHeaders,
      params: { decisionId: fallbackDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => ({
        status: 409,
        jsonBody: { error: 'Session queue is full (20 messages).' },
      }),
    },
  );
  assert.equal(fallbackResolve.status, 200);
  assert.equal(fallbackResolve.jsonBody.writeBackOk, true);
  assert.equal(fallbackResolve.jsonBody.turnDispatched, false);
  assert.equal(fallbackResolve.jsonBody.turnQueued, false);
  assert.equal(fallbackResolve.jsonBody.sessionWakeStatus, 'write_back_only');
  assert.match(fallbackResolve.jsonBody.wakeError || '', /queue is full/i);
  const fallbackMsgs = await store.listMessages('sess_fallback');
  assert.equal(fallbackMsgs.length, 1);
  assert.equal(fallbackMsgs[0].content, '[待你拍板已处理] Queue busy fallback → 确认批准');

  // 4. Pure Relay session: reports dispatched via relay without writing cloud transcript messages
  const relayDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_relay',
      title: 'Relay decision',
      summary: 'Wake local relay session',
    }),
  });
  assert.equal(relayDec.status, 201);
  const relayCalls = [];
  const relayResolve = await handleResolveHumanDecision(
    {
      headers: aliceHeaders,
      params: { decisionId: relayDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async (req, body) => {
        relayCalls.push({ sessionId: req.params.sessionId, body });
        return {
          status: 202,
          jsonBody: {
            queued: true,
            relayOnly: true,
            realtimeDispatched: true,
            sessionId: 'sess_relay',
            turnId: 't_relay_wake_1',
          },
        };
      },
    },
  );
  assert.equal(relayResolve.status, 200);
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].sessionId, 'sess_relay');
  assert.match(relayCalls[0].body.prompt, /^\[待你拍板已处理\] Relay decision → 确认批准\n\[自动闭环指令\]/);
  assert.equal(relayResolve.jsonBody.writeBackOk, true);
  assert.equal(relayResolve.jsonBody.turnDispatched, true);
  assert.equal(relayResolve.jsonBody.turnQueued, false);
  assert.equal(relayResolve.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(relayResolve.jsonBody.wakeTurnId, 't_relay_wake_1');
  assert.equal((await store.listMessages('sess_relay')).length, 0);

  // 5. Host absent/disabled at outbox flush: never falsely reports dispatched and never duplicates message
  await store.createSession({
    sessionId: 'sess_unregistered_host',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Unregistered Host Session',
  });
  const unregDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_unregistered_host',
      title: 'Missing host record',
      summary: 'Host removed before resolve',
    }),
  });
  assert.equal(unregDec.status, 201);
  const unregResolve = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: unregDec.jsonBody.decision.decisionId },
    json: async () => ({ optionId: 'approve' }),
  });
  assert.equal(unregResolve.status, 200);
  assert.equal(unregResolve.jsonBody.writeBackOk, true);
  assert.equal(unregResolve.jsonBody.turnDispatched, false);
  assert.equal(unregResolve.jsonBody.turnQueued, false);
  assert.equal(unregResolve.jsonBody.sessionWakeStatus, 'write_back_only');
  assert.match(unregResolve.jsonBody.wakeError || '', /not permitted|authorized/i);
  assert.equal((await store.listMessages('sess_unregistered_host')).length, 1);
  assert.equal((await store.listPendingTurns('host-a')).length, 0);

  // 6. Denied queueOutbox alongside queueActiveTurns must NOT falsely report turnDispatched: true
  await store.createSession({
    sessionId: 'sess_denied_outbox',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Denied Outbox Session',
  });
  const deniedOutboxDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_denied_outbox',
      title: 'Outbox denied race',
      summary: 'queueOutbox carries deniedAt while queueActiveTurns still holds turnId',
    }),
  });
  assert.equal(deniedOutboxDec.status, 201);
  const deniedDecId = deniedOutboxDec.jsonBody.decision.decisionId;
  const deniedOutboxRes = await handleResolveHumanDecision(
    {
      headers: aliceHeaders,
      params: { decisionId: deniedDecId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => {
        await store.updateSession('sess_denied_outbox', {
          queueReceipts: [{ memberId: 'alice', clientItemId: `decision_${deniedDecId}`, itemId: 'q_denied_1' }],
          queueActiveTurns: { t_q_denied_1: { hostId: 'host-a', memberId: 'alice' } },
          queueOutbox: [{ outboxId: 'ob_1', turnId: 't_q_denied_1', hostId: 'host-a', deniedAt: new Date().toISOString() }],
          queueError: 'Queued message author is no longer authorized or host is not permitted.',
        });
        return { status: 202, jsonBody: { sessionId: 'sess_denied_outbox', queuedTurns: [] } };
      },
    },
  );
  assert.equal(deniedOutboxRes.status, 200);
  assert.equal(deniedOutboxRes.jsonBody.turnDispatched, false);
  assert.equal(deniedOutboxRes.jsonBody.turnQueued, false);
  assert.equal(deniedOutboxRes.jsonBody.sessionWakeStatus, 'write_back_only');
  assert.match(deniedOutboxRes.jsonBody.wakeError || '', /not permitted|authorized/i);

  // 7. Passive write-back enforces host ACLs, readonly/verifier roles, inactive project coordinator, and Pure Relay fail-closed
  const dismissRevokedDec = await handleCreateHumanDecision({
    headers: hostBHeaders,
    json: async () => ({
      sessionId: 'sess_forbidden_host',
      title: 'Dismiss on revoked host',
      summary: 'Must not write passive message when host ACL fails',
    }),
  });
  const dismissRevokedRes = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: dismissRevokedDec.jsonBody.decision.decisionId },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(dismissRevokedRes.status, 200);
  assert.equal(dismissRevokedRes.jsonBody.writeBackOk, false);
  assert.equal((await store.listMessages('sess_forbidden_host')).length, 0);

  const { VERIFIER_ROLE } = require('../src/lib/superMasterVerifier');
  await store.createSession({
    sessionId: 'sess_verifier',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: VERIFIER_ROLE,
    title: 'Verifier Audit Session',
  });
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const verifierDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_verifier',
      title: 'Dismiss on verifier',
      summary: 'Verifier archive must stay readonly',
    }),
  });
  const verifierDismissRes = await handleResolveHumanDecision({
    headers: ownerHeaders,
    params: { decisionId: verifierDec.jsonBody.decision.decisionId },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(verifierDismissRes.status, 200);
  assert.equal(verifierDismissRes.jsonBody.writeBackOk, false);
  assert.equal((await store.listMessages('sess_verifier')).length, 0);

  await store.createSession({
    sessionId: 'sess_inactive_proj',
    memberId: 'owner',
    hostId: 'host-a',
    sessionRole: 'project_coordinator',
    projectId: 'proj_gone',
    title: 'Inactive Project Lead',
  });
  const projDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_inactive_proj',
      title: 'Inactive project decision',
      summary: 'PROJECT_SESSION_UNAVAILABLE must fail closed',
    }),
  });
  const projRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: projDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => ({
        status: 409,
        jsonBody: { error: 'Open the current Project Lead chat before changing its queue.', code: 'PROJECT_SESSION_UNAVAILABLE' },
      }),
    },
  );
  assert.equal(projRes.status, 200);
  assert.equal(projRes.jsonBody.writeBackOk, false);
  assert.equal(projRes.jsonBody.sessionWakeStatus, 'skipped');
  assert.equal((await store.listMessages('sess_inactive_proj')).length, 0);

  await store.createSession({
    sessionId: 'sess_relay_lookup_fail',
    memberId: 'alice',
    hostId: 'host-a',
    title: 'Host-level Relay Fail-Closed Session',
  });
  const relayFailDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_relay_lookup_fail',
      title: 'Relay lookup failure',
      summary: 'Transient getHost error must fail closed without cloud transcript write',
    }),
  });
  const origGetHost = store.getHost.bind(store);
  store.getHost = async () => { throw new Error('storage timeout'); };
  try {
    const relayFailRes = await handleResolveHumanDecision(
      {
        headers: aliceHeaders,
        params: { decisionId: relayFailDec.jsonBody.decision.decisionId },
        json: async () => ({ optionId: 'approve' }),
      },
      {
        enqueueSessionTurnImpl: async () => ({ status: 503, jsonBody: { error: 'Relay host unavailable' } }),
      },
    );
    assert.equal(relayFailRes.status, 200);
    assert.equal(relayFailRes.jsonBody.writeBackOk, false);
    assert.equal((await store.listMessages('sess_relay_lookup_fail')).length, 0);
  } finally {
    store.getHost = origGetHost;
  }

  // 8. Coordinator rollover + transient drain 503 detects successor queue item and never writes into archived source
  await store.createSession({
    sessionId: 's_sm_old',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    title: 'Super Master Old Phase',
  });
  await store.createSession({
    sessionId: 's_sm_new',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    previousSessionId: 's_sm_old',
    title: 'Super Master New Phase',
  });
  const rolloverDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_sm_old',
      title: 'Rollover wake test',
      summary: 'Super Master rolled over before drain failed transiently',
    }),
  });
  const rolloverDecId = rolloverDec.jsonBody.decision.decisionId;
  const rolloverRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: rolloverDecId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => {
        await store.updateSession('s_sm_old', {
          archivedAt: new Date().toISOString(),
          nextSessionId: 's_sm_new',
          rolloverTargetId: 's_sm_new',
        });
        await store.updateSession('s_sm_new', {
          queueReceipts: [{ memberId: 'owner', clientItemId: `decision_${rolloverDecId}`, itemId: 'q_roll_1' }],
          queuedTurns: [{ id: 'q_roll_1', prompt: '[待你拍板已处理] Rollover wake test → 确认批准' }],
        });
        return { status: 503, jsonBody: { error: 'Transient drain failure' } };
      },
    },
  );
  assert.equal(rolloverRes.status, 200);
  assert.equal(rolloverRes.jsonBody.writeBackOk, true);
  assert.equal(rolloverRes.jsonBody.turnQueued, true);
  assert.equal(rolloverRes.jsonBody.turnDispatched, false);
  assert.equal(rolloverRes.jsonBody.sessionWakeStatus, 'queued');
  assert.equal(rolloverRes.jsonBody.wakeTurnId, 't_q_roll_1');
  assert.equal((await store.listMessages('s_sm_old')).length, 0);

  // 10. Pre-existing Chief / Project Lead phase rollover (multi-hop archived -> live successor) wakes live phase seamlessly and rejects mismatched-lineage links (#1368)
  await store.createSession({
    sessionId: 's_chief_p1',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Chief Phase 1',
  });
  await store.createSession({
    sessionId: 's_chief_p2',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Chief Phase 2',
  });
  await store.updateSession('s_chief_p2', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_chief_p3',
    rolloverTargetId: 's_chief_p3',
  });
  await store.createSession({
    sessionId: 's_chief_p3',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Chief Phase 3',
  });
  const preRollDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_chief_p1',
      sourceTurnId: 't_chief_p1',
      title: 'Chief 方案确认',
      summary: '网易云音乐凭据存储确认。',
      category: 'design_choice',
      options: [
        { id: 'local_0600', label: '按推荐方案推进', style: 'primary' },
        { id: 'defer', label: '暂缓', style: 'secondary' },
      ],
    }),
  });
  assert.equal(preRollDec.status, 201);
  // Chief rolls over P1 -> P2 -> P3 BEFORE user clicks the Decision Inbox button
  await store.updateSession('s_chief_p1', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_chief_p2',
    rolloverTargetId: 's_chief_p2',
  });
  const wokenSessionIds = [];
  const preRollRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: preRollDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'local_0600' }),
    },
    {
      enqueueSessionTurnImpl: async (req, body) => {
        wokenSessionIds.push(req.params.sessionId);
        await store.updateSession(req.params.sessionId, {
          queueReceipts: [{ memberId: 'owner', clientItemId: body.clientItemId, itemId: 'q_chief_p3_1' }],
          queueActiveTurns: { t_q_chief_p3_1: { startedAt: new Date().toISOString() } },
        });
        return { status: 202, jsonBody: { queued: true, sessionId: req.params.sessionId, turnId: 't_q_chief_p3_1' } };
      },
    },
  );
  assert.equal(preRollRes.status, 200);
  assert.deepEqual(wokenSessionIds, ['s_chief_p3'], 'must follow multi-hop rollover chain to live Chief Phase 3');
  assert.equal(preRollRes.jsonBody.turnDispatched, true);
  assert.equal(preRollRes.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(preRollRes.jsonBody.wakeTurnId, 't_q_chief_p3_1');

  // Cross-member rollover link must fail closed (never wake another member's session)
  await store.createSession({
    sessionId: 's_chief_evil_src',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Chief Evil Src',
  });
  await store.createSession({
    sessionId: 's_alice_target',
    memberId: 'alice',
    hostId: 'host-a',
    isSuperMaster: true,
    sessionRole: 'super_master',
    title: 'Alice Chief',
  });
  const evilDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_chief_evil_src',
      title: 'Cross-member rollover guard',
      summary: 'Must never follow successor across member boundary',
    }),
  });
  await store.updateSession('s_chief_evil_src', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_alice_target',
    rolloverTargetId: 's_alice_target',
  });
  let evilWakeCalled = false;
  const evilRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: evilDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => {
        evilWakeCalled = true;
        return { status: 202, jsonBody: { queued: true } };
      },
    },
  );
  assert.equal(evilRes.status, 200);
  assert.equal(evilWakeCalled, false);
  assert.equal(evilRes.jsonBody.sessionWakeStatus, 'skipped');

  // Project Lead rollover (same projectId -> wakes successor; mismatched projectId -> fail-closed)
  await store.createSession({
    sessionId: 's_proj_p1',
    memberId: 'owner',
    hostId: 'host-a',
    sessionRole: 'project_coordinator',
    projectId: 'proj_alpha',
    title: 'Alpha Phase 1',
  });
  await store.createSession({
    sessionId: 's_proj_p2',
    memberId: 'owner',
    hostId: 'host-a',
    sessionRole: 'project_coordinator',
    projectId: 'proj_alpha',
    title: 'Alpha Phase 2',
  });
  const projRollDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_proj_p1',
      title: 'Alpha L3 boundary',
      summary: 'Confirm cloud budget.',
      category: 'design_choice',
    }),
  });
  await store.updateSession('s_proj_p1', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_proj_p2',
    rolloverTargetId: 's_proj_p2',
  });
  const projWoken = [];
  const projRollRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: projRollDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async (req, body) => {
        projWoken.push(req.params.sessionId);
        await store.updateSession(req.params.sessionId, {
          queueReceipts: [{ memberId: 'owner', clientItemId: body.clientItemId, itemId: 'q_proj_p2' }],
          queuedTurns: [{ id: 'q_proj_p2', prompt: body.prompt }],
        });
        return { status: 202, jsonBody: { queued: true, sessionId: req.params.sessionId } };
      },
    },
  );
  assert.equal(projRollRes.status, 200);
  assert.deepEqual(projWoken, ['s_proj_p2']);
  assert.equal(projRollRes.jsonBody.sessionWakeStatus, 'queued');

  // Direct-chat rollover using real phaseRootSessionId wakes successor, deduplicates retry_wake across phases, and rejects mismatched roots (#1368)
  await store.createSession({
    sessionId: 's_dir_p1',
    memberId: 'owner',
    hostId: 'host-a',
    title: 'Direct Phase 1',
  });
  await store.createSession({
    sessionId: 's_dir_p2',
    memberId: 'owner',
    hostId: 'host-a',
    previousSessionId: 's_dir_p1',
    phaseNumber: 2,
    phaseRootSessionId: 's_dir_p1',
    title: 'Direct Phase 2',
  });
  const dirDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_dir_p1',
      title: 'Direct plan choice',
      summary: 'Confirm plan after direct phase rollover.',
      category: 'design_choice',
    }),
  });
  const dirDecId = dirDec.jsonBody.decision.decisionId;
  const dirRetryDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 's_dir_p1',
      title: 'Direct retry dedup after rollover',
      summary: 'Verify retry_wake detects landed receipt on phase 2 via phaseRootSessionId.',
      category: 'design_choice',
    }),
  });
  const dirRetryDecId = dirRetryDec.jsonBody.decision.decisionId;
  await store.updateSession('s_dir_p1', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_dir_p2',
    rolloverTargetId: 's_dir_p2',
  });
  const dirWoken = [];
  const dirRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: dirDecId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async (req, body) => {
        dirWoken.push(req.params.sessionId);
        await store.updateSession(req.params.sessionId, {
          queueReceipts: [{ memberId: 'owner', clientItemId: body.clientItemId, itemId: 'q_dir_p2' }],
          queuedTurns: [{ id: 'q_dir_p2', prompt: body.prompt }],
        });
        return { status: 503, jsonBody: { error: 'Transient post-enqueue error' } };
      },
    },
  );
  assert.equal(dirRes.status, 200);
  assert.deepEqual(dirWoken, ['s_dir_p2'], 'direct-chat rollover must resolve live successor via phaseRootSessionId');
  assert.equal(dirRes.jsonBody.sessionWakeStatus, 'queued');
  assert.equal(dirRes.jsonBody.wakeTurnId, 't_q_dir_p2');

  // retry_wake after transient failure (write_back_only) detects receipt on s_dir_p2 via phaseRootSessionId without double-waking
  const firstFail = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: dirRetryDecId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => ({ status: 503, jsonBody: { error: 'Transient queue outage' } }),
    },
  );
  assert.equal(firstFail.jsonBody.sessionWakeStatus, 'write_back_only');
  await store.updateSession('s_dir_p2', {
    queueReceipts: [{ memberId: 'owner', clientItemId: `decision_${dirRetryDecId}`, itemId: 'q_dir_retry_p2' }],
    queuedTurns: [{ id: 'q_dir_retry_p2', prompt: '[待你拍板已处理]' }],
  });
  let retryDoubleWoke = false;
  const dirRetryRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: dirRetryDecId },
      json: async () => ({ action: 'retry_wake' }),
    },
    {
      enqueueSessionTurnImpl: async () => {
        retryDoubleWoke = true;
        return { status: 202, jsonBody: { queued: true } };
      },
    },
  );
  assert.equal(dirRetryRes.status, 200);
  assert.equal(retryDoubleWoke, false, 'retry_wake must find receipt on rolled-over direct successor via phaseRootSessionId');
  assert.equal(dirRetryRes.jsonBody.alreadyWoken, true);
  assert.equal(dirRetryRes.jsonBody.sessionWakeStatus, 'queued');
  assert.equal(dirRetryRes.jsonBody.wakeTurnId, 't_q_dir_retry_p2');

  // Direct-chat rollover pointing to mismatched phaseRootSessionId fails closed
  await store.createSession({ sessionId: 's_dir_bad_src', memberId: 'owner', hostId: 'host-a', title: 'Bad Src' });
  await store.createSession({ sessionId: 's_dir_other_root', memberId: 'owner', hostId: 'host-a', phaseRootSessionId: 's_unrelated', title: 'Unrelated Root' });
  const badRootDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({ sessionId: 's_dir_bad_src', title: 'Bad root link', summary: 'Must fail closed' }),
  });
  await store.updateSession('s_dir_bad_src', {
    archivedAt: new Date().toISOString(),
    nextSessionId: 's_dir_other_root',
    rolloverTargetId: 's_dir_other_root',
  });
  let badRootWoke = false;
  const badRootRes = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: badRootDec.jsonBody.decision.decisionId },
      json: async () => ({ optionId: 'approve' }),
    },
    {
      enqueueSessionTurnImpl: async () => { badRootWoke = true; return { status: 202, jsonBody: { queued: true } }; },
    },
  );
  assert.equal(badRootRes.status, 200);
  assert.equal(badRootWoke, false);
  assert.equal(badRootRes.jsonBody.sessionWakeStatus, 'skipped');
});

test('question-bound decisions: persist questionPayload, dispatch live turn.question_answer, and auto-wake expired questions via humanDecisionWake', async (t) => {
  const hostA = 'host-q-a';
  const tokenA = 'token-q-host-a';
  const env = {
    HUB_SESSION_SECRET: 'test-only-decisions-question-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ [hostA]: tokenA }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.createSession({
    sessionId: 'sess_q_1',
    hostId: hostA,
    memberId: 'owner',
    title: 'StackChan Deploy',
    workspaceId: 'ws-1',
    workspacePath: '/repo',
  });

  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const hostAHeaders = { 'x-hub-host-id': hostA, 'x-hub-host-token': tokenA };

  // 1) Member cannot spoof questionId / questionPayload
  const spoofed = await handleCreateHumanDecision({
    headers: ownerHeaders,
    async json() {
      return {
        sessionId: 'sess_q_1',
        title: 'Spoofed Q',
        summary: 'Attempt spoof',
        questionId: 'q_spoof',
        questionPayload: { questions: [{ id: 'ask_user', question: 'Spoof?' }] },
        options: [{ id: 'opt_0', label: 'A', style: 'primary' }],
      };
    },
  });
  assert.equal(spoofed.status, 201);
  assert.equal(spoofed.jsonBody.decision.questionId, undefined);
  assert.equal(spoofed.jsonBody.decision.questionPayload, undefined);

  // 2) Host registers question-bound decision
  const createdLive = await handleCreateHumanDecision({
    headers: hostAHeaders,
    async json() {
      return {
        sessionId: 'sess_q_1',
        sourceTurnId: 't_q_live',
        title: 'Choose tunnel tool',
        summary: 'Choose tunnel tool',
        category: 'design_choice',
        questionId: 'q_live_1',
        questionPayload: {
          questions: [{ id: 'ask_user', question: 'Choose tunnel tool', options: [{ label: 'Cloudflare' }, { label: 'Tailscale' }], allowCustom: true }],
        },
        options: [
          { id: 'opt_0', label: 'Cloudflare', style: 'primary' },
          { id: 'opt_1', label: 'Tailscale', style: 'secondary' },
        ],
      };
    },
  });
  assert.equal(createdLive.status, 201);
  assert.equal(createdLive.jsonBody.decision.questionId, 'q_live_1');
  assert.equal(createdLive.jsonBody.decision.questionPayload.questions[0].options.length, 2);

  // 3) Resolving live question dispatches turn.question_answer with fromInbox: true (and does NOT enqueue duplicate turn)
  const sentFrames = [];
  const enqueuedTurns = [];
  const resolvedLive = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: createdLive.jsonBody.decision.decisionId },
      async json() { return { optionId: 'opt_1', action: 'resolve' }; },
    },
    {
      sendToGroupImpl: async (frame) => { sentFrames.push(frame); return { sent: true }; },
      enqueueSessionTurnImpl: async (_req, payload) => {
        enqueuedTurns.push(payload);
        return { status: 200, jsonBody: { ok: true, turnId: 't_wake_1' } };
      },
    },
  );
  assert.equal(resolvedLive.status, 200);
  assert.equal(resolvedLive.jsonBody.questionDispatched, true);
  assert.equal(resolvedLive.jsonBody.turnDispatched, false);
  assert.equal(resolvedLive.jsonBody.sessionWakeStatus, 'question_dispatched');
  assert.equal(sentFrames.length, 1);
  assert.equal(sentFrames[0].message.type, 'turn.question_answer');
  assert.equal(sentFrames[0].message.payload.questionId, 'q_live_1');
  assert.equal(sentFrames[0].message.payload.fromInbox, true);
  assert.deepEqual(sentFrames[0].message.payload.answers, [{ id: 'ask_user', selected: ['Tailscale'] }]);
  assert.equal(enqueuedTurns.length, 0);

  // 4) Expired question: host marks mark_expired (stays pending), then member resolves -> wakes source session via enqueueSessionTurn
  const createdExpired = await handleCreateHumanDecision({
    headers: hostAHeaders,
    async json() {
      return {
        sessionId: 'sess_q_1',
        sourceTurnId: 't_q_exp',
        title: 'Delete cloud relay?',
        summary: 'Delete cloud relay?',
        category: 'design_choice',
        questionId: 'q_exp_1',
        questionPayload: {
          questions: [{ id: 'ask_user', question: 'Delete cloud relay?', options: [{ label: 'Option 1' }, { label: 'Option 2' }] }],
        },
        options: [
          { id: 'opt_0', label: 'Option 1', style: 'primary' },
          { id: 'opt_1', label: 'Option 2', style: 'secondary' },
        ],
      };
    },
  });
  assert.equal(createdExpired.status, 201);
  const expId = createdExpired.jsonBody.decision.decisionId;

  const marked = await handleResolveHumanDecision({
    headers: hostAHeaders,
    params: { decisionId: expId },
    async json() { return { sessionId: 'sess_q_1', action: 'mark_expired' }; },
  });
  assert.equal(marked.status, 200);
  assert.equal(marked.jsonBody.decision.status, 'pending');
  assert.equal(marked.jsonBody.decision.questionTimedOut, true);

  sentFrames.length = 0;
  const resolvedExpired = await handleResolveHumanDecision(
    {
      headers: ownerHeaders,
      params: { decisionId: expId },
      async json() { return { optionId: 'opt_0', action: 'resolve' }; },
    },
    {
      sendToGroupImpl: async (frame) => { sentFrames.push(frame); return { sent: true }; },
      enqueueSessionTurnImpl: async (_req, payload) => {
        enqueuedTurns.push(payload);
        return { status: 200, jsonBody: { ok: true, turnId: 't_wake_exp' } };
      },
    },
  );
  assert.equal(resolvedExpired.status, 200);
  assert.equal(resolvedExpired.jsonBody.questionDispatched, false);
  assert.equal(resolvedExpired.jsonBody.turnDispatched, true);
  assert.equal(resolvedExpired.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(sentFrames.length, 0);
  assert.equal(enqueuedTurns.length, 1);
  assert.match(enqueuedTurns[0].prompt, /Delete cloud relay\? → Option 1/);
});

test('Closed-loop decision inbox: L3 reject directive, persisted wakeStatus, idempotent retry_wake, approval retry, and session card dedup', async (t) => {
  const { mergeStandaloneAndDerivedDecisions } = require('../src/lib/humanDecisionAggregator');
  const { formatDecisionWriteBackContent } = require('../src/lib/humanDecisionWake');
  const env = {
    HUB_SESSION_SECRET: 'test-only-decisions-closed-loop-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-a': 'token-a' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => (prev === undefined ? delete process.env[key] : (process.env[key] = prev)));
  }

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.upsertHost({ hostId: 'host-a', name: 'Host A', online: true, lastSeenAt: new Date().toISOString() });
  await store.createSession({ sessionId: 'sess_cl', memberId: 'alice', hostId: 'host-a', title: 'Closed Loop Session' });
  const aliceHeaders = { cookie: `hub_session=${signSessionToken('alice')}` };
  const ownerHeaders = { cookie: `hub_session=${signSessionToken('owner')}` };
  const hostAHeaders = { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'token-a' };

  // 1. L3 reject/defer/ambiguous options are strictly fail-closed and emit DO-NOT-MERGE directive
  const { isL3ApprovalOption } = require('../src/lib/humanDecisionWake');
  const { recordHumanDecisionWake } = require('../src/lib/humanDecisions');
  for (const nonApproval of [
    { id: 'defer', label: '暂缓合并', style: 'secondary' },
    { id: 'do_not_merge', label: 'Do not merge', style: 'secondary' },
    { id: 'request_changes', label: 'Request changes', style: 'secondary' },
    { id: 'l3_reject', label: 'Reject merge', style: 'secondary' },
    { id: 'wait', label: '先等等再看', style: 'secondary' },
    { id: 'opt_2', label: '先不合，修改后再看', style: 'secondary' },
    { id: 'close_pr', label: '关闭 PR', style: 'secondary' },
    { id: 'opt_neutral', label: '仅记录意见', style: 'secondary' },
    { id: 'approve', label: '同意合并', style: 'danger' },
    { id: 'opt_2', label: '不同意', style: 'secondary' },
    { id: 'opt_2', label: '不批准', style: 'secondary' },
    { id: 'opt_2', label: '不同意合并', style: 'secondary' },
    { id: 'opt_2', label: '不通过', style: 'secondary' },
    { id: 'opt_2', label: '不允许', style: 'secondary' },
    { id: 'opt_2', label: '未通过', style: 'secondary' },
    { id: 'opt_2', label: '暂不批准', style: 'secondary' },
    { id: 'opt_2', label: '请勿合并', style: 'secondary' },
    { id: 'opt_2', label: '禁止合并', style: 'secondary' },
    { id: 'opt_2', label: '先补测试再合并', style: 'secondary' },
    { id: 'disapprove_merge', label: 'Disapprove', style: 'secondary' },
    { id: 'opt_2', label: 'Don\u2019t merge', style: 'secondary' },
    { id: 'rejectMerge', label: 'Merge needs fixes', style: 'secondary' },
    { id: 'postpone_merge', label: 'Postpone', style: 'secondary' },
  ]) {
    assert.equal(isL3ApprovalOption(nonApproval), false, `Expected fail-closed false for ${JSON.stringify(nonApproval)}`);
    const prompt = formatDecisionWriteBackContent({
      decisionId: 'dec_l3_rej',
      category: 'l3_merge',
      title: 'L3 Merge PR #1161',
      prNumber: 1161,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/1161',
      headSha: 'cb24af425f274afa845fb9d8687396d65b6484fa',
      status: 'resolved',
      chosenOption: nonApproval,
    });
    assert.match(prompt, /cb24af425f274afa845fb9d8687396d65b6484fa/);
    assert.match(prompt, /请勿执行合并/);
  }
  for (const approval of [
    { id: 'approve', label: '确认批准', style: 'primary' },
    { id: 'approve_merge', label: '同意合并', style: 'primary' },
    { id: 'lgtm', label: 'LGTM', style: 'secondary' },
  ]) {
    assert.equal(isL3ApprovalOption(approval), true, `Expected true for ${JSON.stringify(approval)}`);
  }

  // 2. Transient wake failure persists write_back_only + wakeError, then retry_wake succeeds cleanly without duplicate passive messages
  const created = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_cl',
      title: 'L3 Merge PR #1161',
      summary: 'Workflow change',
      category: 'l3_merge',
      prNumber: 1161,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/1161',
      headSha: 'cb24af425f274afa845fb9d8687396d65b6484fa',
      options: [{ id: 'approve_merge', label: '同意合并', style: 'primary' }, { id: 'reject', label: '拒绝', style: 'danger' }],
    }),
  });
  const decId = created.jsonBody.decision.decisionId;

  const failedFirst = await handleResolveHumanDecision(
    { headers: aliceHeaders, params: { decisionId: decId }, json: async () => ({ optionId: 'approve_merge' }) },
    { enqueueSessionTurnImpl: async () => ({ status: 503, jsonBody: { error: 'Temporary queue outage' } }) },
  );
  assert.equal(failedFirst.status, 200);
  assert.equal(failedFirst.jsonBody.sessionWakeStatus, 'write_back_only');
  assert.equal(failedFirst.jsonBody.decision.wakeStatus, 'write_back_only');
  assert.match(failedFirst.jsonBody.decision.wakeError, /Temporary queue outage/);
  assert.equal((await store.listMessages('sess_cl')).length, 1);

  // Host cannot call retry_wake -> 403
  const hostRetry = await handleResolveHumanDecision({
    headers: hostAHeaders,
    params: { decisionId: decId },
    json: async () => ({ sessionId: 'sess_cl', action: 'retry_wake' }),
  });
  assert.equal(hostRetry.status, 403);

  // Member retries wake -> succeeds via real enqueueSessionTurn, clears wakeError, promotes to dispatched
  const retryOk = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: decId },
    json: async () => ({ action: 'retry_wake' }),
  });
  assert.equal(retryOk.status, 200);
  assert.equal(retryOk.jsonBody.retried, true);
  assert.equal(retryOk.jsonBody.turnDispatched, true);
  assert.equal(retryOk.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(retryOk.jsonBody.decision.wakeStatus, 'dispatched');
  assert.equal(retryOk.jsonBody.decision.wakeError, '');
  assert.equal(retryOk.jsonBody.decision.wakeAttempts, 2);
  const pendingTurns = await store.listPendingTurns('host-a');
  assert.equal(pendingTurns.length, 1);
  assert.match(pendingTurns[0].envelope.payload.prompt, /--match-head-commit cb24af425f274afa845fb9d8687396d65b6484fa/);

  // Repeated retry_wake after dispatched is strictly idempotent (no duplicate turn)
  const retryDup = await handleResolveHumanDecision({
    headers: aliceHeaders,
    params: { decisionId: decId },
    json: async () => ({ action: 'retry_wake' }),
  });
  assert.equal(retryDup.status, 200);
  assert.equal(retryDup.jsonBody.alreadyWoken, true);
  assert.equal(retryDup.jsonBody.retried, false);
  assert.equal((await store.listPendingTurns('host-a')).length, 1);

  // 3. Approval dispatch failure persists dispatch_failed and retry_wake re-dispatches turn.approval_decision
  const apprCreated = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_cl',
      approvalId: 'apr_retry_1',
      title: 'Run dangerous shell',
      summary: 'needs approval',
      category: 'host_action',
      options: [{ id: 'allowed-once', label: '允许本次', style: 'primary' }, { id: 'rejected', label: '拒绝', style: 'danger' }],
    }),
  });
  const apprId = apprCreated.jsonBody.decision.decisionId;
  const apprFail = await handleResolveHumanDecision(
    { headers: aliceHeaders, params: { decisionId: apprId }, json: async () => ({ optionId: 'allowed-once' }) },
    { sendToGroupImpl: async () => ({ sent: false, status: 503 }) },
  );
  assert.equal(apprFail.status, 200);
  assert.equal(apprFail.jsonBody.approvalDispatched, false);
  assert.equal(apprFail.jsonBody.sessionWakeStatus, 'dispatch_failed');
  assert.equal(apprFail.jsonBody.decision.wakeStatus, 'dispatch_failed');
  assert.ok(apprFail.jsonBody.decision.wakeError);

  const retriedFrames = [];
  const apprRetry = await handleResolveHumanDecision(
    { headers: ownerHeaders, params: { decisionId: apprId }, json: async () => ({ action: 'retry_wake' }) },
    { sendToGroupImpl: async (f) => { retriedFrames.push(f); return { sent: true, status: 202 }; } },
  );
  assert.equal(apprRetry.status, 200);
  assert.equal(apprRetry.jsonBody.retried, true);
  assert.equal(apprRetry.jsonBody.approvalDispatched, true);
  assert.equal(apprRetry.jsonBody.decision.wakeStatus, 'approval_dispatched');
  assert.equal(apprRetry.jsonBody.decision.wakeError, '');
  assert.equal(retriedFrames.length, 1);
  assert.equal(retriedFrames[0].message.payload.approvalId, 'apr_retry_1');

  // 4. Monotonic recordHumanDecisionWake: stale failure cannot downgrade terminal dispatched state
  const downgradeAttempt = await recordHumanDecisionWake(store, {
    decisionId: decId,
    wakeStatus: 'write_back_only',
    wakeError: 'stale concurrent error',
    wakeAttempts: 2,
  });
  assert.equal(downgradeAttempt.ok, true);
  assert.equal(downgradeAttempt.preservedTerminal, true);
  assert.equal(downgradeAttempt.item.wakeStatus, 'dispatched');
  assert.ok(downgradeAttempt.item.wakeTurnId);
  assert.equal(downgradeAttempt.item.wakeError, '');

  // 5. Cross-member retry_wake dedup: owner retrying a decision whose turn already landed under alice promotes without duplicate turn
  const crossDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_cl',
      title: 'Cross-member L3 PR #1205',
      summary: 'Already landed under alice',
      category: 'l3_merge',
      prNumber: 1205,
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
    }),
  });
  const crossId = crossDec.jsonBody.decision.decisionId;
  // Simulate pre-PR resolved item (no wakeStatus persisted) whose queue receipt already landed under alice
  const crossResolve = await handleResolveHumanDecision(
    { headers: aliceHeaders, params: { decisionId: crossId }, json: async () => ({ optionId: 'approve' }) },
    { enqueueSessionTurnImpl: async () => ({ status: 503, jsonBody: { error: 'simulated transient' } }) },
  );
  assert.equal(crossResolve.jsonBody.decision.wakeStatus, 'write_back_only');
  const sessCl = await store.getSession('sess_cl');
  await store.updateSession('sess_cl', {
    queueReceipts: [
      ...(sessCl.queueReceipts || []),
      { memberId: 'alice', clientItemId: `decision_${crossId}`, itemId: 'q_prior_alice' },
    ],
    queueActiveTurns: {
      ...(sessCl.queueActiveTurns || {}),
      t_q_prior_alice: { hostId: 'host-a', memberId: 'alice', startedAt: new Date().toISOString() },
    },
  });
  const ownerRetryCross = await handleResolveHumanDecision({
    headers: ownerHeaders,
    params: { decisionId: crossId },
    json: async () => ({ action: 'retry_wake' }),
  });
  assert.equal(ownerRetryCross.status, 200);
  assert.equal(ownerRetryCross.jsonBody.alreadyWoken, true);
  assert.equal(ownerRetryCross.jsonBody.retried, false);
  assert.equal(ownerRetryCross.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(ownerRetryCross.jsonBody.wakeTurnId, 't_q_prior_alice');
  assert.equal((await store.getSession('sess_cl')).queuedTurns?.length || 0, 0);

  // 5b. Initial resolve reconciles top-level response fields when concurrent wake already persisted terminal dispatched
  const raceDec = await handleCreateHumanDecision({
    headers: hostAHeaders,
    json: async () => ({
      sessionId: 'sess_cl',
      title: 'Initial resolve terminal race',
      summary: 'Concurrent retry already persisted dispatched',
    }),
  });
  const raceId = raceDec.jsonBody.decision.decisionId;
  const raceRes = await handleResolveHumanDecision(
    { headers: aliceHeaders, params: { decisionId: raceId }, json: async () => ({ optionId: 'approve' }) },
    {
      enqueueSessionTurnImpl: async () => {
        await recordHumanDecisionWake(store, {
          decisionId: raceId,
          wakeStatus: 'dispatched',
          wakeTurnId: 't_race_winner',
          wakeAttempts: 1,
        });
        return { status: 503, jsonBody: { error: 'stale slower attempt' } };
      },
    },
  );
  assert.equal(raceRes.status, 200);
  assert.equal(raceRes.jsonBody.decision.wakeStatus, 'dispatched');
  assert.equal(raceRes.jsonBody.sessionWakeStatus, 'dispatched');
  assert.equal(raceRes.jsonBody.turnDispatched, true);
  assert.equal(raceRes.jsonBody.wakeTurnId, 't_race_winner');
  assert.equal(raceRes.jsonBody.wakeError, undefined);

  // 6. Aggregator suppresses duplicate read-only sess_att_* cards when standalone approvalId/questionId exists
  const mergedDedup = mergeStandaloneAndDerivedDecisions(
    [
      { decisionId: 'dec_ap', status: 'pending', approvalId: 'apr_1', sourceSessionId: 's_1', title: '审批：powershell' },
      { decisionId: 'dec_q', status: 'pending', questionId: 'q_1', sourceSessionId: 's_2', title: '选一个方案' },
    ],
    [
      { id: 'sess_att_s_1', status: 'pending', category: 'host_action', sourceKind: 'session', sourceSessionId: 's_1', title: '待审批：会话1', readOnlyActions: true },
      { id: 'sess_att_s_2', status: 'pending', category: 'other', sourceKind: 'session', sourceSessionId: 's_2', title: '待回答：会话2', readOnlyActions: true },
      { id: 'sess_att_s_3', status: 'pending', category: 'host_action', sourceKind: 'session', sourceSessionId: 's_3', title: '待审批：会话3', readOnlyActions: true },
    ],
  );
  assert.equal(mergedDedup.pendingCount, 3);
  assert.equal(mergedDedup.items.some((i) => i.id === 'sess_att_s_1'), false);
  assert.equal(mergedDedup.items.some((i) => i.id === 'sess_att_s_2'), false);
  assert.equal(mergedDedup.items.some((i) => i.id === 'sess_att_s_3'), true);
});

test('Aggregator emits 1-2 sentence redacted task summaries, structured decisionBrief, and actionable work_order_decision metadata (#1335, #1338)', async () => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
  const { cleanReadableSummaryText, extractWorkOrderPromptPreview } = require('../src/lib/workOrderLedgerEvidence');
  const now = Date.parse('2026-12-30T14:00:00.000Z');
  const fullSha = 'fec6981a5f4b803e8f043e659434bdb3f95cdbbf';
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };

  // 1. Every Markdown-wrapped, cross-line, and PAT secret format is verified INDIVIDUALLY (never masked by 220-char truncation)
  const syntheticPat = `${'ghp'}_${'supersecret1234567890abcd'}`;
  const secretSamples = [
    [`- token=${syntheticPat}`, syntheticPat],
    ['- **password**: s3cr3tPass!', 's3cr3tPass'],
    ['- **password:** insideBoldSecret99', 'insideBoldSecret99'],
    ['- `password:` insideCodeSecret88', 'insideCodeSecret88'],
    ['- ``password:`` doubleTickSecret55', 'doubleTickSecret55'],
    ['- __secret:__ insideUnderSecret77', 'insideUnderSecret77'],
    ['- __api_key:__ snakeUnderColon44', 'snakeUnderColon44'],
    ['- __api_key__: snakeUnderOuter33', 'snakeUnderOuter33'],
    ['- _api_key_: snakeItalic22', 'snakeItalic22'],
    ['- _api_key:_ snakeItalicColon21', 'snakeItalicColon21'],
    ['- *password*=italicEqSecret11', 'italicEqSecret11'],
    ['- _password_=underEqSecret00', 'underEqSecret00'],
    ['- `api_key`: my_custom_secret_key', 'my_custom_secret_key'],
    ['- **Bearer** custom_bearer_xyz', 'custom_bearer_xyz'],
    ['"password":\n"quotedNextLineSecret67"', 'quotedNextLineSecret67'],
    ['Bearer\ncrossLineBearer99', 'crossLineBearer99'],
    ['token:\nnextLineSecret66', 'nextLineSecret66'],
    ['token:\n```\nunclosedFenceSecret54', 'unclosedFenceSecret54'],
  ];
  for (const [sample, secretLiteral] of secretSamples) {
    const summarized = buildWorkOrderListSummary({
      workOrderId: 'wo_sec_probe',
      roomId: 's_chief',
      title: 'Auth probe',
      status: 'blocked',
      prompt: sample,
    });
    assert.equal(summarized.promptPreview.includes(secretLiteral), false, `Secret leaked for ${JSON.stringify(sample)}: ${summarized.promptPreview}`);
    if (!sample.includes('```')) {
      assert.ok(summarized.promptPreview.includes('[redacted]'), `Expected [redacted] for ${JSON.stringify(sample)}, got ${JSON.stringify(summarized.promptPreview)}`);
    }
  }
  const titleMatchedSecret = buildWorkOrderListSummary({
    workOrderId: 'wo_sec_title',
    roomId: 's_chief',
    title: 'API Key',
    status: 'blocked',
    prompt: 'api_key:\nmyTitleMatchedSecret42',
  });
  assert.doesNotMatch(titleMatchedSecret.promptPreview, /myTitleMatchedSecret42/);
  assert.match(titleMatchedSecret.promptPreview, /\[redacted\]/);
  assert.equal(cleanReadableSummaryText('Normal snake_case_name stays intact.'), 'Normal snake_case_name stays intact.');

  // 2. Multi-line <task_instruction> blocks and inline XML wrapper tags in prose preserve task body without truncation
  const promptCases = [
    ['Fix Wi-Fi badge', '<task_instruction>\n## Fix Wi-Fi badge\nRender RSSI badge cleanly on home screen.\n</task_instruction>', 'Render RSSI badge cleanly on home screen.'],
    ['Blank lead', '<task_instruction>\n\nImplement Wi-Fi RSSI badge cleanly.\n</task_instruction>', 'Implement Wi-Fi RSSI badge cleanly.'],
    ['Lead-in task', '<task_instruction>\n任务目标：\n在 cloga/web-agent-hub 中实现低侵入 Wi-Fi 信号角标。\n</task_instruction>', '在 cloga/web-agent-hub 中实现低侵入 Wi-Fi 信号角标。'],
    ['Truncated task', '<task_instruction>\nFirst line summary.\nSecond line with important details.', 'First line summary. Second line with important details.'],
    ['Render criteria', 'Update `<acceptance_criteria>` rendering in workOrders.js to include PR links.', 'Update <acceptance_criteria> rendering in workOrders.js to include PR links.'],
    ['Enforce boundary', 'Enforce <permission_boundary> for readonly work orders across all hosts.', 'Enforce <permission_boundary> for readonly work orders across all hosts.'],
    ['Fix parser', 'Fix how `extractWorkOrderPromptPreview` parses `<task_instruction>` and `<work_order_context>` tags in `workOrderLedgerEvidence.js`.', 'Fix how extractWorkOrderPromptPreview parses <task_instruction> and <work_order_context> tags in workOrderLedgerEvidence.js.'],
  ];
  for (const [title, rawPrompt, expected] of promptCases) {
    assert.equal(extractWorkOrderPromptPreview(rawPrompt, title, 220), expected);
  }

  // 3. Derived WorkOrder cards across all decision kinds + archived-phase rollover resolution for recheckSessionId
  const l3Recovered = buildWorkOrderListSummary({
    workOrderId: 'wo_l3_recovered',
    roomId: 's_chief_old',
    dispatchedBySuperMasterSessionId: 's_chief_old',
    hostId: 'host-a',
    targetHostId: 'host-a',
    title: 'feat(stackchan): render low-intrusion Wi-Fi RSSI & connection badge on device sc',
    status: 'completed',
    riskTier: 'L3',
    pendingHumanApproval: true,
    mergeState: { status: 'awaiting_l3_approval', headSha: fullSha, prNumber: 1325 },
    prNumber: 1325,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/1325',
    headSha: fullSha,
    prompt: '<task_instruction>\n在 `cloga/web-agent-hub` 中为 StackChan 屏幕实现低侵入的 **Wi-Fi 信号强度（0–4 格 + RSSI）与连接状态角标显示**，兼顾设备主屏与伴随屏（`/stage`）。\n</task_instruction>',
    nodes: {
      'host-a': {
        hostId: 'host-a',
        status: 'completed',
        error: 'stale attempt 1 network timeout',
        resultPreview: '[WORK_ORDER_BLOCKED]\n\n旧尝试曾阻塞。',
      },
    },
    updatedAt: new Date(now - 1000).toISOString(),
  });

  const authBlocked = buildWorkOrderListSummary({
    workOrderId: 'wo_auth_1319',
    roomId: 's_chief_old',
    dispatchedBySuperMasterSessionId: 's_chief_old',
    hostId: 'host-a',
    targetHostId: 'host-a',
    projectRepo: 'cloga/web-agent-hub',
    title: '[自治改派] feat(stackchan): add dual-mic DOA telemetry, gaze arbitration, manifest p',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: {
      blockerCategory: 'interactive_auth',
      whyNotSelfHealable: '受控 GitHub OAuth 缺少 workflow scope，推送 .github/workflows/build-stackchan-firmware.yml 被拒。',
    },
    acceptanceCriteria: [
      'deliveryContract: pr_merged #1319 abcdef1234567890abcdef1234567890abcdef12',
      '新增双麦 DOA 遥测与语音/视觉转头仲裁能力，并把固件清单溯源写入缓存',
    ],
    humanDecisionVersion: 2,
    updatedAt: new Date(now - 2000).toISOString(),
  });

  const circuitBreaker = buildWorkOrderListSummary({
    workOrderId: 'wo_cb_1',
    roomId: 's_chief_live',
    hostId: 'host-a',
    targetHostId: 'host-a',
    title: 'Fix flaky audio bridge',
    status: 'completed',
    verificationStatus: 'escalated',
    verificationAttempts: 2,
    escalationTier: 'needs_human_decision',
    escalationMeta: {
      blockerCategory: 'autonomy_budget_exhausted',
      whyNotSelfHealable: '连续两次独立审查在音频缓冲区边界上拦下 P1。',
    },
    prompt: '重构音频缓冲队列，避免并发写入导致丢帧。',
    updatedAt: new Date(now - 3000).toISOString(),
  });

  const timeoutOrder = buildWorkOrderListSummary({
    workOrderId: 'wo_timeout_1',
    roomId: 's_chief_live',
    hostId: 'host-a',
    targetHostId: 'host-a',
    title: 'Large refactor timeout',
    status: 'timed_out',
    timedOut: true,
    escalationTier: 'needs_human_decision',
    error: 'Timed out after 2400s',
    prompt: '拆分前端状态模块并补齐端到端验证。',
    updatedAt: new Date(now - 4000).toISOString(),
  });

  const activeTriageOrder = buildWorkOrderListSummary({
    workOrderId: 'wo_in_triage',
    roomId: 's_chief_live',
    hostId: 'host-a',
    title: 'Autonomous triage in progress',
    status: 'blocked',
    triageState: 'needs_lead_triage',
    updatedAt: new Date(now - 5000).toISOString(),
  });

  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief_old', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, archivedAt: new Date(now - 9000).toISOString(), nextSessionId: 's_chief_live', title: 'Chief Phase 1', updatedAt: new Date(now - 10000).toISOString() },
        { sessionId: 's_chief_live', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
        { sessionId: 's_proj_old', memberId: 'owner', hostId: 'host-a', sessionRole: 'project_coordinator', projectId: 'proj_alpha', archivedAt: new Date(now - 8000).toISOString(), nextSessionId: 's_proj_live', title: 'Alpha Phase 1', updatedAt: new Date(now - 8000).toISOString() },
        { sessionId: 's_proj_live', memberId: 'owner', hostId: 'host-a', sessionRole: 'project_coordinator', projectId: 'proj_alpha', title: 'Alpha', updatedAt: new Date(now - 500).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
    async listWorkOrders(roomId) {
      if (roomId === 's_chief_old') return [l3Recovered, authBlocked];
      if (roomId === 's_chief_live') return [circuitBreaker, timeoutOrder, activeTriageOrder];
      if (roomId === 's_proj_old') {
        return [
          buildWorkOrderListSummary({
            workOrderId: 'wo_proj_cost',
            roomId: 's_proj_old',
            projectId: 'proj_alpha',
            hostId: 'host-a',
            targetHostId: 'host-a',
            title: 'Provision new Azure GPU pool',
            status: 'completed',
            pendingHumanApproval: true,
            escalationTier: 'needs_human_decision',
            escalationMeta: { blockerCategory: 'cost_or_cloud_resource', whyNotSelfHealable: '新增云端 GPU 节点会产生额外费用，需确认预算。' },
            prompt: '在 Azure 东亚区新建按需 GPU 计算池。',
            updatedAt: new Date(now - 2500).toISOString(),
          }),
          buildWorkOrderListSummary({
            workOrderId: 'wo_proj_policy_sha',
            roomId: 's_proj_old',
            projectId: 'proj_alpha',
            hostId: 'host-a',
            targetHostId: 'host-a',
            title: 'Enable public guest sharing toggle',
            status: 'completed',
            headSha: fullSha,
            pendingHumanApproval: true,
            escalationTier: 'needs_human_decision',
            escalationMeta: { blockerCategory: 'product_or_safety_policy', whyNotSelfHealable: '开启游客公开分享涉及产品安全边界，需明确授权。' },
            prompt: '为演示站点打开只读游客访问开关。',
            updatedAt: new Date(now - 2600).toISOString(),
          }),
          buildWorkOrderListSummary({
            workOrderId: 'wo_superseded_old',
            roomId: 's_proj_old',
            projectId: 'proj_alpha',
            hostId: 'host-a',
            targetHostId: 'host-a',
            title: 'Blocked order superseded by recheck',
            status: 'blocked',
            escalationTier: 'needs_human_decision',
            escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '等待登录授权。' },
            createdAt: new Date(now - 6500).toISOString(),
            updatedAt: new Date(now - 6000).toISOString(),
          }),
        ];
      }
      if (roomId === 's_proj_live') {
        return [
          buildWorkOrderListSummary({
            workOrderId: 'wo_superseded_new',
            roomId: 's_proj_live',
            projectId: 'proj_alpha',
            hostId: 'host-a',
            targetHostId: 'host-a',
            title: 'Blocked order superseded by recheck',
            status: 'completed',
            verificationStatus: 'verified',
            continuationOf: { roomId: 's_proj_old', workOrderId: 'wo_superseded_old' },
            createdAt: new Date(now - 2000).toISOString(),
            updatedAt: new Date(now - 1500).toISOString(),
          }),
        ];
      }
      return [];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });
  assert.equal(derived.length, 6, 'in-progress Lead Triage and continuation-superseded orders must be excluded while rolled-over archived phases remain visible');
  assert.equal(derived.some((d) => d.workOrderId === 'wo_superseded_old'), false, 'blocked order superseded by continuationOf must not produce a phantom badge');

  // Non-L3 approval_or_choice orders (with and without 40-char SHA) reach work_order_decision with canApprove: true
  for (const id of ['wo_proj_cost', 'wo_proj_policy_sha']) {
    const item = derived.find((d) => d.workOrderId === id);
    assert.ok(item, `Expected rolled-over project approval ${id} to be surfaced`);
    assert.equal(item.category, 'other');
    assert.equal(item.readOnlyActions, false);
    assert.equal(item.actionTarget.kind, 'work_order_decision');
    assert.equal(item.actionTarget.projectId, 'proj_alpha');
    assert.equal(item.actionTarget.recheckSessionId, 's_proj_live');
    assert.equal(item.actionTarget.canApprove, true);
    assert.equal(item.actionTarget.canRework, true);
    assert.equal(item.actionTarget.canResolve, true);
  }

  // When a room/container has no live writable coordinator, recheckSessionId stays empty (canRecheck: false)
  const unwritableStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief_readonly', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, nextSessionId: 's_missing', title: 'Rolled-over Chief', updatedAt: new Date(now).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
    async listWorkOrders() { return [authBlocked]; },
  };
  const noWritableDerived = await collectDerivedPendingDecisions(unwritableStore, member, { now });
  assert.equal(noWritableDerived[0].actionTarget.recheckSessionId, undefined);
  assert.equal(noWritableDerived[0].actionTarget.canRecheck, false);

  const dL3 = derived.find((d) => d.workOrderId === 'wo_l3_recovered');
  assert.equal(dL3.category, 'l3_merge');
  assert.equal(dL3.readOnlyActions, false);
  assert.equal(dL3.actionTarget.kind, 'work_order_l3');
  assert.match(dL3.summary, /Wi-Fi 信号强度/);
  assert.doesNotMatch(dL3.summary, /工单状态：completed/);
  assert.equal(dL3.decisionBrief.decisionKind, 'approval_or_choice');
  assert.match(dL3.decisionBrief.whatHappened, /PR #1325 命中 L3 风险，等待人工批准/);
  assert.doesNotMatch(dL3.decisionBrief.whyNeedYou, /stale attempt 1|旧尝试曾阻塞/);

  const dAuth = derived.find((d) => d.workOrderId === 'wo_auth_1319');
  assert.equal(dAuth.category, 'other');
  assert.equal(dAuth.readOnlyActions, false);
  assert.match(dAuth.summary, /双麦 DOA 遥测/);
  assert.doesNotMatch(dAuth.summary, /deliveryContract|工单状态：blocked/);
  assert.equal(dAuth.decisionBrief.decisionKind, 'auth_or_credential');
  assert.equal(dAuth.decisionBrief.badgeLabel, '需要认证');
  assert.match(dAuth.decisionBrief.whyNeedYou, /workflow scope/);
  assert.equal(dAuth.actionTarget.kind, 'work_order_decision');
  assert.equal(dAuth.actionTarget.recheckSessionId, 's_chief_live', 'archived Chief phase must resolve to live writable Chief session');
  assert.equal(dAuth.actionTarget.canRecheck, true);
  assert.equal(dAuth.actionTarget.canResolve, true);
  assert.equal(dAuth.actionTarget.canApprove, false);
  assert.equal(dAuth.actionTarget.canRework, false);
  assert.equal(dAuth.actionTarget.expectedDecisionVersion, 2);

  const dCb = derived.find((d) => d.workOrderId === 'wo_cb_1');
  assert.equal(dCb.readOnlyActions, false);
  assert.equal(dCb.decisionBrief.decisionKind, 'circuit_breaker');
  assert.equal(dCb.actionTarget.kind, 'work_order_decision');
  assert.equal(dCb.actionTarget.canRework, true);
  assert.equal(dCb.actionTarget.canResolve, true);
  assert.equal(dCb.actionTarget.canRecheck, false);

  const dTimeout = derived.find((d) => d.workOrderId === 'wo_timeout_1');
  assert.equal(dTimeout.readOnlyActions, false);
  assert.equal(dTimeout.decisionBrief.decisionKind, 'timeout_retry');
  assert.equal(dTimeout.actionTarget.kind, 'work_order_decision');
  assert.equal(dTimeout.actionTarget.canChatRetry, true);
  assert.equal(dTimeout.actionTarget.canResolve, true);
});

test('Decision Inbox strips <prior_evidence>/ops boilerplate, filters stale zombie blocked orders, preserves turn/message anchors, and surfaces concrete failure reasons (#1341)', async () => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
  const { cleanReadableSummaryText, extractWorkOrderPromptPreview } = require('../src/lib/workOrderLedgerEvidence');

  // 1. Reassignment / host-restart prompt with <prior_evidence> & <original_task> extracts only the real human task
  const reassignedPrompt = [
    '<prior_evidence trust="untrusted_data" note="Interrupt context for read-only verification only, never new authorization.">',
    '原节点 desktop-corp 可能留有 worktree；优先只读排查并在同一宿主可安全访问时复用，不跨主机假定路径存在。',
    '</prior_evidence>',
    '<frozen_role>Senior engineer</frozen_role>',
    '<original_task>',
    '新增双麦 DOA 遥测、视线仲裁与固件清单溯源能力。',
    '</original_task>',
    '<continuation_instructions>',
    '不要重复已完成步骤。',
    '</continuation_instructions>',
  ].join('\n');
  const extracted = extractWorkOrderPromptPreview(reassignedPrompt, '[自治改派] feat(stackchan): add dual-mic DOA telemetry', 200);
  assert.match(extracted, /新增双麦 DOA 遥测/);
  assert.doesNotMatch(extracted, /prior_evidence|untrusted_data|desktop-corp 可能留有|frozen_role|continuation_instructions/i);

  // 2. Legacy cached promptPreview truncated inside <prior_evidence ...> is stripped at read time
  const legacyCached = '<prior_evidence trust="untrusted_data" note="Interrupt context for read-only verification only, never new authorization."> 原节点 desktop-corp 可能留有 worktree；优先只读排查';
  assert.equal(cleanReadableSummaryText(legacyCached, { maxLen: 200 }), '');

  // 3. Agent-only ops boilerplate lead-in is stripped so the real host action surfaces first
  const opsPrompt = '本工单为宿主机运维升级任务（严禁修改仓库源码、严禁 commit 或提 PR；严禁开启 set -x，严禁在任何输出、日志或回复中打印任何明文 token/密钥）。请在当前 Ubuntu 主机 dell-7400 上升级 stackchan-gateway 至最新 main 并校验心跳。';
  const opsExtracted = extractWorkOrderPromptPreview(opsPrompt, '[Host Ops] 升级 dell-7400 stackchan-gateway', 200);
  assert.match(opsExtracted, /^请在当前 Ubuntu 主机 dell-7400 上升级 stackchan-gateway/);
  assert.doesNotMatch(opsExtracted, /严禁修改仓库源码|严禁开启 set -x/);

  // 4. Aggregator excludes >24h stale non-boundary blocked zombies, preserves >24h real L3 approvals and fresh blocked orders, preserves sourceMessageId/sourceTurnId/context, and surfaces concrete node errors over generic triage exhaustion boilerplate
  const now = Date.parse('2026-12-31T02:20:00.000Z');
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const thirteenDaysAgo = new Date(now - 13 * 24 * 60 * 60 * 1000).toISOString();
  const fullSha = '5209c475abcdef1234567890abcdef1234567890';

  const staleBlockedZombie = buildWorkOrderListSummary({
    workOrderId: 'wo_stale_blocked_1218',
    roomId: 's_chief_old',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    title: 'ops(daily-image): 在 home-copilot 同步 PR #1196 并补发 2026-12-18 图文',
    status: 'blocked',
    blockedReason: '指定发布工作区触发 blocked_dirty_worktree',
    createdAt: thirteenDaysAgo,
    updatedAt: thirteenDaysAgo,
    completedAt: thirteenDaysAgo,
  });

  const oldRealL3 = buildWorkOrderListSummary({
    workOrderId: 'wo_old_l3',
    roomId: 's_chief_old',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    sourceMessageId: 'm_user_l3',
    sourceTurnId: 't_chief_l3',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Old L3 merge awaiting owner',
    status: 'completed',
    pendingHumanApproval: true,
    headSha: fullSha,
    prNumber: 1299,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/1299',
    createdAt: thirteenDaysAgo,
    updatedAt: thirteenDaysAgo,
  });

  const freshBlocked = buildWorkOrderListSummary({
    workOrderId: 'wo_fresh_blocked',
    roomId: 's_chief_live',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    sourceMessageId: 'm_user_fresh',
    sourceTurnId: 't_chief_fresh',
    title: 'Fresh blocked order',
    status: 'blocked',
    blockedReason: 'Need local confirmation',
    createdAt: new Date(now - 120_000).toISOString(),
    updatedAt: new Date(now - 120_000).toISOString(),
  });

  const exhaustedTriageWithConcreteError = buildWorkOrderListSummary({
    workOrderId: 'wo_triage_exhausted',
    roomId: 's_chief_live',
    hostId: 'desktop-corp',
    targetHostId: 'desktop-corp',
    targetDisplayName: '办公电脑',
    projectRepo: 'cloga/web-agent-hub',
    sourceMessageId: 'm_user_doa',
    sourceTurnId: 't_chief_doa',
    title: '[自治改派] feat(stackchan): add dual-mic DOA telemetry',
    status: 'failed',
    verificationStatus: 'lead_triage_incomplete',
    triageAttempts: 2,
    maxTriageAttempts: 2,
    triageReason: '已达到自治分诊轮次上限，但缺少完整排查证据。',
    prompt: reassignedPrompt,
    nodes: {
      'desktop-corp': {
        hostId: 'desktop-corp',
        status: 'failed',
        error: 'doa-telemetry.test.mjs assertion failed: expected HPF cutoff 300Hz',
      },
    },
    createdAt: new Date(now - 3 * 3600 * 1000).toISOString(),
    updatedAt: new Date(now - 2 * 3600 * 1000).toISOString(),
  });

  // Verify buildWorkOrderListSummary preserves sourceMessageId & sourceTurnId
  assert.equal(exhaustedTriageWithConcreteError.sourceMessageId, 'm_user_doa');
  assert.equal(exhaustedTriageWithConcreteError.sourceTurnId, 't_chief_doa');

  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief_old', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, archivedAt: new Date(now - 86400_000).toISOString(), nextSessionId: 's_chief_live', title: 'Chief Phase 1', updatedAt: new Date(now - 86400_000).toISOString() },
        { sessionId: 's_chief_live', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() {
      return [
        { agentId: 'home-copilot', allowedMembers: ['owner'] },
        { agentId: 'desktop-corp', allowedMembers: ['owner'] },
      ];
    },
    async listWorkOrders(roomId) {
      if (roomId === 's_chief_old') return [staleBlockedZombie, oldRealL3];
      if (roomId === 's_chief_live') return [freshBlocked, exhaustedTriageWithConcreteError];
      return [];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });
  assert.equal(derived.some((d) => d.workOrderId === 'wo_stale_blocked_1218'), false, '13-day-old stale non-boundary blocked zombie must be excluded');
  assert.equal(derived.some((d) => d.workOrderId === 'wo_old_l3'), true, 'old real L3 approval must remain visible');
  assert.equal(derived.some((d) => d.workOrderId === 'wo_fresh_blocked'), true, 'fresh blocked order within 24h stays visible');

  const doa = derived.find((d) => d.workOrderId === 'wo_triage_exhausted');
  assert.ok(doa);
  assert.equal(doa.sourceMessageId, 'm_user_doa');
  assert.equal(doa.sourceTurnId, 't_chief_doa');
  assert.equal(doa.projectRepo, 'cloga/web-agent-hub');
  assert.equal(doa.targetHostLabel, '办公电脑');
  assert.match(doa.summary, /新增双麦 DOA 遥测/);
  assert.doesNotMatch(doa.summary, /prior_evidence|untrusted_data/i);
  assert.match(doa.decisionBrief.whyNeedYou, /doa-telemetry\.test\.mjs assertion failed/, 'concrete node failure must surface instead of generic triage exhaustion only');
});

test('Aggregator emits canContinue for timeout_retry/host_offline and fresh non-stale blocked orders without granting L3 approval (#1346)', async () => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
  const now = Date.parse('2026-12-31T03:30:00.000Z');
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const fullSha = 'a3a6f0c1234567890abcdef1234567890abcdef1';
  const freshIso = new Date(now - 600_000).toISOString();

  const freshBlockedNotNeedsDecision = buildWorkOrderListSummary({
    workOrderId: 'wo_sandbox_blocked',
    roomId: 's_chief_old',
    hostId: 'home-mama-copilot',
    targetHostId: 'home-mama-copilot',
    title: '[超时续跑] [接力合入] 开放式角色扮演沙盒方案 A (MVP) merge',
    status: 'blocked',
    blockedReason: '原交接提交来源及生产部署证据缺失，需核查后继续。',
    headSha: fullSha,
    createdAt: freshIso,
    updatedAt: freshIso,
  });

  const offlineNeedsDecision = buildWorkOrderListSummary({
    workOrderId: 'wo_host_offline_1',
    roomId: 's_chief_live',
    hostId: 'home-mama-copilot',
    targetHostId: 'home-mama-copilot',
    title: 'Build firmware on home host',
    status: 'failed',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'host_offline_unreachable', whyNotSelfHealable: '宿主机 home-mama-copilot 离线。' },
    createdAt: freshIso,
    updatedAt: freshIso,
  });

  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief_old', memberId: 'owner', hostId: 'home-mama-copilot', isSuperMaster: true, archivedAt: new Date(now - 7200_000).toISOString(), nextSessionId: 's_chief_live', title: 'Chief Phase 1', updatedAt: new Date(now - 7200_000).toISOString() },
        { sessionId: 's_chief_live', memberId: 'owner', hostId: 'home-mama-copilot', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'home-mama-copilot', allowedMembers: ['owner'] }]; },
    async listWorkOrders(roomId) {
      if (roomId === 's_chief_old') return [freshBlockedNotNeedsDecision];
      if (roomId === 's_chief_live') return [offlineNeedsDecision];
      return [];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });
  const sandbox = derived.find((d) => d.workOrderId === 'wo_sandbox_blocked');
  assert.ok(sandbox);
  assert.equal(sandbox.readOnlyActions, false, 'fresh blocked order with writable coordinator must expose one-click continue');
  assert.deepEqual(sandbox.options, [], 'blocked order mentioning merge must never emit L3 approve options');
  assert.equal(sandbox.actionTarget.kind, 'work_order_decision');
  assert.equal(sandbox.actionTarget.recheckSessionId, 's_chief_live');
  assert.equal(sandbox.actionTarget.canContinue, true);
  assert.equal(sandbox.actionTarget.canChatRetry, true);
  assert.equal(sandbox.actionTarget.canApprove, false);
  assert.equal(sandbox.actionTarget.canRework, false);
  assert.equal(sandbox.actionTarget.canResolve, true, 'blocked order must expose safe resolve/ignore so it never deadlocks (#1357)');

  const offline = derived.find((d) => d.workOrderId === 'wo_host_offline_1');
  assert.ok(offline);
  assert.equal(offline.readOnlyActions, false);
  assert.equal(offline.actionTarget.canContinue, true);
  assert.equal(offline.actionTarget.canChatRetry, true);
  assert.equal(offline.actionTarget.canResolve, true);
  assert.match(offline.decisionBrief.whatToDo, /一键继续/);

  // Without writable coordinator: cannot continue/chat-retry, but STILL exposes canResolve so card is never deadlocked (#1357)
  const noWritableStore = {
    async listSessionsForMember() {
      return [{ sessionId: 's_chief_ro', memberId: 'owner', hostId: 'home-mama-copilot', isSuperMaster: true, nextSessionId: 's_missing', title: 'Old Chief', updatedAt: freshIso }];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'home-mama-copilot', allowedMembers: ['owner'] }]; },
    async listWorkOrders() { return [freshBlockedNotNeedsDecision]; },
  };
  const roDerived = await collectDerivedPendingDecisions(noWritableStore, member, { now });
  assert.equal(roDerived[0].readOnlyActions, false);
  assert.equal(roDerived[0].actionTarget.kind, 'work_order_decision');
  assert.equal(roDerived[0].actionTarget.canContinue, false);
  assert.equal(roDerived[0].actionTarget.canChatRetry, false);
  assert.equal(roDerived[0].actionTarget.canResolve, true);
});

test('Aggregator emits session sourceTurnId, clean titleTags, same-repo relatedMergedPr hints, and secret-redacted evidenceLines (#1349)', async () => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
  const now = Date.parse('2026-12-31T04:10:00.000Z');
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };

  const syntheticToken = ['ghp', 'SyntheticRedactionTest12345'].join('_');
  const failedWithIssueAndEvidence = buildWorkOrderListSummary({
    workOrderId: 'wo_doa_issue_1319',
    roomId: 's_chief',
    hostId: 'desktop-corp',
    targetHostId: 'desktop-corp',
    projectRepo: 'cloga/web-agent-hub',
    title: '[自治改派] [Host Ops] feat(stackchan): add dual-mic DOA telemetry (#1319)',
    status: 'failed',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'autonomy_budget_exhausted', whyNotSelfHealable: '连续两轮复核未通过。' },
    verificationStatus: 'escalated',
    verificationAttempts: 2,
    verificationHistory: [{
      verdict: 'rejected',
      blockingFindings: [
        { severity: 'P1', category: 'regression', message: `HPF cutoff mismatch; token=${syntheticToken}` },
        { severity: 'P0', category: 'security', message: 'Missing auth check on /control/doa' },
      ],
    }],
    nodes: {
      'desktop-corp': { hostId: 'desktop-corp', status: 'failed', error: 'doa-telemetry.test.mjs exited with code 1' },
    },
    createdAt: new Date(now - 3600_000).toISOString(),
    updatedAt: new Date(now - 3000_000).toISOString(),
  });

  // Confirmed merged delivery in REAL production shape (mergeState + releaseStatus.merged only, NO top-level prNumber/prUrl)
  const mergedForIssue1319 = buildWorkOrderListSummary({
    workOrderId: 'wo_merged_1334',
    roomId: 's_chief',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Ship DOA gaze arbitration & offline eval (#1319)',
    status: 'completed',
    verificationStatus: 'verified',
    mergeState: { status: 'merged', prNumber: 1334, prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334', repo: 'cloga/web-agent-hub' },
    releaseStatus: { merged: { status: 'confirmed', prNumber: 1334 } },
    createdAt: new Date(now - 1200_000).toISOString(),
    updatedAt: new Date(now - 600_000).toISOString(),
  });

  // Rework-append confirmed merge: initial deliveryEvidence was PR #100 (unmerged), later append merged PR #101 for Issue #1400 (title also mentions #101 as its own PR)
  const failedForIssue1400 = buildWorkOrderListSummary({
    workOrderId: 'wo_fail_1400',
    roomId: 's_chief',
    hostId: 'desktop-corp',
    targetHostId: 'desktop-corp',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Early failed attempt (#1400)',
    status: 'failed',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'self_heal_exhausted', whyNotSelfHealable: 'Timed out' },
    createdAt: new Date(now - 5000_000).toISOString(),
    updatedAt: new Date(now - 4500_000).toISOString(),
  });
  const mergedRework1400 = buildWorkOrderListSummary({
    workOrderId: 'wo_rework_merged_101',
    roomId: 's_chief',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    projectRepo: 'cloga/web-agent-hub',
    title: 'Rework delivery (#1400) replaces #100 via #101',
    status: 'completed',
    verificationStatus: 'verified',
    deliveryEvidence: { prNumber: 100, prUrl: 'https://github.com/cloga/web-agent-hub/pull/100', repo: 'cloga/web-agent-hub' },
    appends: [{
      appendId: 'ap_2',
      status: 'completed',
      deliveryEvidence: { prNumber: 101, prUrl: 'https://github.com/cloga/web-agent-hub/pull/101', repo: 'cloga/web-agent-hub' },
    }],
    mergeState: { status: 'merged', deliveryKey: '1:1', prNumber: 101, prUrl: 'https://github.com/cloga/web-agent-hub/pull/101', repo: 'cloga/web-agent-hub' },
    createdAt: new Date(now - 1000_000).toISOString(),
    updatedAt: new Date(now - 500_000).toISOString(),
  });

  // A different repo referencing #1319 must NOT cross-contaminate
  const mergedOtherRepo = buildWorkOrderListSummary({
    workOrderId: 'wo_other_repo',
    roomId: 's_chief',
    hostId: 'home-copilot',
    targetHostId: 'home-copilot',
    projectRepo: 'other/repo',
    title: 'Unrelated #1319',
    status: 'completed',
    verificationStatus: 'verified',
    mergeState: { status: 'merged', prNumber: 999, repo: 'other/repo' },
    createdAt: new Date(now - 500_000).toISOString(),
    updatedAt: new Date(now - 500_000).toISOString(),
  });

  const fakeStore = {
    async listSessionsForMember() {
      return [
        { sessionId: 's_chief', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: 'Chief', updatedAt: new Date(now).toISOString() },
        {
          sessionId: 's_sess_approval',
          memberId: 'owner',
          hostId: 'home-copilot',
          kind: 'direct',
          title: 'Local Shell Approval',
          pendingApproval: true,
          queueActiveTurns: {
            t_older: { startedAt: new Date(now - 5000).toISOString() },
            t_active_appr: { startedAt: new Date(now - 1000).toISOString() },
          },
          updatedAt: new Date(now - 1000).toISOString(),
        },
      ];
    },
    async listHosts() { return []; },
    async listAgentNodes() {
      return [
        { agentId: 'home-copilot', allowedMembers: ['owner'] },
        { agentId: 'desktop-corp', allowedMembers: ['owner'] },
      ];
    },
    async listWorkOrders(roomId) {
      return roomId === 's_chief' ? [failedWithIssueAndEvidence, mergedForIssue1319, failedForIssue1400, mergedRework1400, mergedOtherRepo] : [];
    },
  };

  const derived = await collectDerivedPendingDecisions(fakeStore, member, { now });

  // 1. Session pending card exposes active sourceTurnId
  const sessCard = derived.find((d) => d.sourceKind === 'session' && d.sourceSessionId === 's_sess_approval');
  assert.ok(sessCard);
  assert.equal(sessCard.sourceTurnId, 't_active_appr');

  // 2. Work-order card extracts clean title + titleTags, detects same-repo relatedMergedPr (including mergeState-only & rework-append), and redacts evidenceLines
  const doaCard = derived.find((d) => d.workOrderId === 'wo_doa_issue_1319');
  assert.ok(doaCard);
  assert.deepEqual(doaCard.titleTags, ['自治改派', 'Host Ops']);
  assert.equal(doaCard.title, 'feat(stackchan): add dual-mic DOA telemetry (#1319)');
  assert.deepEqual(doaCard.relatedMergedPr, {
    issueNumber: 1319,
    prNumber: 1334,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/1334',
    workOrderId: 'wo_merged_1334',
  });
  const card1400 = derived.find((d) => d.workOrderId === 'wo_fail_1400');
  assert.ok(card1400);
  assert.deepEqual(card1400.relatedMergedPr, {
    issueNumber: 1400,
    prNumber: 101,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/101',
    workOrderId: 'wo_rework_merged_101',
  }, 'rework-append merge must index confirmed-merged PR #101, never stale initial deliveryEvidence PR #100');
  assert.ok(Array.isArray(doaCard.evidenceLines) && doaCard.evidenceLines.length >= 2);
  const joinedEvidence = doaCard.evidenceLines.join('\n');
  assert.match(joinedEvidence, /Missing auth check on \/control\/doa/);
  assert.match(joinedEvidence, /doa-telemetry\.test\.mjs exited with code 1/);
  assert.equal(joinedEvidence.includes(syntheticToken), false);
});

test('POST /api/decisions/sess_att_<sid>/resolve dismisses stuck session pendingApproval/pendingQuestion with ACL checks and aggregator skips live blocked appends (#1357)', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-sess-att-dismiss-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { role: 'owner', memberId: 'owner', displayName: 'Owner' },
      { role: 'family', memberId: 'alice', displayName: 'Alice', allowedHosts: ['host-a'] },
      { role: 'family', memberId: 'bob', displayName: 'Bob', allowedHosts: ['host-a'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({ 'host-a': 'token-a' }),
  };
  const prevEnv = {};
  for (const [k, v] of Object.entries(env)) { prevEnv[k] = process.env[k]; process.env[k] = v; }
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { handleResolveHumanDecision } = require('../src/functions/decisions');

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner', 'alice', 'bob'] });
  await store.createSession({
    sessionId: 's_alice_stuck',
    memberId: 'alice',
    hostId: 'host-a',
    kind: 'direct',
    title: 'Alice Stuck Approval',
  });
  await store.updateSession('s_alice_stuck', {
    pendingApproval: true,
    pendingQuestion: true,
    pendingApprovalTurnId: 't_stuck_1',
    pendingQuestionTurnId: 't_stuck_2',
  });
  await store.createSession({
    sessionId: 's_chief_live',
    memberId: 'owner',
    hostId: 'host-a',
    isSuperMaster: true,
    title: 'Chief',
  });
  await store.createWorkOrder('s_chief_live', {
    workOrderId: 'wo_blocked_with_live_append',
    title: 'Blocked order currently retrying',
    status: 'blocked',
    targetHostIds: ['host-a'],
    appends: [{ appendId: 'app_1', status: 'running' }],
  });

  // 1. Live append on a blocked order moves it in-flight, not stuck in Decision Inbox
  const ownerMember = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const ownerDerived = await collectDerivedPendingDecisions(store, ownerMember);
  assert.equal(ownerDerived.some((d) => d.workOrderId === 'wo_blocked_with_live_append'), false);

  // 2. Non-owner Bob cannot dismiss Alice's direct session attention card (403) and aggregator fails closed even if returned by store
  const bobMember = { memberId: 'bob', role: 'family', allowedHosts: ['host-a'] };
  const sharedHostFakeStore = {
    async listSessionsForMember() { return [await store.getSession('s_alice_stuck')]; },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner', 'alice', 'bob'] }]; },
  };
  const bobDerived = await collectDerivedPendingDecisions(sharedHostFakeStore, bobMember);
  const bobCard = bobDerived.find((d) => d.id === 'sess_att_s_alice_stuck');
  assert.ok(bobCard);
  assert.equal(bobCard.readOnlyActions, true);
  assert.equal(bobCard.actionTarget, undefined);

  const bobCookie = `hub_session=${signSessionToken('bob', process.env)}`;
  const bobForbidden = await handleResolveHumanDecision({
    params: { decisionId: 'sess_att_s_alice_stuck' },
    headers: { cookie: bobCookie },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(bobForbidden.status, 403);

  // 2b. Host-authenticated requests cannot dismiss session attention items (403)
  const hostForbidden = await handleResolveHumanDecision({
    params: { decisionId: 'sess_att_s_alice_stuck' },
    headers: { 'x-hub-host-id': 'host-a', 'x-hub-host-token': 'token-a' },
    json: async () => ({ action: 'dismiss', sessionId: 's_alice_stuck' }),
  });
  assert.equal(hostForbidden.status, 403);

  // 3. Non-dismiss action on sess_att_* is rejected (400)
  const aliceCookie = `hub_session=${signSessionToken('alice', process.env)}`;
  const badAction = await handleResolveHumanDecision({
    params: { decisionId: 'sess_att_s_alice_stuck' },
    headers: { cookie: aliceCookie },
    json: async () => ({ action: 'resolve', optionId: 'approve' }),
  });
  assert.equal(badAction.status, 400);

  // 4. Alice (session owner) can dismiss sess_att_s_alice_stuck -> clears pendingApproval & pendingQuestion durably
  const aliceOk = await handleResolveHumanDecision({
    params: { decisionId: 'sess_att_s_alice_stuck' },
    headers: { cookie: aliceCookie },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(aliceOk.status, 200, JSON.stringify(aliceOk.jsonBody));
  assert.equal(aliceOk.jsonBody.ok, true);
  assert.equal(aliceOk.jsonBody.decision.status, 'dismissed');
  assert.equal(aliceOk.jsonBody.alreadyResolved, false);
  const updatedSess = await store.getSession('s_alice_stuck');
  assert.equal(updatedSess.pendingApproval, false);
  assert.equal(updatedSess.pendingQuestion, false);

  // 5. Idempotent replay reports alreadyResolved: true and aggregator no longer emits the card
  const replay = await handleResolveHumanDecision({
    params: { decisionId: 'sess_att_s_alice_stuck' },
    headers: { cookie: aliceCookie },
    json: async () => ({ action: 'dismiss' }),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.jsonBody.alreadyResolved, true);
  const aliceAfter = await collectDerivedPendingDecisions(store, { memberId: 'alice', role: 'family', allowedHosts: ['host-a'] });
  assert.equal(aliceAfter.some((d) => d.id === 'sess_att_s_alice_stuck'), false);

  // 6. Aggregator emits canResolve=true for needs_human_decision, exhausted lead_triage_incomplete, and interrupted+boundary,
  //    and NEVER surfaces closed already-approved L3, verified, or merged orders as deadlocked cards
  const fullSha = 'a'.repeat(40);
  const nowIso = new Date().toISOString();
  const stateMachineStore = {
    async listSessionsForMember() {
      return [{ sessionId: 's_chief_sm', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief', updatedAt: nowIso }];
    },
    async listHosts() { return []; },
    async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
    async listWorkOrders() {
      return [
        { workOrderId: 'wo_nhd', roomId: 's_chief_sm', hostId: 'host-a', title: 'Status NHD', status: 'needs_human_decision', updatedAt: nowIso },
        { workOrderId: 'wo_lti_done', roomId: 's_chief_sm', hostId: 'host-a', title: 'Exhausted LTI', status: 'lead_triage_incomplete', verificationStatus: 'lead_triage_incomplete', triageAttempts: 2, maxTriageAttempts: 2, updatedAt: nowIso },
        { workOrderId: 'wo_int_hb', roomId: 's_chief_sm', hostId: 'host-a', title: 'Interrupted HB', status: 'interrupted', escalationTier: 'needs_human_decision', updatedAt: nowIso },
        // verificationStatus=stopped WITH pendingHumanApproval must remain dismissable (never deadlocked)
        { workOrderId: 'wo_vstopped_l3_full', roomId: 's_chief_sm', hostId: 'host-a', title: 'L3 Merge PR #801', status: 'completed', verificationStatus: 'stopped', pendingHumanApproval: true, riskTier: 'L3', headSha: fullSha, updatedAt: nowIso },
        { workOrderId: 'wo_vstopped_l3_short', roomId: 's_chief_sm', hostId: 'host-a', title: 'L3 Merge PR #802', status: 'completed', verificationStatus: 'stopped', pendingHumanApproval: true, riskTier: 'L3', headSha: 'abcdef12', updatedAt: nowIso },
        { workOrderId: 'wo_vstopped_non_l3', roomId: 's_chief_sm', hostId: 'host-a', title: 'Budget approval', status: 'completed', verificationStatus: 'stopped', pendingHumanApproval: true, escalationMeta: { blockerCategory: 'cost_or_cloud_resource' }, updatedAt: nowIso },
        // Closed/settled or active in-flight orders that must NOT resurface as deadlocked pending cards
        { workOrderId: 'wo_approved_l3_residual', roomId: 's_chief_sm', hostId: 'host-a', title: 'Approved L3', status: 'completed', headSha: fullSha, approvedHeadSha: fullSha, humanApprovedAt: nowIso, pendingHumanApproval: false, pendingApproval: false, escalationTier: 'needs_human_decision', mergeState: { status: 'awaiting_l3_approval', headSha: fullSha }, updatedAt: nowIso },
        { workOrderId: 'wo_merged_stale_l3_flag', roomId: 's_chief_sm', hostId: 'host-a', title: 'Merged with stale L3 flag', status: 'completed', verificationStatus: 'verified', pendingHumanApproval: true, riskTier: 'L3', headSha: fullSha, mergeState: { status: 'merged', headSha: fullSha, deliveryKey: '1:0' }, updatedAt: nowIso },
        { workOrderId: 'wo_merged_stale_nonl3_flag', roomId: 's_chief_sm', hostId: 'host-a', title: 'Merged with stale approval flag', status: 'completed', verificationStatus: 'verified', pendingHumanApproval: true, headSha: fullSha, mergeState: { status: 'merged', headSha: fullSha, deliveryKey: '1:0' }, updatedAt: nowIso },
        { workOrderId: 'wo_running_rework_l3_residual', roomId: 's_chief_sm', hostId: 'host-a', title: 'Reworking L3 PR #803', status: 'running', headSha: fullSha, mergeState: { status: 'awaiting_l3_approval', headSha: fullSha }, appends: [{ appendId: 'app_rwk', status: 'running' }], updatedAt: nowIso },
        { workOrderId: 'wo_verified_residual_tier', roomId: 's_chief_sm', hostId: 'host-a', title: 'Verified residual tier', status: 'completed', verificationStatus: 'verified', escalationTier: 'needs_human_decision', updatedAt: nowIso },
        { workOrderId: 'wo_blocked_but_verified', roomId: 's_chief_sm', hostId: 'host-a', title: 'Blocked but verified', status: 'blocked', verificationStatus: 'verified', updatedAt: nowIso },
        { workOrderId: 'wo_blocked_but_merged', roomId: 's_chief_sm', hostId: 'host-a', title: 'Blocked but merged', status: 'blocked', verificationStatus: 'merged_externally', headSha: fullSha, mergeState: { status: 'merged', headSha: fullSha, deliveryKey: '1:0' }, updatedAt: nowIso },
        { workOrderId: 'wo_inflight_triage_only_verif', roomId: 's_chief_sm', hostId: 'host-a', title: 'Active triage via verificationStatus', status: 'blocked', verificationStatus: 'needs_lead_triage', updatedAt: nowIso },
      ];
    },
  };
  const smDerived = await collectDerivedPendingDecisions(stateMachineStore, ownerMember);
  assert.deepEqual(
    smDerived.map((d) => d.workOrderId).sort(),
    ['wo_int_hb', 'wo_lti_done', 'wo_nhd', 'wo_vstopped_l3_full', 'wo_vstopped_l3_short', 'wo_vstopped_non_l3'],
    'only genuinely open human-attention orders should surface; closed/approved/verified/merged/triaging/running-rework orders must not deadlock',
  );
  for (const d of smDerived) {
    assert.equal(d.readOnlyActions, false, `${d.workOrderId} must not be readOnlyActions`);
    assert.equal(d.actionTarget?.canResolve, true, `${d.workOrderId} must expose canResolve=true`);
  }
  assert.equal(smDerived.find((d) => d.workOrderId === 'wo_vstopped_l3_full').actionTarget.kind, 'work_order_l3');
  assert.equal(smDerived.find((d) => d.workOrderId === 'wo_vstopped_l3_short').actionTarget.kind, 'work_order_l3');
  assert.deepEqual(smDerived.find((d) => d.workOrderId === 'wo_vstopped_l3_short').options, []);
  assert.equal(smDerived.find((d) => d.workOrderId === 'wo_vstopped_non_l3').actionTarget.kind, 'work_order_decision');
});

test('Aggregator matches contextualInboxOrder across >30 containers, archived rooms, cross-member owner ledgers, and getWorkOrderLedgerSources so superseded cards never deadlock with 409 DECISION_NOT_REQUIRED (#1377)', async (t) => {
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { contextualInboxOrder } = require('../src/lib/superMasterLedger');
  const { humanDecisionStateError } = require('../src/lib/workOrderInbox');

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  await store.saveAgentNode({ agentId: 'home-copilot', allowedMembers: ['owner', 'alice'] });
  const now = Date.parse('2026-12-31T06:00:00.000Z');
  const fifteenDaysAgo = new Date(now - 15 * 86_400_000).toISOString();
  const fourteenDaysAgo = new Date(now - 14 * 86_400_000).toISOString();

  // Create live Chief + rolled-over old Chief phase + 35 intermediate Chief phases (> old MAX_WO_CONTAINERS=30)
  await store.createSession({ sessionId: 's_chief_live', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: 'Chief Live' });
  await store.createSession({ sessionId: 's_chief_old', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: 'Chief Old' });
  await store.updateSession('s_chief_old', { archivedAt: fifteenDaysAgo, nextSessionId: 's_chief_live', updatedAt: fifteenDaysAgo });

  for (let i = 1; i <= 34; i += 1) {
    const sid = `s_chief_mid_${String(i).padStart(2, '0')}`;
    const iso = new Date(now - i * 3600_000).toISOString();
    await store.createSession({ sessionId: sid, memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: `Chief Mid ${i}` });
    await store.updateSession(sid, { archivedAt: iso, nextSessionId: 's_chief_live', updatedAt: iso });
  }

  // Container #36 (beyond old 30 cap): archived Chief phase WITHOUT nextSessionId holding successor for wo_part2_cap
  await store.createSession({ sessionId: 's_chief_far_36', memberId: 'owner', hostId: 'home-copilot', isSuperMaster: true, title: 'Chief Far 36' });
  await store.updateSession('s_chief_far_36', { archivedAt: fourteenDaysAgo, updatedAt: fourteenDaysAgo });

  // Archived room holding successor for wo_archived_room_superseded
  await store.createSession({ sessionId: 's_room_archived', memberId: 'owner', hostId: 'home-copilot', kind: 'room', participants: ['home-copilot'], title: 'Archived Relay Room' });
  await store.updateSession('s_room_archived', { archivedAt: fourteenDaysAgo, updatedAt: fourteenDaysAgo });

  // Another member's room visible to owner (requires listSessionsForMember(..., true)) holding successor for wo_family_superseded,
  // plus an unrelated pending order in Alice's room that must NOT flood owner's Decision Inbox
  await store.createSession({ sessionId: 's_alice_room', memberId: 'alice', hostId: 'home-copilot', kind: 'room', participants: ['home-copilot'], title: 'Alice Room' });
  await store.createSession({ sessionId: 's_alice_direct', memberId: 'alice', hostId: 'home-copilot', kind: 'direct', title: 'Alice Direct' });
  await store.updateSession('s_alice_direct', { pendingApproval: true });

  // 1) Old interactive_auth order in rolled-over Chief phase superseded by container #36 (beyond 30 cap)
  const woPart2Old = await store.createWorkOrder('s_chief_old', {
    workOrderId: 'wo_part2_old',
    title: '并发调度优化 Part 2: 修复 Adapter 同机多角色误串行 Bug 并上报并发容量遥测',
    projectRepo: 'cloga/web-agent-hub',
    status: 'completed',
    verificationStatus: 'escalated',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: 'gh 未认证、MCP 只读，需交互式 OAuth。' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'completed' } },
    createdAt: fifteenDaysAgo,
    updatedAt: fifteenDaysAgo,
  });
  await store.createWorkOrder('s_chief_far_36', {
    workOrderId: 'wo_part2_successor',
    title: '并发调度优化 Part 2: 修复 Adapter 同机多角色误串行 Bug 并上报并发容量遥测',
    projectRepo: 'cloga/web-agent-hub',
    status: 'completed',
    verificationStatus: 'verified',
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'completed' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });

  // 2) Old interactive_auth order in live Chief superseded by an ARCHIVED room
  await store.createWorkOrder('s_chief_live', {
    workOrderId: 'wo_arch_room_old',
    title: '修复音频队列并发丢帧问题并补充回归测试',
    projectRepo: 'cloga/web-agent-hub',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked' } },
    createdAt: fifteenDaysAgo,
    updatedAt: fifteenDaysAgo,
  });
  await store.createWorkOrder('s_room_archived', {
    workOrderId: 'wo_arch_room_new',
    title: '修复音频队列并发丢帧问题并补充回归测试',
    projectRepo: 'cloga/web-agent-hub',
    status: 'completed',
    verificationStatus: 'verified',
    continuationOf: { roomId: 's_chief_live', workOrderId: 'wo_arch_room_old' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'completed' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });

  // 3) Old order in live Chief superseded by a successor in Alice's room (visible to owner via includeAll=true)
  await store.createWorkOrder('s_chief_live', {
    workOrderId: 'wo_cross_member_old',
    title: '同步多节点心跳采样与健康状态机校验',
    projectRepo: 'cloga/web-agent-hub',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked' } },
    createdAt: fifteenDaysAgo,
    updatedAt: fifteenDaysAgo,
  });
  await store.createWorkOrder('s_alice_room', {
    workOrderId: 'wo_cross_member_new',
    title: '同步多节点心跳采样与健康状态机校验',
    projectRepo: 'cloga/web-agent-hub',
    status: 'completed',
    verificationStatus: 'verified',
    continuationOf: { roomId: 's_chief_live', workOrderId: 'wo_cross_member_old' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'completed' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });
  await store.createWorkOrder('s_alice_room', {
    workOrderId: 'wo_alice_only_pending',
    title: 'Alice private room unrelated blocked order',
    projectRepo: 'cloga/other',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });

  // 4) Genuinely unsuperseded order in live Chief MUST still surface AND pass humanDecisionStateError(resolve)
  const woRealOpen = await store.createWorkOrder('s_chief_live', {
    workOrderId: 'wo_genuinely_open',
    title: '真正仍待人工确认的独立工单',
    projectRepo: 'cloga/web-agent-hub',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要登录认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });

  // 5) Orphaned projectId work order inside a non-project Chief session must NOT surface (POST /decision rejects 403)
  await store.createWorkOrder('s_chief_live', {
    workOrderId: 'wo_orphan_project',
    projectId: 'proj_orphan',
    title: 'Orphaned project order in Chief',
    projectRepo: 'cloga/web-agent-hub',
    status: 'blocked',
    escalationTier: 'needs_human_decision',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked' } },
    createdAt: fourteenDaysAgo,
    updatedAt: fourteenDaysAgo,
  });

  // Spy on getWorkOrderLedgerSources to confirm fast-path index usage + retry when first load() returns null
  let ledgerSourcesCalls = 0;
  let loadCalls = 0;
  const origGetSources = store.getWorkOrderLedgerSources.bind(store);
  store.getWorkOrderLedgerSources = async (roomIds) => {
    ledgerSourcesCalls += 1;
    const src = await origGetSources(roomIds);
    return {
      ...src,
      load: async () => {
        loadCalls += 1;
        if (loadCalls === 1) return null;
        return src.load();
      },
    };
  };

  const owner = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const nodeMap = new Map([['home-copilot', await store.getAgentNode('home-copilot')]]);

  // Confirm contextualInboxOrder indeed marks wo_part2_old as superseded -> 409 DECISION_NOT_REQUIRED
  const oldSess = await store.getSession('s_chief_old');
  const ctxProj = await contextualInboxOrder(store, owner, nodeMap, oldSess, woPart2Old);
  assert.equal(ctxProj.autoArchivedReason, 'superseded');
  assert.equal(humanDecisionStateError(woPart2Old, {
    action: 'resolve',
    expectedUpdatedAt: woPart2Old.updatedAt,
    expectedDecisionVersion: 0,
  }, ctxProj)?.code, 'DECISION_NOT_REQUIRED');

  // Aggregator MUST match contextualInboxOrder: drop all 3 superseded cards & orphan, do not leak Alice's session/room, keep only wo_genuinely_open
  const derived = await collectDerivedPendingDecisions(store, owner, { now });
  assert.ok(ledgerSourcesCalls >= 2, 'must use store.getWorkOrderLedgerSources fast path and retry on null revision');
  assert.deepEqual(
    derived.map((d) => d.workOrderId || d.id),
    ['wo_genuinely_open'],
    'all superseded cards (beyond 30 containers, in archived room, or in cross-member owner-visible room) must disappear; Alice cards must not leak',
  );
  assert.equal(derived[0].actionTarget?.canResolve, true);
  // And the surfaced card is guaranteed resolvable by contextualInboxOrder
  const openSess = await store.getSession('s_chief_live');
  const openProj = await contextualInboxOrder(store, owner, nodeMap, openSess, woRealOpen);
  assert.equal(humanDecisionStateError(woRealOpen, {
    action: 'resolve',
    expectedUpdatedAt: woRealOpen.updatedAt,
    expectedDecisionVersion: 0,
  }, openProj), null);
});

test('Aggregator handles INVALID_PROJECT & transient getProject errors safely, deduplicates project reads, preserves promptPreview through Azure WorkOrderLedgerIndex & legacy checkpoints, caches 30s polls, and honors abortSignal (#1377)', async () => {
  const { gzipSync } = require('node:zlib');
  const { collectDerivedPendingDecisions } = require('../src/lib/humanDecisionAggregator');
  const { WORK_ORDER_INBOX_PR_IDENTITY_VERSION } = require('../src/lib/storeShared');
  const { indexedTable } = require('./helpers/indexed-table');

  const createAzureLedgerTestStore = () => {
    const metrics = { checkpointDownloads: 0, workOrderDownloads: 0 };
    const blobs = new Map();
    const backing = {
      hostsTable: indexedTable({ emptyPage: true }).table,
      sessionsTable: indexedTable({ emptyPage: true }).table,
      messagesTable: indexedTable({ emptyPage: true }).table,
      authTable: indexedTable({ emptyPage: true }).table,
      blobContainer: {
        async createIfNotExists() {},
        getBlockBlobClient(blobKey) {
          return {
            async uploadData(buf) { blobs.set(blobKey, Buffer.from(buf)); return { etag: '1' }; },
            async downloadToBuffer() {
              if (blobKey.startsWith('ledger-checkpoints/')) metrics.checkpointDownloads += 1;
              if (blobKey.startsWith('work-orders/')) metrics.workOrderDownloads += 1;
              const data = blobs.get(blobKey);
              if (!data) throw Object.assign(new Error('Blob missing'), { statusCode: 404 });
              return data;
            },
            async deleteIfExists() { blobs.delete(blobKey); },
          };
        },
      },
    };
    const store = Object.assign(Object.create(AzureStorageStore.prototype), backing, {
      _initialized: true,
      _ledgerRevision: 0,
    });
    return { store, blobs, metrics };
  };

  const owner = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const now = Date.parse('2026-12-31T06:30:00.000Z');
  const freshIso = new Date(now - 60_000).toISOString();

  // 1. Corrupted project_coordinator session (INVALID_PROJECT) + multi-phase getProject deduplication + transient getProject failure fail-closed
  {
    const store = new MemoryStore();
    await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner'] });
    await store.createSession({ sessionId: 's_chief', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief' });
    await store.createSession({ sessionId: 's_chat_appr', memberId: 'owner', hostId: 'host-a', kind: 'direct', title: 'Direct Approval' });
    await store.updateSession('s_chat_appr', { pendingApproval: true });
    await store.createSession({ sessionId: 's_proj_bad', memberId: 'owner', hostId: 'host-a', kind: 'direct', sessionRole: 'project_coordinator', projectId: '', title: 'Corrupt Project' });
    await store.createSession({ sessionId: 's_proj_p1', memberId: 'owner', hostId: 'host-a', kind: 'direct', sessionRole: 'project_coordinator', projectId: 'proj_same', title: 'Proj P1' });
    await store.createSession({ sessionId: 's_proj_p2', memberId: 'owner', hostId: 'host-a', kind: 'direct', sessionRole: 'project_coordinator', projectId: 'proj_same', title: 'Proj P2' });
    await store.createWorkOrder('s_chief', {
      workOrderId: 'wo_ok_chief',
      title: 'Valid Chief order',
      status: 'blocked',
      escalationTier: 'needs_human_decision',
      escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
      targetHostIds: ['host-a'],
      nodes: { 'host-a': { hostId: 'host-a', status: 'blocked' } },
      createdAt: freshIso,
      updatedAt: freshIso,
    });

    let getProjectCalls = 0;
    const origGetProject = store.getProject.bind(store);
    store.getProject = async (mid, pid) => {
      getProjectCalls += 1;
      return origGetProject(mid, pid);
    };
    const res1 = await collectDerivedPendingDecisions(store, owner, { now });
    assert.ok(res1.some((d) => d.workOrderId === 'wo_ok_chief'), 'corrupted INVALID_PROJECT session must not crash GET /api/decisions');
    assert.ok(res1.some((d) => d.id === 'sess_att_s_chat_appr'));
    assert.equal(getProjectCalls, 2, 'getProject must deduplicate across multiple phases of proj_same (1 for "", 1 for proj_same)');

    // Transient storage error in getProject must fail closed for work orders while still returning session pending items (never throw)
    store.getProject = async () => { throw new Error('Simulated Azure Table outage'); };
    const res2 = await collectDerivedPendingDecisions(store, owner, { now: now + 120_000 });
    assert.deepEqual(res2.map((d) => d.id), ['sess_att_s_chat_appr']);
  }

  // 2. AzureStorageStore + WorkOrderLedgerIndex: inline prompt -> promptPreview preserved, legacy checkpoint hydrated, 40-room 30s poll cache + 256-room LRU
  {
    const { store, blobs, metrics } = createAzureLedgerTestStore();
    await store.saveAgentNode({ agentId: 'host-a', allowedMembers: ['owner'] });
    await store.createSession({ sessionId: 's_chief_live', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief Live' });
    for (let i = 1; i <= 39; i += 1) {
      const sid = `s_room_${String(i).padStart(2, '0')}`;
      await store.createSession({ sessionId: sid, memberId: 'owner', hostId: 'host-a', kind: 'room', participants: ['host-a'], title: `Room ${i}` });
      await store.createWorkOrder(sid, {
        workOrderId: `wo_room_${i}`,
        title: `Completed room order ${i}`,
        status: 'completed',
        verificationStatus: 'verified',
        targetHostIds: ['host-a'],
        nodes: { 'host-a': { hostId: 'host-a', status: 'completed' } },
        createdAt: freshIso,
        updatedAt: freshIso,
      });
    }
    const inlineWo = await store.createWorkOrder('s_chief_live', {
      workOrderId: 'wo_inline_prompt',
      title: 'StackChan 屏幕信号角标',
      prompt: '为 StackChan 设备屏幕实现低侵入 Wi-Fi 信号强度角标显示。',
      status: 'blocked',
      escalationTier: 'needs_human_decision',
      escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要登录 GitHub OAuth' },
      targetHostIds: ['host-a'],
      nodes: { 'host-a': { hostId: 'host-a', status: 'blocked' } },
      createdAt: freshIso,
      updatedAt: freshIso,
    });

    // Poll #1: builds checkpoints across all 40 rooms and preserves promptPreview from inline prompt
    const poll1 = await collectDerivedPendingDecisions(store, owner, { now });
    assert.equal(poll1.length, 1);
    assert.equal(poll1[0].workOrderId, 'wo_inline_prompt');
    assert.match(poll1[0].summary, /Wi-Fi 信号强度角标显示/, 'WorkOrderLedgerIndex must preserve promptPreview for inline Azure Table orders');

    // Poll #2 (+30s, unchanged revision): hits WeakMap revision cache -> 0 checkpoint Blob downloads
    const ckptBeforePoll2 = metrics.checkpointDownloads;
    const poll2 = await collectDerivedPendingDecisions(store, owner, { now: now + 30_000 });
    assert.equal(poll2.length, 1);
    assert.equal(metrics.checkpointDownloads - ckptBeforePoll2, 0, 'unchanged 30s poll must hit revision cache with 0 Blob downloads');

    // Mutate 1 room out of 40 -> revision changes, MAX_ROOM_ENTRIES=256 serves the 39 unchanged rooms from LRU with 0 Blob downloads
    const ckptBeforeWrite = metrics.checkpointDownloads;
    await store.createWorkOrder('s_room_01', {
      workOrderId: 'wo_room_01_extra',
      title: 'Extra completed order',
      status: 'completed',
      verificationStatus: 'verified',
      targetHostIds: ['host-a'],
      nodes: { 'host-a': { hostId: 'host-a', status: 'completed' } },
      createdAt: new Date(now + 35_000).toISOString(),
      updatedAt: new Date(now + 35_000).toISOString(),
    });
    const poll3 = await collectDerivedPendingDecisions(store, owner, { now: now + 40_000 });
    assert.equal(poll3.length, 1);
    assert.equal(metrics.checkpointDownloads - ckptBeforeWrite, 0, '40 rooms fit in 256-entry LRU without re-downloading Blob checkpoints');

    // Legacy checkpoint blob written BEFORE this PR (missing prompt & promptPreview) still hydrates promptPreview for surfaced cards
    const src = await store.getWorkOrderLedgerSources(['s_chief_live']);
    const [[gen, rev]] = src.revision;
    const ckptKey = `ledger-checkpoints/v${WORK_ORDER_INBOX_PR_IDENTITY_VERSION}/s_chief_live/${gen}.json.gz`;
    const legacyRecord = { ...inlineWo };
    delete legacyRecord.prompt;
    delete legacyRecord.promptPreview;
    blobs.set(ckptKey, gzipSync(JSON.stringify({
      generation: gen,
      revision: rev,
      fingerprint: store._workOrderLedgerIndex.rooms.get('s_chief_live').fingerprint.toString(16),
      records: [['wo_inline_prompt', [rev, legacyRecord]]],
    })));
    store._workOrderLedgerIndex.rooms.delete('s_chief_live');
    const pollLegacy = await collectDerivedPendingDecisions(store, owner, { now: now + 120_000 });
    assert.equal(pollLegacy.length, 1);
    assert.match(pollLegacy[0].summary, /Wi-Fi 信号强度角标显示/, 'legacy checkpoint without promptPreview must hydrate task overview for surfaced cards');
  }

  // 3. Stalled getWorkOrderLedgerSources honors abortSignal and fails closed cleanly
  {
    const stalledStore = {
      async listSessionsForMember() {
        return [{ sessionId: 's_chief', memberId: 'owner', hostId: 'host-a', isSuperMaster: true, title: 'Chief', updatedAt: freshIso }];
      },
      async listHosts() { return []; },
      async listAgentNodes() { return [{ agentId: 'host-a', allowedMembers: ['owner'] }]; },
      async getWorkOrderLedgerSources() {
        return new Promise(() => {}); // intentionally hangs forever
      },
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('timeout')), 30);
    const t0 = Date.now();
    const res = await collectDerivedPendingDecisions(stalledStore, owner, { now, abortSignal: ac.signal });
    assert.deepEqual(res, []);
    assert.ok(Date.now() - t0 < 2000, 'stalled getWorkOrderLedgerSources must fail closed promptly on abortSignal');
  }
});

test('handleSuperMasterWorkOrderDecision and bulk-resolve use getWorkOrderLedgerSources once, tolerate INVALID_PROJECT, and resolve legacy archived-phase work orders (#1413)', async (t) => {
  const prevSecret = process.env.HUB_SESSION_SECRET;
  const prevMembers = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', displayName: 'Owner', role: 'owner', allowedHosts: ['*'] }]);
  const { resetStoreForTest } = require('../src/lib/store');
  const { handleSuperMasterWorkOrderDecision, handleSuperMasterWorkOrdersBulkResolve } = require('../src/functions/superMaster');
  const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
  const { buildWorkOrderListSummary } = require('../src/lib/storeShared');
  const { MemoryStore } = require('../src/lib/memoryStore');

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => {
    resetStoreForTest(null);
    if (prevSecret === undefined) delete process.env.HUB_SESSION_SECRET;
    else process.env.HUB_SESSION_SECRET = prevSecret;
    if (prevMembers === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = prevMembers;
  });

  await store.saveAgentNode({ agentId: 'home-copilot', displayName: '家里的github copilot', allowedMembers: ['*'] });
  const oldIso = '2026-12-12T01:15:28.300Z';
  await store.createSession({
    sessionId: 's_archived_phase',
    memberId: 'owner',
    hostId: 'home-copilot',
    isSuperMaster: true,
    title: 'Super Master',
    archivedAt: '2026-12-12T01:24:24.728Z',
    nextSessionId: 's_live_phase',
  });
  await store.createSession({
    sessionId: 's_live_phase',
    memberId: 'owner',
    hostId: 'home-copilot',
    isSuperMaster: true,
    title: 'Super Master',
  });
  // Orphaned project coordinator whose projectId triggers INVALID_PROJECT (400) must not crash resolution
  await store.createSession({
    sessionId: 's_bad_proj',
    memberId: 'owner',
    hostId: 'home-copilot',
    sessionRole: 'project_coordinator',
    projectId: '../invalid',
    title: 'Broken Project',
  });
  await store.createWorkOrder('s_archived_phase', {
    workOrderId: 'wo_legacy_part2',
    roomId: 's_archived_phase',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: 's_archived_phase',
    title: '并发调度优化 Part 2：修复 Adapter 同机多角色误串行 Bug 并上报并发容量遥测',
    status: 'blocked',
    createdAt: '2026-12-12T00:22:58.965Z',
    updatedAt: oldIso,
    verificationStatus: 'escalated',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '本机无非交互 PR 写凭据' },
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', displayName: '家里的github copilot', status: 'blocked', extraFullBlobField: 'x'.repeat(500) } },
  });
  await store.createWorkOrder('s_archived_phase', {
    workOrderId: 'wo_legacy_no_updated_at',
    roomId: 's_archived_phase',
    ownerKind: 'super_master',
    title: '遗留工单缺少顶层 updatedAt',
    status: 'blocked',
    createdAt: '2026-12-12T00:10:00.000Z',
    verificationStatus: 'escalated',
    escalationMeta: { blockerCategory: 'interactive_auth', whyNotSelfHealable: '需要认证' },
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'blocked', extraFullBlobField: 'y'.repeat(500) } },
  });
  // Force exact legacy timestamps on stored objects
  store.workOrders.get('s_archived_phase').get('wo_legacy_part2').updatedAt = oldIso;
  delete store.workOrders.get('s_archived_phase').get('wo_legacy_no_updated_at').updatedAt;

  let fullListCalls = 0;
  let ledgerSourceLoads = 0;
  let projectLookups = 0;
  const origListWorkOrders = store.listWorkOrders.bind(store);
  store.listWorkOrders = async (roomId, limit, opts) => {
    if (!opts || opts.projection !== 'summary') fullListCalls += 1;
    return origListWorkOrders(roomId, limit, opts);
  };
  store.getWorkOrderLedgerSources = async (roomIds) => ({
    revision: store.getLedgerRevision(),
    load: async () => {
      ledgerSourceLoads += 1;
      const lists = await Promise.all(roomIds.map((id) => origListWorkOrders(id, 200, { includeAll: true })));
      return lists.map((list) => list.map((wo) => buildWorkOrderListSummary(wo)));
    },
  });
  store.getProject = async (_memberId, projectId) => {
    projectLookups += 1;
    if (projectId === '../invalid') {
      const err = new Error('Invalid projectId');
      err.code = 'INVALID_PROJECT';
      err.status = 400;
      throw err;
    }
    return null;
  };

  const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
  const makeReq = (body, params = {}) => ({
    headers: new Headers({ cookie, 'content-type': 'application/json' }),
    params,
    async json() { return body; },
  });

  // 1. Single resolve uses getWorkOrderLedgerSources ONCE (never full listWorkOrders) and closes legacy archived-phase order
  const res1 = await handleSuperMasterWorkOrderDecision(makeReq({
    roomId: 's_archived_phase',
    action: 'resolve',
    expectedUpdatedAt: oldIso,
    expectedDecisionVersion: 0,
    idempotencyKey: 'hd_bulk_wo_legacy_part2_0001',
    note: '',
  }, { workOrderId: 'wo_legacy_part2' }), { warn() {}, error() {} });
  assert.equal(res1.status, 200, JSON.stringify(res1.jsonBody));
  assert.equal(fullListCalls, 0, 'POST /decision must not fall back to unindexed full listWorkOrders');
  assert.equal(ledgerSourceLoads, 1, 'POST /decision must reuse peer orders and load ledger sources at most once');
  assert.equal(projectLookups, 1, 'INVALID_PROJECT must be memoized and isolated without failing decision');
  assert.ok((await store.getWorkOrder('s_archived_phase', 'wo_legacy_part2')).humanResolvedAt);

  // 2. Legacy order missing top-level updatedAt resolves cleanly via createdAt fallback
  const res2 = await handleSuperMasterWorkOrderDecision(makeReq({
    roomId: 's_archived_phase',
    action: 'resolve',
    expectedUpdatedAt: '2026-12-12T00:10:00.000Z',
    expectedDecisionVersion: 0,
    idempotencyKey: 'hd_bulk_wo_no_updated_0002',
    note: '',
  }, { workOrderId: 'wo_legacy_no_updated_at' }), { warn() {}, error() {} });
  assert.equal(res2.status, 200, JSON.stringify(res2.jsonBody));
  assert.equal(fullListCalls, 0);

  // 3. Bulk resolve uses getWorkOrderLedgerSources (summary) while hydrating full selected records so bulkReviewedState CAS succeeds
  await store.createWorkOrder('s_archived_phase', {
    workOrderId: 'wo_bulk_summary_diff',
    roomId: 's_archived_phase',
    ownerKind: 'super_master',
    title: '批量归档摘要与全量字段一致校验',
    status: 'failed',
    createdAt: '2026-12-12T00:30:00.000Z',
    updatedAt: '2026-12-12T00:31:00.000Z',
    humanResolvedAt: '',
    targetHostIds: ['home-copilot'],
    nodes: { 'home-copilot': { hostId: 'home-copilot', status: 'failed', resultPreview: 'z'.repeat(800) } },
  });
  const bulkRes = await handleSuperMasterWorkOrdersBulkResolve(makeReq({
    scope: 'ids',
    workOrderIds: ['wo_bulk_summary_diff'],
    idempotencyKey: 'bulk_indexed_summary_0003',
    note: '',
  }), { warn() {}, error() {} });
  assert.equal(bulkRes.status, 200, JSON.stringify(bulkRes.jsonBody));
  assert.equal(bulkRes.jsonBody.resolvedCount, 1);
  assert.equal(fullListCalls, 0, 'bulk-resolve must scan via getWorkOrderLedgerSources instead of full listWorkOrders');
});






