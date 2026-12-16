'use strict';

const { app } = require('@azure/functions');
const { getStore } = require('../lib/store');
const {
  isLiveE2eAuthorized, normalizeSha, validId, reply, pendingPage, parseReport, readCanaryReport, writeLiveE2eReport,
} = require('../lib/liveE2eReport');

async function handlePending(request, { store, env = process.env } = {}) {
  if (!isLiveE2eAuthorized(request, env)) return reply(403, { error: 'Owner or deploy probe authentication required.' });
  const deployedCommit = normalizeSha(request.query.get('deployedCommit'));
  const cursor = request.query.get('cursor');
  const parts = cursor?.split(':');
  if (!deployedCommit || (parts && (parts.length !== 2 || !parts.every(validId)))) {
    return reply(400, { error: 'Expected a full deployedCommit and optional continuation cursor.' });
  }
  const after = parts && { roomId: parts[0], workOrderId: parts[1] };
  const page = await pendingPage(store || getStore(env), deployedCommit, after, AbortSignal.timeout(10000));
  return reply(200, page);
}

async function handleReport(request, { store, env = process.env } = {}) {
  if (!isLiveE2eAuthorized(request, env)) return reply(403, { error: 'Owner or deploy probe authentication required.' });
  const body = await request.json().catch(() => null);
  const reports = parseReport(body, env);
  if (!reports) return reply(400, { error: 'Expected one or up to 25 distinct, valid live probe reports.' });
  store ||= getStore(env);
  const results = [];
  for (const report of reports) {
    if (report.probeTrack === 'canary_observation') {
      const order = await store.getWorkOrder(report.roomId, report.workOrderId);
      const observation = await readCanaryReport(store, order);
      if (observation?.deployedCommit === report.deployedCommit && observation.outcome === report.outcome
        && observation.checkedAt === report.checkedAt) {
        results.push(await writeLiveE2eReport(store, observation, { canary: true }));
        continue;
      }
    }
    results.push(await writeLiveE2eReport(store, report));
  }
  return reply(Array.isArray(body.results) ? 200 : results[0].status, { results });
}

for (const [name, method, route, handle] of [
  ['liveE2ePending', 'GET', 'live-e2e/pending', handlePending],
  ['liveE2eReport', 'POST', 'live-e2e/report', handleReport],
]) app.http(name, { methods: [method], route, authLevel: 'anonymous', handler: (request) => handle(request) });

module.exports = { handlePending, handleReport };
