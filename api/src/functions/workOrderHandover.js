'use strict';

const { app } = require('@azure/functions');
const {
  handleGetWorkOrderHandover,
  handleUpsertWorkOrderHandover,
} = require('../lib/workOrderHandover');

const route = 'sessions/{sessionId}/work-orders/{workOrderId}/handover';

app.http('sessionWorkOrdersHandoverGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route,
  handler: (req) => handleGetWorkOrderHandover(req),
});

app.http('sessionWorkOrdersHandoverUpsert', {
  methods: ['PUT', 'POST'],
  authLevel: 'anonymous',
  route,
  handler: (req) => handleUpsertWorkOrderHandover(req),
});
