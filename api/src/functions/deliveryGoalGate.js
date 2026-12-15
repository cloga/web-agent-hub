'use strict';

const { app } = require('@azure/functions');
const { RECOMMENDED_ADAPTER_VERSIONS } = require('./hosts');
const {
  handleRegisterGoalGate,
  handleGetGoalGate,
  handleRegisterScenario,
  handleRecordEvidence,
  handleSettleGoalGate,
} = require('../lib/deliveryGoalGate');

const base = 'delivery-goal-gates/{roomId}/{workOrderId}';
const defaultOptions = { recommendedVersions: RECOMMENDED_ADAPTER_VERSIONS };

for (const [name, method, route, handle] of [
  ['registerDeliveryGoalGate', 'PUT', base, handleRegisterGoalGate],
  ['getDeliveryGoalGate', 'GET', base, handleGetGoalGate],
  ['registerDeliveryGoalScenario', 'POST', `${base}/scenarios`, handleRegisterScenario],
  ['recordDeliveryGoalEvidence', 'POST', `${base}/evidence`, handleRecordEvidence],
  ['settleDeliveryGoalGate', 'POST', `${base}/settle`, handleSettleGoalGate],
]) {
  app.http(name, {
    methods: [method],
    route,
    authLevel: 'anonymous',
    handler: (req) => handle(req, defaultOptions),
  });
}
