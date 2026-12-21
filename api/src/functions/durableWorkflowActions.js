'use strict';

const { app } = require('@azure/functions');
const { handleDurableWorkflowAction } = require('../lib/durableWorkflowActions');

app.http('durableWorkflowAction', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'internal/durable-workflows/action',
  handler: handleDurableWorkflowAction,
});

module.exports = {
  handleDurableWorkflowAction,
};
