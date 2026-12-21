'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { isPollingMonitoringEnabled } = require('../src/lib/pollingMonitorConfig');
const { wakeProjectLeadOnPatrol } = require('../src/lib/projectPatrolWake');
const { wakeSuperMasterOnStall } = require('../src/lib/superMasterThroughputWake');

function unsetPollingMonitors(t) {
  const previous = process.env.HUB_ENABLE_POLLING_MONITORS;
  delete process.env.HUB_ENABLE_POLLING_MONITORS;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_ENABLE_POLLING_MONITORS;
    else process.env.HUB_ENABLE_POLLING_MONITORS = previous;
  });
}

test('polling monitors require an explicit true value', () => {
  for (const value of ['1', 'true', ' TRUE ', ' 1 ']) {
    assert.equal(isPollingMonitoringEnabled({ HUB_ENABLE_POLLING_MONITORS: value }), true);
  }
  for (const value of [undefined, '', '0', 'false', 'yes', '01']) {
    assert.equal(isPollingMonitoringEnabled({ HUB_ENABLE_POLLING_MONITORS: value }), false);
  }
});

test('default timer registration leaves room batch maintenance active without polling', async (t) => {
  unsetPollingMonitors(t);
  const timers = new Map();
  const app = {
    http() {},
    timer(name, { handler }) { timers.set(name, handler); },
    hook: { postInvocation() {} },
  };
  const load = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    return request === '@azure/functions' ? { app } : load.call(this, request, ...args);
  });
  const cadence = t.mock.method(require('../src/functions/workOrders'), 'runSuperMasterAutomationTick', async () => {});
  require('../src/functions/sessions');
  require('../src/functions/factoryMetamonitor');
  require('../src/functions/prGovernancePatrol');
  require('../src/functions/issueOmissionPatrol');

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest(null));
  const watchBatch = t.mock.method(store, 'listActiveWatchBatchSessions');
  await timers.get('roomBatchTimeoutSweep')();
  assert.equal(watchBatch.mock.callCount(), 1);
  assert.equal(cadence.mock.callCount(), 0);
  assert.deepEqual([...timers.keys()], ['roomBatchTimeoutSweep']);

  process.env.HUB_ENABLE_POLLING_MONITORS = '1';
  await timers.get('roomBatchTimeoutSweep')();
  assert.equal(cadence.mock.callCount(), 1);
});

test('disabled patrol wakes return before reading any state or submitting a turn', async (t) => {
  unsetPollingMonitors(t);
  const unexpected = () => assert.fail('A disabled patrol wake must not touch the store or submit a turn');
  const store = new Proxy({}, { get: unexpected });
  const source = 'pr_governance';
  const member = { memberId: 'owner', role: 'owner' };
  const args = { store, source, member, findings: [{ kind: 'stalled_pr', repo: 'test/repo', prNumber: 1 }], submit: unexpected };
  const project = { projectId: 'proj-test', ownerMemberId: member.memberId, primaryRepo: 'test/repo', coordinatorSessionId: 'lead' };
  assert.deepEqual(await wakeProjectLeadOnPatrol({ ...args, project }), {
    projectId: 'proj-test', source, reason: 'polling_monitors_disabled',
  });
  assert.deepEqual(await wakeProjectLeadOnPatrol({ ...args }), {
    projectId: null, source, reason: 'polling_monitors_disabled',
  });
  assert.deepEqual(await wakeSuperMasterOnStall(args), { reason: 'polling_monitors_disabled' });
});
