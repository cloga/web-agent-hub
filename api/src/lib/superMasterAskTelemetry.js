'use strict';

const { TERMINAL_WINDOW_MS, acceptsSourceReply, askElapsed } = require('./superMasterSourceAttempt');

const CLIENT_RESULTS = ['http_acknowledged', 'deadline_rejected', 'conflict', 'http_failure',
  'request_timeout', 'confirmation_unknown'];
const CLIENT_TIMINGS = ['postMs', 'runnerDurationMs', 'runnerTtftMs'];
const SERVER_TIMINGS = ['dispatchMs', 'receivedMs', 'startedMs', 'firstReplyMs', 'storedMs', 'terminalMs', 'overallMs'];
const validMs = (value) => Number.isInteger(value) && value >= 0 && value <= 240000;

async function recordAnswerReceipt(store, run, hostId, body) {
  const raw = body.observation;
  if (!raw || !CLIENT_RESULTS.includes(raw.result)) {
    return { status: 400, jsonBody: { code: 'INVALID_ANSWER_RECEIPT', error: 'Invalid answer receipt observation.' } };
  }
  const observation = { result: raw.result };
  for (const key of CLIENT_TIMINGS) if (validMs(raw[key])) observation[key] = raw[key];
  let submitting = false;
  const updated = await store.mutateSuperMasterRun(run.runId, (current) => {
    const target = current.results.find((r) => r.hostId === hostId);
    const cutoff = Date.parse(current.deadlineAt) + TERMINAL_WINDOW_MS;
    submitting = Boolean(current.askWaitMode && current.answerReceiptTelemetry === true
      && Date.now() < cutoff && acceptsSourceReply(current, hostId, body.attempt)
      && target && !target.answerDelivery && target.stages?.dispatch !== 'not_sent');
    if (!submitting) return null;
    return { ...current, results: current.results.map((r) => r === target ? { ...r, pendingAnswerDelivery: observation } : r) };
  });
  return submitting && updated?.results.some((r) => r.hostId === hostId && r.answerDelivery)
    ? { status: 200, jsonBody: { ok: true } }
    : { status: 409, jsonBody: { code: 'ANSWER_RECEIPT_CONFLICT', error: 'The source is no longer accepting this observation.' } };
}

function summarizeAskTelemetry(runs) {
  const bucket = (...labels) => Object.fromEntries([...labels, 'unknown'].map((label) => [label, 0]));
  const population = { kind: 'selected_bounded_runs', runs: runs.length, sources: 0, receiptEnabledSources: 0 };
  const status = bucket('pending', 'ok', 'failed', 'timeout', 'offline', 'forbidden', 'mcp_unavailable');
  const dispatch = bucket('sent', 'not_sent', 'unconfirmed');
  const serverReply = bucket('received', 'stored', 'late', 'storage_deadline');
  const clientReceipt = bucket(...CLIENT_RESULTS);
  const terminal = bucket('not_started', 'completed', 'failed', 'cancelled');
  const timing = Object.fromEntries([...SERVER_TIMINGS, ...CLIENT_TIMINGS].map((key) => [key, { observed: 0, sum: 0, maxMs: 0 }]));
  const count = (counts, label) => { counts[Object.hasOwn(counts, label) ? label : 'unknown']++; };
  const duration = (key, ms) => {
    if (!validMs(ms)) return;
    const stat = timing[key];
    stat.observed++;
    stat.sum += ms;
    stat.maxMs = Math.max(stat.maxMs, ms);
  };
  for (const run of runs) {
    if (run.completedAt) duration('overallMs', askElapsed(run, Date.parse(run.completedAt)));
    for (const source of run.results) {
      population.sources++;
      if (run.answerReceiptTelemetry && source.stages?.dispatch !== 'not_sent') population.receiptEnabledSources++;
      const attempt = run.sourceAttempts?.find((candidate) => candidate.hostId === source.hostId);
      count(status, source.status);
      count(dispatch, source.stages?.dispatch);
      count(serverReply, source.stages?.reply);
      count(clientReceipt, source.answerDelivery?.result);
      count(terminal, attempt?.terminal?.outcome);
      for (const key of ['dispatchMs', 'firstReplyMs', 'storedMs']) duration(key, source.stages?.[key]);
      for (const key of ['receivedMs', 'startedMs']) duration(key, (attempt || source.stages)?.[key]);
      if (attempt?.terminal) duration('terminalMs', askElapsed(run, Date.parse(attempt.terminal.observedAt)));
      for (const key of CLIENT_TIMINGS) duration(key, source.answerDelivery?.[key]);
    }
  }
  for (const [key, { observed, sum, maxMs }] of Object.entries(timing)) {
    timing[key] = { observed, ...(observed ? { meanMs: Math.round(sum / observed), maxMs } : {}) };
  }
  return { population, status, dispatch, serverReply, clientReceipt, terminal, timing };
}

module.exports = { recordAnswerReceipt, summarizeAskTelemetry };
