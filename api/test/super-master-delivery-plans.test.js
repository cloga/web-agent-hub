'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createHash } = require('node:crypto');

const routes = new Map();
const load = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http: (id, route) => routes.set(id, route) } };
  return load.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
const { setSuperMasterCadence, runSuperMasterCadence } = require('../src/lib/superMasterCadence');
let startIsolatedVerification, verifyOrder;
try {
  require('../src/functions/deliveryPlans');
  ({ startIsolatedVerification } = require('../src/lib/superMasterVerifier'));
  ({ handleVerifyWorkOrder: verifyOrder } = require('../src/functions/sessions'));
} finally {
  Module._load = load;
}

const NOW = Date.parse('2026-12-14T01:00:00Z');
const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
const nextCheckAt = new Date(NOW - 1).toISOString();
const interval = 15 * 60_000;
const definition = { title: 'Verify the delivery', steps: [
  { stepId: 'ship', dependsOn: ['audit'], nextCheckAt },
  { stepId: 'audit', dependsOn: [], nextCheckAt },
] };
const orderRef = (workOrderId, deliveryKey = '1:0', roomId = 'sm_original') => ({ roomId, workOrderId, deliveryKey });

async function fixture(t) {
  const values = {
    HUB_MEMBERS_JSON: JSON.stringify([member, { memberId: 'other', role: 'family', allowedHosts: ['*'] }]),
    HUB_SESSION_SECRET: 'synthetic-plan-session-secret',
    WEB_PUBSUB_CONNECTION_STRING: '',
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const store = new MemoryStore();
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Delivery plan tests must not use a network'));
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  await store.createSession({ sessionId: 'sm_original', hostId: 'hub', isSuperMaster: true, memberId: 'owner' });
  await store.createSession({ sessionId: 'sm_other', hostId: 'hub', isSuperMaster: true, memberId: 'other' });
  await setSuperMasterCadence({ store, member, settings: { daily_proactive: false, weekly_dreaming: false } });
  const call = (method, body, { memberId = 'owner', planId = 'p1', stepId } = {}) => {
    const route = routes.get(stepId ? 'deliveryPlanBinding' : 'deliveryPlan');
    assert.ok(route.methods.includes(method));
    const cookie = buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0];
    return route.handler({ method, params: { planId, stepId }, headers: { cookie }, json: async () => body });
  };
  const dispatch = () => assert.fail('Delivery plans must not dispatch');
  const tick = (nowMs, triggerHostId) => runSuperMasterCadence({ store, nowMs, triggerHostId, members: [member], dispatch, repair: dispatch });
  const order = (id, patch = {}, roomId = 'sm_original') => store.createWorkOrder(roomId, {
    workOrderId: id, createdAt: new Date(NOW).toISOString(), status: 'completed',
    batchAttempt: 1, nodes: { worker: { execSessionId: `exec_${id}`, turnId: `turn_${id}` } },
    targetHostIds: ['worker'], createdBy: { memberId: roomId === 'sm_other' ? 'other' : 'owner' },
    configSnapshot: { executionMode: 'readonly', projectRepo: { repo: 'example/project' } },
    verificationAttempts: 2, boundedPivot: { count: 1 }, maxTriageAttempts: 2,
    verificationStatus: 'pending_verification', ownerKind: 'super_master', dispatchedBySuperMasterSessionId: roomId,
    acceptanceCriteria: ['Regression tests pass'],
    prompt: 'PRIVATE_TASK_TEXT', ...patch,
  });
  const read = async () => (await call('GET')).jsonBody.plan;
  const bind = async (stepId, ref, expectedRevision) => call('PUT', { ...ref,
    expectedRevision: expectedRevision ?? (await read()).revision,
  }, { stepId });
  return { store, call, tick, order, read, bind };
}

test('real registered API creates an idempotent DAG and isolates member plans and source orders', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('PUT', { ...definition, steps: [
    { ...definition.steps[0] }, { ...definition.steps[1], dependsOn: ['ship'] },
  ] })).status, 400);
  const made = await Promise.all([f.call('PUT', definition), f.call('PUT', definition)]);
  assert.deepEqual(made.map(({ status }) => status).sort(), [200, 201]);
  assert.equal((await f.call('PUT', { ...definition, title: 'Different goal' })).status, 409);
  assert.equal((await f.call('GET', null, { memberId: 'other' })).status, 404);
  assert.equal((await f.call('PUT', definition, { memberId: 'other' })).status, 201);
  await f.order('wo_foreign', {}, 'sm_other');
  assert.equal((await f.bind('audit', orderRef('wo_foreign', '1:0', 'sm_other'))).status, 404);
  await f.order('wo_audit');
  assert.equal((await f.bind('audit', orderRef('wo_audit'))).status, 200);
  const plan = await f.read();
  assert.equal(plan.ownerMemberId, member.memberId);
  assert.equal(plan.steps.find((step) => step.stepId === 'ship').phase, 'blocked');
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_TASK_TEXT|executionMode|boundedPivot|verificationAttempts/);
  await f.store.mutateWorkOrder('sm_original', 'wo_audit', (order) => ({ patch: {
    batchAttempt: 2, nodes: { worker: { ...order.nodes.worker, turnId: 'retry_audit' } },
  } }));
  assert.equal((await f.bind('audit', orderRef('wo_audit', '1:0'), plan.revision)).status, 409);
  assert.equal((await f.bind('audit', orderRef('wo_audit', '2:0'), plan.revision)).status, 200);
  assert.equal((await f.bind('audit', orderRef('wo_audit', '2:0'), plan.revision)).status, 200, 'Receipt-less binding retry is idempotent');
});

test('cadence records overdue metadata but ignores completed and unbound legacy acceptance after rollover', async (t) => {
  const f = await fixture(t);
  await f.call('PUT', definition);
  await f.order('wo_audit', {
    verificationStatus: 'verified', verifiedAt: new Date(NOW).toISOString(),
    acceptedDelivery: { deliveryKey: '1:0', evidence: 'unbound historical acceptance' },
  });
  await f.bind('audit', orderRef('wo_audit'));
  await f.store.updateSession('sm_original', { archivedAt: new Date(NOW).toISOString(), hidden: true });
  await f.store.createSession({ sessionId: 'sm_next', hostId: 'hub', isSuperMaster: true, memberId: 'owner' });
  await setSuperMasterCadence({ store: f.store, member, settings: { daily_proactive: false, weekly_dreaming: false } });
  await f.tick(NOW);
  const { steps } = await f.read();
  assert.equal(steps.find((step) => step.stepId === 'audit').phase, 'ready');
  assert.equal(steps.find((step) => step.stepId === 'ship').phase, 'blocked');
  assert.equal(steps.find((step) => step.stepId === 'audit').attentionSince, nextCheckAt);
  assert.deepEqual(await f.store.listMessages('sm_original'), []);
  const order = await f.store.getWorkOrder('sm_original', 'wo_audit');
  assert.deepEqual([order.verificationAttempts, order.boundedPivot.count, order.maxTriageAttempts], [2, 1, 2]);
});

test('authorized heartbeat drives SLA attention and an unrelated host cannot trigger it', async (t) => {
  const f = await fixture(t);
  await f.store.saveAgentNode({ agentId: 'hub', allowedMembers: ['owner'] });
  await f.store.saveAgentNode({ agentId: 'foreign', allowedMembers: ['other'] });
  await f.call('PUT', definition);
  await f.tick(NOW, 'foreign');
  assert.equal((await f.read()).steps[0].attentionSince, undefined);
  await f.tick(NOW, 'hub');
  assert.equal((await f.read()).steps[0].attentionSince, nextCheckAt);
});

test('cadence scans a bounded batch and reaches the tail beyond one revisit window', async (t) => {
  const f = await fixture(t);
  const plans = Array.from({ length: 121 }, (_, n) => `goal_${String(n).padStart(3, '0')}`);
  for (const planId of plans) assert.equal((await f.call('PUT', definition, { planId })).status, 201);
  const checked = async () => {
    const records = await Promise.all(plans.map((planId) => f.call('GET', null, { planId })));
    return records.filter(({ jsonBody }) => jsonBody.plan.steps.every((step) => step.attentionSince === nextCheckAt)).length;
  };
  await f.tick(NOW);
  assert.equal(await checked(), 8);
  for (let minute = 1; minute <= 15; minute++) await f.tick(NOW + minute * 60_000);
  assert.equal(await checked(), 121);
});

async function verifierRequestFactory(f) {
  const token = 'synthetic-plan-verifier';
  const tokenHash = `sha256:${createHash('sha256').update(token).digest('hex')}`;
  const hosts = ['hub', 'worker', 'reviewer'].map((hostId) => ({
    hostId, adapterType: hostId === 'worker' ? 'dsh' : 'copilot-cli',
    online: true, activeTurnsCount: hostId === 'hub' ? 1 : 0,
  }));
  for (const host of hosts) {
    await f.store.saveAgentNode({ ...host, agentId: host.hostId, allowedMembers: ['owner'], tokenHash });
    await f.store.upsertHost(host);
  }
  const sha = '1234567890abcdef1234567890abcdef12345678';
  return async (order) => {
    const started = await startIsolatedVerification({
      store: f.store, roomId: order.roomId, workOrder: order, smSession: await f.store.getSession(order.roomId),
      hosts, member, policy: { parallelVerification: true, verificationMode: 'strict' },
      dispatch: async () => ({ delivered: true }), send: async () => ({ sent: true }),
    });
    assert.ok(started.verifierSession);
    return {
      headers: { authorization: `Bearer ${token}`, 'x-hub-host-id': started.verifierSession.hostId },
      params: { sessionId: order.roomId, workOrderId: order.workOrderId },
      json: async () => ({
        superMasterSessionId: started.verifierSession.sessionId,
        sourceMessageId: started.triggerMessageId, verdict: 'verified',
        evidence: `Independently checked every acceptance criterion at commit ${sha}; regression tests PASSED.`,
      }),
    };
  };
}

test('a verifier opened before an execution binding change cannot approve the new binding', async (t) => {
  const f = await fixture(t);
  const request = await verifierRequestFactory(f);
  const order = await f.order('wo_audit', { resultPreview: 'Commit 1234567890abcdef1234567890abcdef12345678; tests PASSED.' });
  await f.call('PUT', definition);
  await f.bind('audit', orderRef(order.workOrderId));
  const verdict = await request(order);
  await f.store.mutateWorkOrder(order.roomId, order.workOrderId, (current) => ({ patch: {
    nodes: { worker: { ...current.nodes.worker, execSessionId: 'exec_replacement', turnId: 'turn_replacement' } },
  } }));
  assert.equal((await f.bind('audit', orderRef(order.workOrderId))).status, 200);
  assert.equal((await verifyOrder(verdict)).status, 200, 'The existing verdict API is unchanged');
  await f.tick(NOW);
  assert.equal((await f.read()).steps.find((step) => step.stepId === 'audit').phase, 'ready');
});

test('a stop that wins the work-order write fences consumption after an earlier receipt read', async (t) => {
  const f = await fixture(t);
  const request = await verifierRequestFactory(f);
  const order = await f.order('wo_audit', { resultPreview: 'Commit 1234567890abcdef1234567890abcdef12345678; tests PASSED.' });
  await f.call('PUT', definition);
  await f.bind('audit', orderRef(order.workOrderId));
  assert.equal((await verifyOrder(await request(order))).status, 200);
  const read = f.store.getWorkOrder.bind(f.store);
  let interleaved = false;
  t.mock.method(f.store, 'getWorkOrder', async (...args) => {
    const snapshot = await read(...args);
    if (!interleaved && snapshot?.workOrderId === order.workOrderId) {
      interleaved = true;
      await f.store.mutateWorkOrder(order.roomId, order.workOrderId, () => ({ patch: {
        status: 'stopped', verificationStatus: 'stopped', stoppedAt: new Date(NOW).toISOString(),
      } }));
    }
    return snapshot;
  });
  await f.tick(NOW);
  assert.equal(interleaved, true);
  assert.equal((await f.read()).steps.find((step) => step.stepId === 'audit').phase, 'ready');
});

test('only persisted isolated acceptance unlocks each step once across fault, stale generation and tick replay', async (t) => {
  const f = await fixture(t);
  const request = await verifierRequestFactory(f);
  const resultPreview = 'Commit 1234567890abcdef1234567890abcdef12345678; regression tests PASSED.';
  const ship = await f.order('wo_ship', { resultPreview });
  const audit = await f.order('wo_audit', { resultPreview });
  await f.order('wo_unrelated');
  const verify = async (order) => assert.equal((await verifyOrder(await request(order))).status, 200);
  const step = async (stepId) => (await f.read()).steps.find((s) => s.stepId === stepId);
  await f.call('PUT', definition);
  await f.bind('ship', orderRef(ship.workOrderId));
  await f.bind('audit', orderRef(audit.workOrderId));
  assert.equal((await f.bind('audit', orderRef('wo_unrelated'))).status, 409);

  await verify(ship);
  await f.tick(NOW);
  assert.equal((await step('ship')).phase, 'blocked', 'A receipt cannot bypass its dependency');

  const auditVerdict = await request(audit);
  const mutate = f.store.mutateWorkOrder.bind(f.store);
  const failedVerdict = t.mock.method(f.store, 'mutateWorkOrder', async (...args) => {
    if (args[1] === audit.workOrderId) throw new Error('injected verdict write failure');
    return mutate(...args);
  });
  await assert.rejects(verifyOrder(auditVerdict), /injected verdict write failure/);
  failedVerdict.mock.restore();
  await f.tick(NOW + interval);
  assert.equal((await step('audit')).phase, 'ready');
  assert.equal((await verifyOrder(auditVerdict)).status, 200);

  const replacement = await f.order('wo_audit_next', { continuationOf: orderRef(audit.workOrderId),
    pivotRoot: orderRef(audit.workOrderId), resultPreview });
  await f.store.mutateWorkOrder(audit.roomId, audit.workOrderId, () => ({ patch: {
    supersededBy: orderRef(replacement.workOrderId),
  } }));
  assert.equal((await f.bind('audit', orderRef(audit.workOrderId))).status, 409);
  assert.equal((await f.bind('audit', orderRef(replacement.workOrderId))).status, 200);
  await f.tick(NOW + 2 * interval);
  assert.equal((await step('audit')).phase, 'ready', 'Old acceptance must not bind to a successor');

  await verify(replacement);
  const update = f.store.updateDeliveryPlan.bind(f.store);
  const fault = t.mock.method(f.store, 'updateDeliveryPlan', async (...args) => {
    if (args[2].planId === 'p1') throw new Error('injected goal write failure');
    return update(...args);
  });
  await f.tick(NOW + 3 * interval);
  fault.mock.restore();
  assert.equal((await step('audit')).phase, 'ready', 'A failed CAS does not consume durable evidence');
  const claimed = await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId);
  assert.ok(claimed.deliveryPlanConsumption, 'The work-order half of the commit is already durable');
  const revision = (await f.read()).revision;
  const retryAt = NOW + 3 * interval + 60_000;
  await Promise.all(Array.from({ length: 5 }, () => f.tick(retryAt, 'hub')));
  const advanced = await f.read();
  assert.equal(advanced.revision, revision + 1);
  assert.deepEqual(advanced.steps.map(({ phase }) => phase), ['accepted', 'ready']);
  await f.tick(retryAt + 60_000, 'hub');
  const accepted = await f.read();
  assert.equal(accepted.revision, revision + 2);
  assert.deepEqual(accepted.steps.map(({ phase }) => phase), ['accepted', 'accepted']);
  await f.tick(NOW + 4 * interval);
  assert.deepEqual(await f.read(), accepted);
  assert.equal((await f.store.getWorkOrder(audit.roomId, audit.workOrderId)).boundedPivot.count, 1);
  assert.equal((await f.store.getWorkOrder(replacement.roomId, replacement.workOrderId)).verificationAttempts, 2);
  assert.doesNotMatch(JSON.stringify(accepted), /PRIVATE_TASK_TEXT|Independently checked|deployment|mergeStatus/);
  assert.deepEqual((await f.store.listMessages('sm_original')).filter((msg) => msg.role === 'user'), []);
});

test('Azure plan rows use conditional replacement and survive a new store instance and failed write', async () => {
  const entities = new Map();
  let etag = 0, fail = false;
  const error = (statusCode) => Object.assign(new Error('Synthetic table failure'), { statusCode });
  const key = (partitionKey, rowKey) => JSON.stringify([partitionKey, rowKey]);
  const table = {
    async getEntity(partitionKey, rowKey) {
      const current = entities.get(key(partitionKey, rowKey));
      if (!current) throw error(404);
      return { ...current };
    },
    async createEntity(row) {
      const id = key(row.partitionKey, row.rowKey);
      if (entities.has(id)) throw error(409);
      entities.set(id, { ...row, etag: String(++etag) });
    },
    async updateEntity(row, mode, condition) {
      const id = key(row.partitionKey, row.rowKey);
      assert.equal(mode, 'Replace');
      assert.ok(condition.etag && condition.etag !== '*');
      if (fail) throw error(500);
      if (entities.get(id)?.etag !== condition.etag) throw error(412);
      entities.set(id, { ...row, etag: String(++etag) });
    },
    listEntities({ queryOptions: { filter } }) {
      const match = /^PartitionKey eq '([^']+)' and RowKey gt '([^']*)' and nextSweepAt gt '' and nextSweepAt le '([^']+)'$/.exec(filter);
      assert.ok(match, 'Scan is restricted to the member partition and due records');
      return { async *byPage({ maxPageSize }) {
        assert.equal(maxPageSize, 8);
        const [, partitionKey, after, now] = match;
        yield [...entities.values()].filter((row) => row.partitionKey === partitionKey && row.rowKey > after
          && row.nextSweepAt && row.nextSweepAt <= now);
      } };
    },
  };
  const open = () => Object.assign(Object.create(AzureStorageStore.prototype), { sessionsTable: table, _ensureInit: async () => {} });
  const row = { planId: 'p1', ownerMemberId: 'owner', revision: 1, nextSweepAt: nextCheckAt };
  assert.equal(await open().createDeliveryPlan('owner', row), true);
  assert.equal(await open().createDeliveryPlan('owner', row), false);
  fail = true;
  await assert.rejects(open().updateDeliveryPlan('owner', 1, { ...row, revision: 2 }), { statusCode: 500 });
  assert.deepEqual(await open().getDeliveryPlan('owner', 'p1'), row);
  assert.equal(await open().getDeliveryPlan('other', 'p1'), null);
  assert.deepEqual(await open().listDueDeliveryPlans('owner', nextCheckAt, 8), [row]);
  assert.deepEqual(await open().listDueDeliveryPlans('other', nextCheckAt, 8), []);
  fail = false;
  const race = await Promise.all([open(), open()].map((store) => store.updateDeliveryPlan('owner', 1, { ...row, revision: 2 })));
  assert.deepEqual(race.sort(), [false, true]);
  assert.equal((await open().getDeliveryPlan('owner', 'p1')).revision, 2);
});
