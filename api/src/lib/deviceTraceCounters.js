'use strict';

function counters(source, keys) {
  return Object.fromEntries(keys.filter(k => Number.isSafeInteger(source?.[k]) && source[k] >= 0)
    .map(k => [k, source[k]]));
}

function traceCounters({ turnTrace, ambientGate, cloudConnectivity }) {
  const trace = counters(turnTrace, ['total']);
  const byDecision = counters(turnTrace?.byDecision, [
    'replied', 'backgrounded', 'agent_incomplete', 'barge_in_ignored', 'filtered', 'dropped', 'error', 'silent',
  ]);
  if (Object.keys(byDecision).length) trace.byDecision = byDecision;
  const gate = counters(ambientGate, ['evaluated', 'passed', 'dropped', 'deferred']);
  const cloud = counters(cloudConnectivity, ['consecutiveFailures']);
  for (const key of ['online', 'alertActive']) {
    if (typeof cloudConnectivity?.[key] === 'boolean') cloud[key] = cloudConnectivity[key];
  }
  return {
    ...(Object.keys(trace).length && { turnTrace: trace }),
    ...(Object.keys(gate).length && { ambientGate: gate }),
    ...(Object.keys(cloud).length && { cloudConnectivity: cloud }),
  };
}

module.exports = { traceCounters };
