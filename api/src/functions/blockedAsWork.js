'use strict';

const { app } = require('@azure/functions');
const {
  handleGetBlockedAsWork,
  handleBlockedTakeover,
  handleCompleteEvidenceTask,
  handleRecordCriticVerdict,
  handleExecuteCompensation,
  handleHandoffContinuation,
  handleRecordL3Approval,
} = require('../lib/blockedAsWork');

const base = 'blocked-as-work/{roomId}/{workOrderId}';

for (const [name, method, route, handle] of [
  ['getBlockedAsWork', 'GET', base, handleGetBlockedAsWork],
  ['claimBlockedAsWorkTakeover', 'POST', `${base}/takeover`, handleBlockedTakeover],
  ['completeBlockedAsWorkEvidenceTask', 'POST', `${base}/evidence-task`, handleCompleteEvidenceTask],
  ['recordBlockedAsWorkCriticVerdict', 'POST', `${base}/critic-verdicts`, handleRecordCriticVerdict],
  ['executeBlockedAsWorkCompensation', 'POST', `${base}/compensate`, handleExecuteCompensation],
  ['handoffBlockedAsWorkContinuation', 'POST', `${base}/handoff`, handleHandoffContinuation],
  ['recordBlockedAsWorkL3Approval', 'POST', `${base}/l3-approval`, handleRecordL3Approval],
]) {
  app.http(name, {
    methods: [method],
    route,
    authLevel: 'anonymous',
    handler: (req) => handle(req),
  });
}
