'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const registeredTimers = new Map();
const origLoad = Module._load;
Module._load = function patchedLoad(request, ...args) {
  if (request === '@azure/functions') {
    return {
      app: {
        http() {},
        timer(name, opts) { registeredTimers.set(name, opts.handler); },
        hook: { postInvocation() {} },
      },
    };
  }
  return origLoad.call(this, request, ...args);
};

const { isScheduledPatrolsEnabled } = require('../src/lib/scheduledPatrols');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
const { handleHostHeartbeat, flushHeartbeatOrchestrationSweeps } = require('../src/functions/hosts');
const sessions = require('../src/functions/sessions');
const prGovernance = require('../src/lib/prGovernancePatrol');
const factoryMetamonitor = require('../src/lib/factoryMetamonitorTick');
const issueOmission = require('../src/lib/issueOmissionPatrol');
require('../src/functions/factoryMetamonitor');
require('../src/functions/prGovernancePatrol');
require('../src/functions/issueOmissionPatrol');

function saveEnv(t, keys) {
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('isScheduledPatrolsEnabled defaults to false and requires explicit "1"', () => {
  assert.equal(isScheduledPatrolsEnabled({}), false);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: '' }), false);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: '0' }), false);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: 'false' }), false);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: 'true' }), false);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: '1' }), true);
  assert.equal(isScheduledPatrolsEnabled({ HUB_ENABLE_SCHEDULED_PATROLS: ' 1 ' }), true);
});

test('host heartbeat skips all background patrols by default while keeping room batch sweep active', async (t) => {
  saveEnv(t, ['HUB_ENABLE_SCHEDULED_PATROLS', 'HUB_HOST_TOKENS_JSON']);
  delete process.env.HUB_ENABLE_SCHEDULED_PATROLS;
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'worker-patrol': 'patrol-test-host-token' });

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { resetStoreForTest(null); });

  await store.saveAgentNode({ agentId: 'worker-patrol', adapterType: 'copilot-cli', allowedMembers: ['owner'] });

  let cadenceCalls = 0;
  let prPatrolCalls = 0;
  let metamonitorCalls = 0;
  let roomSweepCalls = 0;
  t.mock.method(sessions, 'runSuperMasterAutomationTick', async () => { cadenceCalls += 1; return { status: 'ok' }; });
  t.mock.method(sessions, 'runRoomBatchSweepTick', async () => { roomSweepCalls += 1; return { swept: 0 }; });
  t.mock.method(prGovernance, 'runPrGovernancePatrolTick', async () => { prPatrolCalls += 1; return { status: 'ok' }; });
  t.mock.method(factoryMetamonitor, 'runFactoryMetamonitorTick', async () => { metamonitorCalls += 1; return { status: 'ok' }; });

  const makeReq = () => ({
    method: 'POST',
    headers: { authorization: 'Bearer patrol-test-host-token', 'x-hub-host-id': 'worker-patrol' },
    json: async () => ({ activeTurnsCount: 0 }),
  });
  const res = await handleHostHeartbeat(makeReq());
  await flushHeartbeatOrchestrationSweeps(store);
  assert.equal(res.status, 200);
  assert.equal(cadenceCalls, 0, 'super-master cadence must not run on heartbeat by default');
  assert.equal(prPatrolCalls, 0, 'PR governance patrol must not run on heartbeat by default');
  assert.equal(metamonitorCalls, 0, 'factory metamonitor patrol must not run on heartbeat by default');
  assert.equal(roomSweepCalls, 1, 'active room batch sweep must remain enabled on heartbeat');

  // Opting in via HUB_ENABLE_SCHEDULED_PATROLS=1 re-enables heartbeat patrols.
  process.env.HUB_ENABLE_SCHEDULED_PATROLS = '1';
  const enabledRes = await handleHostHeartbeat(makeReq());
  await flushHeartbeatOrchestrationSweeps(store);
  assert.equal(enabledRes.status, 200);
  assert.equal(cadenceCalls, 1, 'super-master cadence runs on heartbeat when explicitly opted in');
  assert.equal(prPatrolCalls, 1, 'PR governance patrol runs on heartbeat when explicitly opted in');
  assert.equal(metamonitorCalls, 1, 'factory metamonitor patrol runs on heartbeat when explicitly opted in');
});

test('all scheduled patrol timers are no-ops by default', async (t) => {
  saveEnv(t, ['HUB_ENABLE_SCHEDULED_PATROLS']);
  delete process.env.HUB_ENABLE_SCHEDULED_PATROLS;

  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => { resetStoreForTest(null); });

  let factoryCalls = 0;
  let prCalls = 0;
  let issueCalls = 0;
  t.mock.method(factoryMetamonitor, 'runFactoryMetamonitorTick', async () => { factoryCalls += 1; return { status: 'ok' }; });
  t.mock.method(prGovernance, 'runPrGovernancePatrolTick', async () => { prCalls += 1; return { status: 'ok' }; });
  t.mock.method(issueOmission, 'runIssueOmissionPatrol', async () => { issueCalls += 1; return { status: 'ok', checkpointSaved: true }; });

  assert.ok(registeredTimers.has('roomBatchTimeoutSweep'));
  assert.ok(registeredTimers.has('factoryMetamonitorSweep'));
  assert.ok(registeredTimers.has('prGovernancePatrolSweep'));
  assert.ok(registeredTimers.has('issueOmissionPatrolSweep'));

  await registeredTimers.get('factoryMetamonitorSweep')({}, {});
  await registeredTimers.get('prGovernancePatrolSweep')({}, {});
  await registeredTimers.get('issueOmissionPatrolSweep')({}, {});

  assert.equal(factoryCalls, 0, 'factoryMetamonitorSweep must be a no-op by default');
  assert.equal(prCalls, 0, 'prGovernancePatrolSweep must be a no-op by default');
  assert.equal(issueCalls, 0, 'issueOmissionPatrolSweep must be a no-op by default');
});
