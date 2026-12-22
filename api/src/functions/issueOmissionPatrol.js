'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { runIssueOmissionPatrol } = require('../lib/issueOmissionPatrol');
const { isScheduledPatrolsEnabled } = require('../lib/scheduledPatrols');

const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function handleIssueOmissionPatrol(request, context, { store, env = process.env, reader, now } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) return reply(401, { error: 'Unauthorized' });
  if (member.role !== 'owner') return reply(403, { error: 'Issue omission patrol requires the owner role.' });
  const persist = request.method === 'POST';
  try {
    const report = await runIssueOmissionPatrol({
      store: store || getStore(env), repo: env.ISSUE_PATROL_REPO, reader, now, persist,
    });
    return reply(persist && !report.checkpointSaved ? 409 : 200, report);
  } catch {
    context?.error?.('Issue omission patrol could not load or persist its ledger state.');
    return reply(persist ? 503 : 200, {
      status: 'unknown', readOnly: !persist, modelCalls: 0, githubWrites: 0, error: 'Issue omission patrol unavailable. Retry later.',
    });
  }
}

app.http('issueOmissionPatrol', {
  route: 'super-master/work-orders/issue-patrol', methods: ['GET', 'POST'], authLevel: 'anonymous',
  handler: handleIssueOmissionPatrol,
});

if (typeof app.timer === 'function') {
  app.timer('issueOmissionPatrolSweep', {
    schedule: '0 10 * * * *',
    handler: async (_timer, context) => {
      if (!isScheduledPatrolsEnabled()) return;
      const report = await runIssueOmissionPatrol({
        store: getStore(), repo: process.env.ISSUE_PATROL_REPO, persist: true,
      });
      if (report.status === 'unknown' || !report.checkpointSaved) context?.warn?.('Issue omission patrol has incomplete coverage or a concurrent checkpoint.');
    },
  });
}

module.exports = { handleIssueOmissionPatrol };
