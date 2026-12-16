'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { AzureStorageStore } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { ROUTED_FOLLOWUP_ROLE } = require('../src/lib/protocol');
const { buildAgentDashboard: build } = require('../src/lib/agentDashboard');
const buildAgentDashboard = (store, member, now) => build(store, member, () => false, () => now);

const originalLoad = Module._load;
let registration;
Module._load = function (id, ...args) {
  if (id === '@azure/functions') return { app: { http: (name, spec) => { if (name === 'agentDashboard') registration = spec; } } };
  return originalLoad.call(this, id, ...args);
};
try {
  require('../src/functions/agentDashboard');
} finally {
  Module._load = originalLoad;
}

const now = Date.parse('2026-12-16T02:37:00.000Z');
const time = (minutes) => new Date(now - minutes * 60_000).toISOString();
const member = { memberId: 'member-a', role: 'member', allowedHosts: [] };
const group = `mg_${'2a'.repeat(16)}`;
const node = (agentId, allowedMembers = [member.memberId]) => ({ agentId, allowedMembers, displayName: `Agent ${agentId}` });
const room = (sessionId, hosts, memberId = member.memberId) => ({ sessionId, memberId, kind: 'room', participants: hosts });
const order = (workOrderId, overrides = {}) => ({
  workOrderId, roomId: 'room-a', title: `Task ${workOrderId}`, projectRepo: 'org/repo',
  status: 'running', targetHostId: 'worker', createdAt: time(30), ...overrides,
});

test('route is member-authenticated, GET only and never caches the response', async (t) => {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('dashboard must not call GitHub or an LLM'));
  assert.equal(registration.route, 'agent-dashboard');
  assert.deepEqual(registration.methods, ['GET']);
  const anonymous = await registration.handler({ headers: new Headers() });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers['Cache-Control'], 'no-store');
  const old = { ...process.env };
  t.after(() => {
    for (const key of ['HUB_MEMBERS_JSON', 'HUB_SESSION_SECRET', 'HUB_ALLOW_MEMORY_STORE', 'NODE_ENV']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  process.env.NODE_ENV = 'test';
  process.env.HUB_ALLOW_MEMORY_STORE = '1';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ ...member, username: 'test-member' }]);
  process.env.HUB_SESSION_SECRET = 'test-dashboard-session-secret';
  const cookie = buildSessionCookie(signSessionToken(member.memberId)).split(';')[0];
  const response = await registration.handler({ headers: new Headers({ cookie }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.jsonBody.ok, true);
});

test('applies node, room, work-order and session ACL before projecting roles and counts', async () => {
  const seen = [];
  const localPath = ['C:', 'Users', 'private-user'].join('\\');
  const store = {
    listAgentNodes: async () => [node('worker'), node('reviewer'), node('offline'), node('foreign', ['someone-else'])],
    listHosts: async () => [
      { hostId: 'worker', adapterType: 'copilot-cli', lastSeenAt: time(0), activeTurnsCount: 3, queuedTurnsCount: 2,
        machine: 'private-hostname', workspaceTree: [{ path: localPath, git: { pushHealth: 'warning' } }],
        machineGroupId: group, loadSummary: { cpuPct: 0, memoryPct: 40, sampledAtMs: now } },
      { hostId: 'reviewer', adapterType: 'dsh', lastSeenAt: time(0),
        loadSummary: { cpuPct: 90, memoryPct: 20, sampledAtMs: Date.parse(time(2)) } },
    ],
    listSessionsForMember: async () => [
      room('room-a', ['worker', 'reviewer']), room('mixed-room', ['worker', 'foreign']),
      room('foreign-room', ['worker'], 'someone-else'),
      { sessionId: 'foreign-exec', memberId: 'someone-else', hostId: 'worker' },
      { sessionId: 'review-session', memberId: member.memberId, hostId: 'reviewer' },
      { sessionId: 'routed-run', memberId: member.memberId, hostId: 'worker', isSuperMaster: true,
        sessionRole: ROUTED_FOLLOWUP_ROLE },
    ],
    listWorkOrders: async (id, _, opts) => {
      seen.push(id);
      assert.equal(opts.projection, 'summary');
      assert.equal(opts.allowBlobRead, false);
      return [
        order('dual', { prUrl: 'https://github.com/org/repo/pull/42', verificationStatus: 'verifying',
          verifierHostId: 'reviewer', verifierSessionId: 'review-session', verificationStartedAt: time(1),
          nodes: { worker: { status: 'completed', startedAt: time(9) } },
          appends: [{ targetHostId: 'worker', status: 'running', rework: true, startedAt: time(2), execSessionId: 'foreign-exec' }] }),
        order('foreign-target', { targetHostIds: ['worker', 'foreign'] }),
        order('foreign-row', { roomId: 'foreign-room' }),
        order('next', { title: `Queued at ${localPath}`, status: 'queued_blocked',
          dependencyState: { blockers: [{ kind: 'conflict_paths', reason: localPath }] } }),
        order('recent', { status: 'completed', verificationStatus: 'verified', verifiedAt: time(6), verifierHostId: 'reviewer' }),
        order('too-old', { status: 'completed', completedAt: time(1441) }),
      ];
    },
  };
  const snapshot = await buildAgentDashboard(store, member, now);
  assert.deepEqual(seen, ['room-a']);
  assert.deepEqual(snapshot.summary, { totalAgents: 3, onlineCount: 2, workingCount: 2, idleCount: 0,
    offlineCount: 1, runningWorkOrdersCount: 1, verifyingCount: 1, queuedWorkOrdersCount: 1, needsDecisionCount: 0 });
  const { agents } = snapshot;
  assert.deepEqual(agents.map((agent) => agent.hostId), ['reviewer', 'worker', 'offline']);
  const [reviewer, worker, offline] = agents;
  assert.deepEqual(reviewer.activeWork.map((item) => [item.stageLabel, item.currentRunStartedAt, item.execSessionId]),
    [['独立审校中', time(1), 'review-session']]);
  assert.deepEqual(worker.activeWork.map((item) => [item.stageLabel, item.currentRunStartedAt, item.execSessionId, item.prNumber]),
    [['自动返工中', time(2), undefined, 42]]);
  assert.equal(worker.otherActiveTurnsCount, 2);
  assert.equal(worker.pushHealthSummary, 'warning');
  assert.deepEqual(worker.load, { cpuPct: 0, memPct: 40, fresh: true, sampledAt: time(0), machineGroupId: group });
  assert.equal(reviewer.load.cpuPct, null);
  assert.equal(reviewer.load.fresh, false);
  assert.equal(offline.load.memPct, null);
  assert.deepEqual(worker.queuedWork.map((item) => item.workOrderId), ['next']);
  assert.equal(worker.queuedWork[0].waitReason, '等待路径冲突解除');
  assert.deepEqual(reviewer.recentCompleted.map((item) => item.title), ['Task recent']);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-hostname|private-user|foreign|too-old/);
});

test('Azure dashboard on a cold store reads inline summaries without initializing or downloading Blobs', async () => {
  const store = Object.create(AzureStorageStore.prototype);
  const createTable = async () => {};
  let blobInitializations = 0;
  store.blobContainer = { createIfNotExists: async () => { blobInitializations++; } };
  store._downloadJsonBlob = () => assert.fail('must never download a Blob');
  store.hostsTable = { createTable, async *listEntities() {} };
  store.messagesTable = { createTable };
  store.authTable = { createTable, async *listEntities() { yield { payloadJson: JSON.stringify(node('worker')) }; } };
  store.sessionsTable = { createTable, async *listEntities({ queryOptions }) {
    if (queryOptions.filter.startsWith("PartitionKey eq 'session'")) {
      yield { payloadJson: JSON.stringify(room('room-a', ['worker'])) };
    } else {
      yield { listSummaryJson: JSON.stringify(order('inline')) };
      yield { payloadBlobKey: 'legacy-order.json' };
    }
  } };
  assert.deepEqual((await buildAgentDashboard(store, member, now)).agents[0].activeWork.map((item) => item.workOrderId), ['inline']);
  assert.equal(blobInitializations, 0);
  await store.listHosts();
  assert.equal(blobInitializations, 1, 'regular store calls must still initialize Blob storage');
});

test('excludes hidden workspace work and respects queued and relocated append attempts', async () => {
  const store = {
    listAgentNodes: async () => [
      { ...node('worker'), hiddenWorkspaces: { [member.memberId]: ['private'] } },
      node('backup'),
      node('foreign', ['someone-else']),
    ],
    listHosts: async () => [
      { hostId: 'worker', lastSeenAt: time(0), queuedTurnsCount: 'invalid',
        loadSummary: { cpuPct: 10, sampledAtMs: now } },
      { hostId: 'backup', lastSeenAt: time(0),
        machineGroupId: 'private-hostname', loadSummary: { memoryPct: 40, sampledAtMs: Date.parse(time(5)) } },
    ],
    listSessionsForMember: async () => [room('room-a', ['worker', 'backup'])],
    listWorkOrders: async () => [
      order('private-workspace', { targetWorkspaceId: 'private' }),
      order('private-append', { appends: [{ targetHostId: 'foreign', status: 'running' }] }),
      order('queued-append', { status: 'running', nodes: { worker: { status: 'completed' } },
        appends: [{ targetHostId: 'worker', status: 'queued', createdAt: time(3) }] }),
      order('relocated-append', { nodes: { worker: { status: 'completed' } },
        appends: [{ targetHostId: 'backup', status: 'running', startedAt: time(1) }] }),
    ],
  };
  const snapshot = await buildAgentDashboard(store, member, now);
  const [backup, worker] = snapshot.agents;
  assert.equal(backup.hostId, 'backup');
  assert.deepEqual(backup.activeWork.map((item) => [item.workOrderId, item.currentRunStartedAt]), [['relocated-append', time(1)]]);
  assert.equal(backup.load.machineGroupId, null);
  assert.equal(worker.load.cpuPct, 10);
  assert.equal(worker.load.memPct, null);
  assert.equal(worker.queuedTurnsCount, null);
  assert.deepEqual(worker.queuedWork.map((item) => item.workOrderId), ['queued-append']);
  assert.equal(snapshot.summary.runningWorkOrdersCount, 1);
  assert.equal(snapshot.summary.queuedWorkOrdersCount, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-|foreign/);
});

test('enforces the actual UTF-8 envelope with stable, explicit overflows and no fake turns', async () => {
  const nodes = Array.from({ length: 270 }, (_, i) => node(`worker-${String(i).padStart(3, '0')}`));
  const orders = nodes.slice(0, 7).flatMap(({ agentId }) => Array.from({ length: 24 }, (_, i) =>
    order(`${agentId}-${i}`, { title: '測'.repeat(220), status: i < 10 ? 'running' : 'queued', targetHostId: agentId })));
  const snapshot = await buildAgentDashboard({
    listAgentNodes: async () => nodes,
    listHosts: async () => [{ hostId: 'worker-000', lastSeenAt: time(0), activeTurnsCount: 10 }],
    listSessionsForMember: async () => [room('room-a', [nodes[0].agentId])],
    listWorkOrders: async () => orders,
  }, member, now);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 48 * 1024);
  assert.equal(snapshot.summary.totalAgents, 270);
  assert.equal(snapshot.agents.length + snapshot.agentsOverflowCount, 270);
  assert.equal(snapshot.summary.runningWorkOrdersCount, 70);
  assert.ok(snapshot.agents[0].activeWork.length > 0, 'large fleets must still reserve space for active work');
  assert.equal(snapshot.agents[0].otherActiveTurnsCount, 0);
  assert.equal(snapshot.agents[0].activeWork.length + snapshot.agents[0].activeOverflowCount, 10);
  assert.equal(snapshot.agents[0].queuedWork.length + snapshot.agents[0].queuedOverflowCount, 14);
});
