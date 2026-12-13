'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getQueryParam,
  canActorUpdateParticipantCursor,
  createRoomCollaborationHandlers,
} = require('../src/lib/roomCollaborationHandlers');
const {
  resolveLeadSummaryTimeoutMs,
  getLeadSummaryDeadlineMs,
  createRoomBatchReconciler,
} = require('../src/lib/roomBatchReconciler');
const {
  loadSuperMasterPolicy,
  checkSuperMasterPolicyGate,
  createSuperMasterVerificationHandlers,
} = require('../src/lib/superMasterVerificationHandlers');

test('roomCollaborationHandlers: getQueryParam supports Map, plain object, and URL search params', () => {
  assert.equal(getQueryParam({ query: new Map([['offset', '128']]) }, 'offset'), '128');
  assert.equal(getQueryParam({ query: { limit: 4096 } }, 'limit'), '4096');
  assert.equal(getQueryParam({ url: 'https://hub.example.test/api/sessions/s1/messages/m1/page?ackOnEof=true' }, 'ackOnEof'), 'true');
  assert.equal(getQueryParam({ url: 'http://[::1' }, 'missing'), '');
});

test('roomCollaborationHandlers: canActorUpdateParticipantCursor enforces host participant ownership', () => {
  const room = {
    kind: 'room',
    participants: ['p_alpha', 'p_beta'],
    participantConfigs: {
      p_alpha: { hostId: 'host-a' },
      p_beta: { hostId: 'host-b' },
    },
  };
  assert.equal(canActorUpdateParticipantCursor({ actorType: 'member' }, room, 'p_alpha'), true);
  assert.equal(canActorUpdateParticipantCursor({ actorType: 'host', hostId: 'host-a' }, room, 'p_alpha'), true);
  assert.equal(canActorUpdateParticipantCursor({ actorType: 'host', hostId: 'host-a' }, room, 'p_beta'), false);
  assert.equal(canActorUpdateParticipantCursor({ actorType: 'host', hostId: 'host-a' }, room, 'p_unknown'), false);
  assert.equal(canActorUpdateParticipantCursor({ actorType: 'host', hostId: 'host-a' }, { kind: 'direct', hostId: 'host-a' }, 'self'), true);
});

test('roomCollaborationHandlers: factory exposes all collaboration HTTP handlers', () => {
  const handlers = createRoomCollaborationHandlers({
    getStore: () => ({}),
    sendToGroup: async () => ({ sent: false }),
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    isHostOnline: () => false,
  });
  for (const name of [
    'handleReadPeerReferences',
    'handleSendPeerMessage',
    'handleReadMessagePage',
    'handleCreateRoomArtifact',
    'handleReadArtifactPage',
    'handleGetParticipantCursor',
    'handleAckParticipantCursor',
  ]) {
    assert.equal(typeof handlers[name], 'function', `Expected handler ${name}`);
  }
});

test('roomBatchReconciler: lead summary timeout and deadline calculation', () => {
  const prev = process.env.HUB_ROOM_BATCH_TIMEOUT_MS;
  try {
    delete process.env.HUB_ROOM_BATCH_TIMEOUT_MS;
    assert.equal(resolveLeadSummaryTimeoutMs(60_000), 600_000);
    assert.equal(resolveLeadSummaryTimeoutMs(400_000), 800_000);

    const explicitTs = Date.parse('2026-12-12T10:00:00.000Z');
    assert.equal(
      getLeadSummaryDeadlineMs({
        phase: 'lead_summary',
        activeBatch: { summaryDeadlineAt: '2026-12-12T10:00:00.000Z' },
      }, 60_000),
      explicitTs,
    );
    assert.ok(Number.isNaN(getLeadSummaryDeadlineMs({ phase: 'done' }, 60_000)));
  } finally {
    if (prev === undefined) delete process.env.HUB_ROOM_BATCH_TIMEOUT_MS;
    else process.env.HUB_ROOM_BATCH_TIMEOUT_MS = prev;
  }

  const reconciler = createRoomBatchReconciler({
    getStore: () => ({}),
    sendToGroup: async () => ({ sent: false }),
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    isHostOnline: () => true,
    canMemberDispatchHost: () => ({ allowed: true }),
    buildParticipantInfos: () => [],
    buildGroupTimelinePayload: () => null,
    checkParticipantRepoDispatchReady: () => ({ ready: true }),
    dispatchTurnStartReliably: async () => ({ sent: false }),
    reconcileWorkOrderLiveness: async (_s, _r, wo) => wo,
    triggerSuperMasterWorkOrderVerification: async () => null,
    returnVerifierRework: async (_s, wo) => wo,
  });
  assert.equal(reconciler.pickRandomLeadHost([], new Map()), '');
});

test('superMasterVerificationHandlers: policy gate allows non-delegated callers and evaluates delegated policy', async () => {
  const store = {
    getSuperMasterPolicy: async () => ({
      autonomyMode: 'guarded',
      verificationMode: 'strict',
    }),
  };
  const policy = await loadSuperMasterPolicy(store, { memberId: 'owner-1' });
  assert.equal(policy.verificationMode, 'strict');

  const direct = await checkSuperMasterPolicyGate(store, { delegatedBySuperMaster: false }, 'dispatch_task');
  assert.equal(direct.allowed, true);

  const handlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: false }),
    loadNodeAndHostMaps: async () => ({ hostMap: new Map(), nodeMap: new Map() }),
    mergeAgentWithHeartbeat: () => ({}),
    isWorkOrderOwnerSession: () => true,
    authenticateWorkOrderActor: async () => ({ ok: false, status: 401, error: 'Unauthorized' }),
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: false }),
    dispatchAutomaticWorkOrder: async () => ({}),
    dispatchTurnStartReliably: async () => ({ sent: false }),
    appendWorkOrder: async () => ({ status: 200, jsonBody: {} }),
  });
  assert.equal(typeof handlers.handleVerifyWorkOrder, 'function');
  assert.equal(typeof handlers.triggerSuperMasterWorkOrderVerification, 'function');
  assert.equal(typeof handlers.returnVerifierRework, 'function');
});
