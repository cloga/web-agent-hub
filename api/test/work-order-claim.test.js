'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore } = require('../src/lib/store');
const { claimEligibleWorkOrdersForHost, scheduleWorkOrderClaim } = require('../src/lib/workOrderClaim');
const { promoteQueuedBlockedWorkOrder } = require('../src/functions/workOrders');
const { canAccessWorkOrderTargets } = require('../src/lib/workOrderContinuation');
Module._load = originalLoad;

const projectRepo = { repo: 'example/project' };
const workspace = (changes = {}) => ({ workspaceId: 'ws', path: '/test/phase2', git: {
  repo: projectRepo.repo, remoteHost: 'github.com', pushHealth: 'ok', canGitPush: true, canCreatePr: true, ...changes,
} });

async function fixture(t) {
  const saved = process.env.HUB_MEMBERS_JSON;
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner' }, { memberId: 'guest', role: 'family', allowedHosts: ['*'] },
  ]);
  t.after(() => {
    if (saved === undefined) delete process.env.HUB_MEMBERS_JSON;
    else process.env.HUB_MEMBERS_JSON = saved;
  });
  const store = new MemoryStore();
  for (const [hostId, adapterType] of [['one', 'dsh'], ['two', 'copilot-cli'], ['private', 'dsh']]) {
    await store.saveAgentNode({ agentId: hostId, adapterType, allowedMembers: hostId === 'private' ? ['owner'] : ['*'] });
    await store.upsertHost({ hostId, adapterType, queuedTurnsCount: 0, workspaceTree: [workspace()],
      controlPlane: { toolchains: { node: '22.14', git: '2.47' } } });
  }
  const { sessionId } = await store.createSession({ sessionId: 'phase2', isSuperMaster: true, memberId: 'owner', hostId: 'one' });
  const order = (workOrderId, fields = {}, spec = {}, room = sessionId) => store.createWorkOrder(room, {
    workOrderId, status: 'queued_blocked', prompt: 'Implement a regression fix', taskType: 'implementation',
    acceptanceCriteria: ['Regression tests pass'], createdBy: { memberId: 'owner' }, targetHostIds: [],
    configSnapshot: { projectRepo }, queuedDispatchSpec: { executionMode: 'hitl', projectRepo, candidateHostIds: ['one', 'two'], ...spec },
    ...fields,
  });
  return { store, sessionId, order };
}

test('two hosts racing for one queued work order reserve and deliver exactly one turn', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  await order('wo_race');
  const rendezvous = Promise.withResolvers();
  const mutate = store.mutateWorkOrder.bind(store);
  let arrivals = 0;
  t.mock.method(store, 'mutateWorkOrder', async (...args) => {
    if (args[1] === 'wo_race' && arrivals < 2) {
      if (++arrivals === 2) rendezvous.resolve();
      await rendezvous.promise;
    }
    return mutate(...args);
  });
  const results = await Promise.all(['one', 'two'].map((hostId) => claimEligibleWorkOrdersForHost(store, hostId)));
  assert.equal(arrivals, 2);
  assert.deepEqual(results.map(({ claimed }) => claimed).sort(), [0, 1], JSON.stringify(results));
  assert.equal(results.reduce((sum, { blockers }) => sum + (blockers.lease_busy || blockers.queue_changed || 0), 0), 1);
  const stored = await store.getWorkOrder(sessionId, 'wo_race');
  assert.equal(stored.status, 'running');
  assert.equal(stored.dequeueLease, null);
  assert.equal(Object.keys(stored.nodes).length, 1);
  for (const hostId of ['one', 'two']) {
    assert.equal((await store.listPendingTurns(hostId)).length, Number(stored.targetHostIds.includes(hostId)));
  }
});

test('a committed claim consumes the pass even if delivery fails', async (t) => {
  for (const method of ['appendMessage', 'enqueuePendingTurn']) {
    await t.test(method, async (t) => {
      const { store, sessionId, order } = await fixture(t);
      await order('wo_first');
      await order('wo_second');
      const original = store[method].bind(store);
      let first = true;
      t.mock.method(store, method, async (...args) => {
        if (first) {
          first = false;
          assert.equal((await store.getWorkOrder(sessionId, 'wo_first')).status, 'running');
          throw new Error('injected delivery failure');
        }
        return original(...args);
      });
      const result = await claimEligibleWorkOrdersForHost(store, 'one');
      assert.equal((await store.getWorkOrder(sessionId, 'wo_second')).status, 'queued_blocked');
      assert.deepEqual(result, { evaluated: 1, claimed: 1, blockers: { dispatch_failed: 1 } });
      assert.deepEqual(await store.listPendingTurns('one'), []);
    });
  }
});

test('the per-host drain handles new transitions during later passes and deduplicates replay', async (t) => {
  const { store } = await fixture(t);
  const passes = Array.from({ length: 6 }, () => ({
    entered: Promise.withResolvers(), release: Promise.withResolvers(),
  }));
  const triggers = ['uncordon', 'turn.done', 'heartbeat_recovery', 'turn.error', 'uncordon', 'turn.done'];
  let scanned = 0;
  const scans = t.mock.method(store, 'listQueuedClaimRefs', async () => {
    const pass = passes[scanned++];
    if (!pass) throw new Error('unexpected extra claim pass');
    pass.entered.resolve(true);
    await pass.release.promise;
    return [];
  });
  const info = t.mock.method(console, 'info', () => {});
  const run = scheduleWorkOrderClaim(store, 'one', triggers[0], 'edge-0');
  for (let i = 0; i < passes.length; i++) {
    assert.equal(await Promise.race([passes[i].entered.promise, run.then(() => false)]), true, `pass ${i + 1} was dropped`);
    if (i + 1 < passes.length) scheduleWorkOrderClaim(store, 'one', triggers[i + 1], `edge-${i + 1}`);
    scheduleWorkOrderClaim(store, 'one', triggers[i], `edge-${i}`);
    passes[i].release.resolve();
  }
  await run;
  assert.deepEqual(info.mock.calls.map(({ arguments: [, details] }) => details.trigger), triggers);
  assert.equal(scans.mock.callCount(), triggers.length);
});

test('claim rechecks dependencies, repository conflict fences, target scope, write readiness and human approval', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  const otherRoom = await store.createSession({ sessionId: 'other', kind: 'room', memberId: 'owner', participants: ['one'] });
  await store.createWorkOrder(sessionId, { workOrderId: 'wo_pre', status: 'running', configSnapshot: { projectRepo } });
  await store.createWorkOrder(otherRoom.sessionId, { workOrderId: 'wo_writer', status: 'running',
    configSnapshot: { projectRepo }, conflictPaths: ['api/src'], conflictScope: 'rollout' });
  await order('wo_claim', { dependsOn: [{ kind: 'verified', workOrderId: 'wo_pre', roomId: sessionId, repo: projectRepo.repo }],
    conflictPaths: ['api/src/lib'] }, { targetHostId: 'one' });
  await order('wo_approval', { pendingHumanApproval: true, riskTier: 'L3' }, { candidateHostIds: ['one'] });
  await order('wo_explicit_approval', { configSnapshot: { projectRepo, detectedHighRiskActions: ['protected_action'] } },
    { candidateHostIds: ['one'] });
  await order('wo_scope', { conflictScope: 'rollout' }, { candidateHostIds: ['one'] });
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'two')).evaluated, 0, 'pinned and noncandidate orders are not scanned');
  const claimOne = () => claimEligibleWorkOrdersForHost(store, 'one');
  const blocked = await claimOne();
  assert.equal(blocked.blockers.dependency_blocked, 1);
  assert.equal(blocked.blockers.conflict_scope, 1);
  await store.mutateWorkOrder(sessionId, 'wo_pre', () => ({ patch: { status: 'completed', verificationStatus: 'verified' } }));
  const path = await claimOne();
  assert.equal(path.blockers.conflict_paths, 1);
  assert.equal(path.blockers.human_approval_required, 1);
  assert.equal(path.blockers.HIGH_RISK_APPROVAL_REQUIRED, 1);
  await store.mutateWorkOrder(otherRoom.sessionId, 'wo_writer', () => ({ patch: { status: 'completed' } }));
  await store.upsertHost({ hostId: 'one', workspaceTree: [workspace({ pushHealth: 'warning' })] });
  assert.equal((await claimOne()).claimed, 0);
  await store.upsertHost({ hostId: 'one', workspaceTree: [workspace({ repo: 'example/unrelated' })] });
  assert.equal((await claimOne()).blockers.workspace_not_found, 2);
  await store.upsertHost({ hostId: 'one', workspaceTree: [workspace()] });
  assert.equal((await claimOne()).claimed, 1);
  assert.deepEqual((await store.getWorkOrder(sessionId, 'wo_claim')).targetHostIds, ['one']);
  assert.equal((await store.getWorkOrder(sessionId, 'wo_approval')).status, 'queued_blocked');
});

test('a taint committed after reservation revokes the route before turn publication', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  await order('wo_recheck', {}, { candidateHostIds: ['one'] });
  const create = store.createSession.bind(store);
  t.mock.method(store, 'createSession', async (spec) => {
    const execution = await create(spec);
    if (spec.workOrderId === 'wo_recheck') await store.setHostCordon('one', true, 'maintenance');
    return execution;
  });
  const result = await claimEligibleWorkOrdersForHost(store, 'one');
  assert.equal(result.blockers['node.hub/cordoned'], 1);
  const queued = await store.getWorkOrder(sessionId, 'wo_recheck');
  assert.equal(queued.status, 'queued_blocked');
  assert.equal(queued.dequeueLease, null);
  assert.deepEqual(await store.listPendingTurns('one'), []);
});

test('sweep retains conflict-only blockers while capacity is unavailable', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  await order('wo_conflicts', { conflictPaths: ['api/lib'], conflictScope: 'rollout' });
  await store.createWorkOrder('other', { workOrderId: 'wo_path', status: 'running', configSnapshot: { projectRepo },
    conflictPaths: ['api'] });
  await store.createWorkOrder('other', { workOrderId: 'wo_scope', status: 'running', configSnapshot: { projectRepo },
    conflictScope: 'rollout' });
  for (const hostId of ['one', 'two']) await store.setHostCordon(hostId, true, 'maintenance');
  await promoteQueuedBlockedWorkOrder(store, sessionId, 'wo_conflicts');
  const { dependencyState } = await store.getWorkOrder(sessionId, 'wo_conflicts');
  assert.deepEqual(dependencyState.blockers.map(({ kind }) => kind).sort(), ['conflict_paths', 'conflict_scope']);
  assert.notEqual(dependencyState.waitingOn, 'host');
});

test('claim and sweep resolve late prerequisites in rooms with over 200 historical orders', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  for (let i = 0; i < 215; i++) {
    await store.createWorkOrder(sessionId, { workOrderId: `wo_a_${i}`, status: 'stopped' });
  }
  const dependsOn = [{ kind: 'verified', workOrderId: 'wo_z_pre', roomId: sessionId, repo: projectRepo.repo }];
  const configSnapshot = { projectRepo };
  await store.createWorkOrder(sessionId, { workOrderId: 'wo_z_pre', status: 'running', configSnapshot, createdBy: { memberId: 'owner' } });
  await order('wo_claim', { dependsOn }, { candidateHostIds: ['one'] });
  await order('wo_sweep', { dependsOn }, { candidateHostIds: ['two'] });
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'one')).blockers.dependency_blocked, 1);
  await store.mutateWorkOrder(sessionId, 'wo_z_pre', () => ({ patch: { status: 'completed', verificationStatus: 'verified' } }));
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'one')).claimed, 1);
  assert.equal((await promoteQueuedBlockedWorkOrder(store, sessionId, 'wo_sweep')).state, 'dispatched');
});

test('an interrupted final conflict proof cannot publish or strand a dequeue lease', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  await order('wo_unproven', { conflictPaths: ['api'] });
  const original = store.listClaimFences.bind(store);
  let reads = 0;
  t.mock.method(store, 'listClaimFences', async (options) => {
    if (++reads === 2) throw new Error('partial storage read');
    return original(options);
  });
  const result = await claimEligibleWorkOrdersForHost(store, 'one');
  assert.equal(result.blockers.claim_failed, 1);
  assert.equal((await store.getWorkOrder(sessionId, 'wo_unproven')).dequeueLease, null);
  assert.deepEqual(await store.listPendingTurns('one'), []);
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'one')).claimed, 1);
});

test('only the creator or an owner with room access can manage an unassigned order', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  const unassigned = await order('wo_unassigned', { createdBy: { memberId: 'guest' } });
  const owners = { memberId: 'owner', role: 'owner' };
  const guest = { memberId: 'guest', role: 'family', allowedHosts: ['one'] };
  const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  assert.equal(await canAccessWorkOrderTargets(store, owners, unassigned, nodes), true);
  assert.equal(await canAccessWorkOrderTargets(store, guest, unassigned, nodes), true);
  assert.equal(await canAccessWorkOrderTargets(store, { ...guest, memberId: 'other' }, unassigned, nodes), false);
  assert.equal(await canAccessWorkOrderTargets(store, { ...guest, memberId: 'owner' }, unassigned, nodes), true);
  assert.equal(await canAccessWorkOrderTargets(store, guest, { ...unassigned, queuedDispatchSpec: { targetHostId: 'private' } }, nodes), false);
  await store.updateSession(sessionId, { hostId: 'private' });
  assert.equal(await canAccessWorkOrderTargets(store, guest, unassigned, nodes), false);
});

test('stopped and retired unassigned orders retain their ownership checks without becoming claimable', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  const guest = { memberId: 'guest', role: 'family', allowedHosts: ['one'] };
  const nodes = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  const orders = [];
  for (const status of ['failed', 'blocked', 'cancelled']) {
    const terminal = await order(`wo_${status}`, { status, createdBy: { memberId: 'guest' },
      ...(status === 'failed' ? { stoppedAt: new Date().toISOString() } : {}),
      ...(status === 'cancelled' ? { singleDeliveryExecutor: true, queuedDispatchSpec: null } : {}) });
    orders.push(terminal);
    assert.equal(await canAccessWorkOrderTargets(store, guest, terminal, nodes), true, status);
    assert.equal(await canAccessWorkOrderTargets(store, { memberId: 'owner', role: 'owner' }, terminal, nodes), true);
    assert.equal(await canAccessWorkOrderTargets(store, { ...guest, memberId: 'other' }, terminal, nodes), false);
  }
  const pinned = { ...orders[0], configSnapshot: { nodes: { private: { workspaceId: 'ws' } } } };
  assert.equal(await canAccessWorkOrderTargets(store, guest, pinned, nodes), false);
  await store.updateSession(sessionId, { hostId: 'private' });
  for (const terminal of orders) assert.equal(await canAccessWorkOrderTargets(store, guest, terminal, nodes), false);
  assert.deepEqual(await store.listQueuedClaimRefs('one', 12), []);
  const unsupported = await order('wo_unrelated', { status: 'failed', queuedDispatchSpec: null, createdBy: { memberId: 'guest' } });
  assert.equal(await canAccessWorkOrderTargets(store, { memberId: 'owner', role: 'owner' }, unsupported, nodes), false);
});

test('revoked host access, hidden workspaces and room membership fence queued claims', async (t) => {
  const { store, sessionId, order } = await fixture(t);
  await store.saveAgentNode({ agentId: 'two', adapterType: 'copilot-cli', allowedMembers: ['*'],
    hiddenWorkspaces: { guest: ['ws'] } });
  await order('wo_acl', { createdBy: { memberId: 'guest' } }, { candidateHostIds: ['private'] });
  await order('wo_ws', { createdBy: { memberId: 'guest' } }, { candidateHostIds: ['two'] });
  const room = await store.createSession({ sessionId: 'scoped', kind: 'room', memberId: 'owner', participants: ['one'] });
  await order('wo_room', {}, { candidateHostIds: ['two'] }, room.sessionId);
  assert.equal((await claimEligibleWorkOrdersForHost(store, 'private')).blockers.acl_denied, 1);
  const checked = await claimEligibleWorkOrdersForHost(store, 'two');
  assert.equal(checked.blockers.workspace_not_found, 1);
  assert.equal(checked.blockers.outside_room_scope, 1);
  assert.equal((await store.getWorkOrder(sessionId, 'wo_ws')).status, 'queued_blocked');
});
