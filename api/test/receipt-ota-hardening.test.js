'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateDeliveryBindingMatch } = require('../src/lib/criticAcceptance');
const { selectStackChanRelayTarget } = require('../src/lib/deviceOtaRouter');
const { wakeWorkOrderFollowup, FOLLOWUP_STATUSES } = require('../src/lib/workOrderFollowup');
const { MemoryStore } = require('../src/lib/store');

test('validateDeliveryBindingMatch skips PR_BINDING_MISMATCH for non-PR pure-ops work orders', () => {
  const pureOpsOrder = {
    workOrderId: 'wo_pure_ops_1',
    prNumber: 1004,
    verificationPrecheck: {},
  };
  const check = validateDeliveryBindingMatch({
    workOrder: pureOpsOrder,
    body: { prNumber: 1009 },
  });
  assert.equal(check.allowed, true);

  const prBoundOrder = {
    workOrderId: 'wo_pr_bound_1',
    prNumber: 1004,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/1004',
    verificationPrecheck: { prReady: { prNumber: 1004 } },
  };
  const mismatch = validateDeliveryBindingMatch({
    workOrder: prBoundOrder,
    body: { prNumber: 1009 },
  });
  assert.equal(mismatch.allowed, false);
  assert.equal(mismatch.code, 'PR_BINDING_MISMATCH');
});

test('selectStackChanRelayTarget prefers connected hardware and avoids 5s heartbeat flapping', () => {
  const t1 = '2026-12-28T09:50:00.000Z';
  const t2 = '2026-12-28T09:50:03.000Z';
  const devices = [
    {
      deviceId: 'stackchan-dell-7400',
      hostId: 'dell-7400',
      kind: 'stackchan',
      online: true,
      lanUrl: 'http://192.168.31.150:18790',
      lastSeenAt: t1,
      connectedHardwareCount: 0,
      cachedFirmware: { version: '1.6.2.5' },
    },
    {
      deviceId: 'stackchan-home-pc',
      hostId: 'home-pc',
      kind: 'stackchan',
      online: true,
      lanUrl: 'http://192.168.31.188:18790',
      lastSeenAt: t2,
      connectedHardwareCount: 0,
      cachedFirmware: { version: '1.6.2.5' },
    },
  ];
  const first = selectStackChanRelayTarget({ devices });
  assert.equal(first.ok, true);
  assert.equal(first.relayHostId, 'dell-7400');

  devices[1].connectedHardwareCount = 1;
  const activeHw = selectStackChanRelayTarget({ devices });
  assert.equal(activeHw.ok, true);
  assert.equal(activeHw.relayHostId, 'home-pc');

  const transitive = selectStackChanRelayTarget({
    devices: [
      { deviceId: 'stackchan-a', hostId: 'a', kind: 'stackchan', online: true, lanUrl: 'http://192.168.31.10:18790', lastSeenAt: '2026-12-28T09:50:00.000Z', cachedFirmware: { version: '1.6.2.5' } },
      { deviceId: 'stackchan-b', hostId: 'b', kind: 'stackchan', online: true, lanUrl: 'http://192.168.31.11:18790', lastSeenAt: '2026-12-28T09:50:20.000Z', cachedFirmware: { version: '1.6.2.5' } },
      { deviceId: 'stackchan-c', hostId: 'c', kind: 'stackchan', online: true, lanUrl: 'http://192.168.31.12:18790', lastSeenAt: '2026-12-28T09:50:40.000Z', cachedFirmware: { version: '1.6.2.5' } },
    ],
  });
  assert.equal(transitive.ok, true);
  assert.equal(transitive.relayHostId, 'b');
});

test('wakeWorkOrderFollowup releases wakeLeaseUntil immediately when runner lease throws', async () => {
  const store = new MemoryStore();
  const parent = await store.createSession({
    sessionId: 'sm_parent_lease_test',
    memberId: 'owner',
    hostId: 'host-a',
    title: 'Chief',
    isSuperMaster: true,
  });
  await store.createWorkOrder(parent.sessionId, {
    workOrderId: 'wo_lease_throw',
    title: 'Ops restart',
    status: 'completed',
    verificationStatus: 'verified',
    dispatchedBySuperMasterSessionId: parent.sessionId,
    followupHook: {
      followupId: 'fu_lease_throw',
      ownerSessionId: parent.sessionId,
      status: FOLLOWUP_STATUSES.WAKE_PENDING,
      wakeTrigger: 'verified',
      wakeEventKey: 'verified:1',
      wakeAttempts: 0,
      maxWakeAttempts: 3,
      wakeLeaseUntil: 0,
      wakeLeaseSeq: 0,
      registeredAt: '2026-12-28T09:00:00.000Z',
    },
  });

  await assert.rejects(
    () => wakeWorkOrderFollowup({
      store,
      order: { roomId: parent.sessionId, workOrderId: 'wo_lease_throw' },
      dispatch: async () => ({ delivered: false }),
      authorizeRunner: async () => true,
      buildRunnerContext: async () => { throw new Error('transient storage failure'); },
      nowMs: 1_700_000_000_000,
    }),
    /transient storage failure/,
  );

  const after = await store.getWorkOrder(parent.sessionId, 'wo_lease_throw');
  assert.equal(after.followupHook.status, FOLLOWUP_STATUSES.WAKE_PENDING);
  assert.equal(after.followupHook.wakeLeaseUntil, 0);
});
