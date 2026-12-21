'use strict';

const assert = require('node:assert/strict');
const { globSync, readFileSync } = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const workOrderRoutes = [
  ['sessionWorkOrdersList', 'GET', 'work-orders', 'handleListWorkOrders'],
  ['sessionWorkOrdersCreate', 'POST', 'work-orders', 'handleCreateWorkOrder'],
  ['sessionWorkOrdersRetry', 'POST', 'work-orders/{workOrderId}/retry', 'handleRetryWorkOrder'],
  ['sessionWorkOrdersGet', 'GET', 'work-orders/{workOrderId}', 'handleGetWorkOrder'],
  ['sessionWorkOrdersAppend', 'POST', 'work-orders/{workOrderId}/append', 'handleAppendWorkOrder'],
  ['sessionWorkOrdersStop', 'POST', 'work-orders/{workOrderId}/stop', 'handleStopWorkOrder'],
  ['sessionWorkOrdersDependencies', 'PATCH', 'work-orders/{workOrderId}/dependencies', 'handleUpdateWorkOrderDependencies'],
  ['sessionWorkOrdersVerify', 'POST', 'work-orders/{workOrderId}/verify', 'handleVerifyWorkOrder'],
  ['sessionWorkOrdersMergeResult', 'POST', 'work-orders/{workOrderId}/merge-result', 'handleWorkOrderMergeResult'],
  ['sessionWorkOrdersFollowupGet', 'GET', 'work-orders/{workOrderId}/followup', 'handleGetWorkOrderFollowup'],
  ['sessionWorkOrdersFollowupUpsert', 'POST', 'work-orders/{workOrderId}/followup', 'handleUpsertWorkOrderFollowup'],
  ['sessionWorkOrdersFollowupCancel', 'DELETE', 'work-orders/{workOrderId}/followup', 'handleCancelWorkOrderFollowup'],
  ['sessionRoomAgentsList', 'GET', 'agents', 'handleListRoomAgents'],
];

const legacyWorkOrderExports = [
  ...workOrderRoutes.map(([, , , handler]) => handler),
  'appendHumanDecisionRework',
  'detectMissedFollowups',
  'dispatchAutomaticWorkOrder',
  'flushFollowupBatches',
  'promoteQueuedBlockedWorkOrder',
  'reconcileWorkOrderLiveness',
  'reconcileWorkOrderTimeout',
  'repairSuperMasterFinding',
  'runSuperMasterAutomationTick',
  'triggerSuperMasterWorkOrderVerification',
];

const legacySessionExports = [
  'buildParticipantInfos',
  'dispatchLeadSummaryTurn',
  'dispatchTurnStartReliably',
  'handleAckParticipantCursor',
  'handleAppendMessage',
  'handleCreateRoomArtifact',
  'handleCreateSession',
  'handleCreateShare',
  'handleDeleteSession',
  'handleGetParticipantCursor',
  'handleInitRoomRepo',
  'handleListMessages',
  'handleListSessions',
  'handlePostMessage',
  'handleReadArtifactPage',
  'handleReadMessagePage',
  'handleReadPeerReferences',
  'handleSendPeerMessage',
  'handleSessionFavorites',
  'handleStopSession',
  'handleSubmitTurn',
  'handleSuperMasterCompact',
  'handleSuperMasterReset',
  'handleSuperMasterRollover',
  'handleUpdateSession',
  'pickRandomLeadHost',
  'reconcileAllExpiredRoomBatches',
  'reconcileRoomBatchTimeout',
  'runRoomBatchSweepTick',
  'selectFallbackLeadHost',
  'submitTurnForMember',
];

test('Azure discovers the work-order routes once and sessions keeps its legacy exports', () => {
  const { main } = require('../package.json');
  const apiRoot = path.resolve(__dirname, '..');
  const entryFiles = globSync(main, { cwd: apiRoot }).map((file) => path.resolve(apiRoot, file));
  assert.ok(entryFiles.includes(require.resolve('../src/functions/workOrders')));
  assert.ok(entryFiles.includes(require.resolve('../src/functions/sessions')));

  const registrations = [];
  const originalLoad = Module._load;
  Module._load = function loadWithAzureStub(name, ...args) {
    if (name === '@azure/functions') {
      return { app: { http: (routeName, options) => registrations.push([routeName, options]) } };
    }
    return originalLoad.call(this, name, ...args);
  };
  let sessions;
  let workOrders;
  let independentlyRegistered;
  try {
    workOrders = require('../src/functions/workOrders');
    independentlyRegistered = registrations.length;
    sessions = require('../src/functions/sessions');
  } finally {
    Module._load = originalLoad;
  }

  const expectedRoutes = workOrderRoutes.map(([name, method, path, handler]) => [name, {
    methods: [method],
    authLevel: 'anonymous',
    route: `sessions/{sessionId}/${path}`,
    handler: workOrders[handler],
  }]);
  const extractedNames = new Set(workOrderRoutes.map(([name]) => name));
  const extractedRoutes = (entries) => entries.filter(([name]) => extractedNames.has(name));
  assert.deepEqual(extractedRoutes(registrations.slice(0, independentlyRegistered)), expectedRoutes);
  assert.deepEqual(extractedRoutes(registrations), expectedRoutes);

  assert.deepEqual(Object.keys(sessions).sort(), [...legacySessionExports, ...legacyWorkOrderExports].sort());
  for (const [name, fn] of Object.entries(sessions)) {
    assert.equal(typeof fn, 'function', name);
  }
  for (const name of legacyWorkOrderExports) {
    assert.equal(sessions[name], workOrders[name], name);
  }
  assert.equal(sessions.reconcileWorkOrderTimeout, sessions.reconcileWorkOrderLiveness);
});

test('sessions.js stays at or below its post-extraction line count', () => {
  const source = readFileSync(require.resolve('../src/functions/sessions'), 'utf8');
  const lines = source.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(lines <= 2560, `sessions.js has ${lines} lines; the ratchet is 2560`);
});

test('extracted session CRUD and control handler modules stay under default cap and match sessions exports', () => {
  const crud = require('../src/lib/sessionCrudHandlers');
  const control = require('../src/lib/sessionControlHandlers');
  const sessions = require('../src/functions/sessions');

  assert.equal(typeof crud.computeRoomBusyMeta, 'function');
  assert.equal(typeof crud.createSessionCrudHandlers, 'function');
  for (const name of [
    'handleStopSession',
    'handleSuperMasterRollover',
    'handleSuperMasterCompact',
    'handleSuperMasterReset',
    'handleDeleteSession',
    'handleCreateShare',
    'handleInitRoomRepo',
  ]) {
    assert.equal(typeof control[name], 'function', name);
    assert.equal(sessions[name], control[name], name);
  }

  for (const mod of ['../src/lib/sessionCrudHandlers', '../src/lib/sessionControlHandlers']) {
    const lines = readFileSync(require.resolve(mod), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
    assert.ok(lines <= 800, `${mod} has ${lines} lines; must stay <= 800`);
  }
});
