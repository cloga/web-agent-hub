'use strict';

const { buildTelemetrySummary, normalizeFinishReason } = require('./turnTelemetryLedger');
const { summarizeLatencySeries } = require('./deviceE2eTelemetry');
const { sanitizeEscalationModelId } = require('./adaptiveModelEscalation');
const { resolveTelemetryReasoningEffort } = require('./superMasterReasoning');

const ratio = (n, total) => total ? Math.round(n / total * 10000) / 10000 : null;

function model(value) {
  const id = sanitizeEscalationModelId(value);
  if (!id || id.includes('//') || id.includes('..') || /^(?:constructor|prototype)$/i.test(id)
    || /(?:^|\/)(?:sk-|ak-|eyJ|bearer[-_]|gh[pousr]_|github_pat_)/i.test(id)) return 'unknown';
  return id;
}

function topCounts(values, limit = 8) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  if (sorted.length > limit) {
    const other = sorted.splice(limit).reduce((sum, [, n]) => sum + n, 0);
    sorted.push(['(other)', other]);
  }
  return Object.fromEntries(sorted);
}

function latency(turns, key) {
  const samples = turns.map(t => t.latencyBreakdown?.[key]).filter(Number.isFinite).sort((a, b) => a - b);
  const at = p => samples[Math.ceil(samples.length * p) - 1] ?? null;
  return { p50: at(0.5), p90: at(0.9), p95: at(0.95) };
}

function sessionStats(turns) {
  const toolCalls = turns.reduce((n, t) => n + (t.toolSummary?.calls || 0), 0);
  const failures = turns.filter(t => t.errorKind || ['failed', 'timed_out'].includes(t.finishReason)).length;
  return {
    turns: turns.length, models: topCounts(turns.map(t => model(t.modelObserved || t.modelRequested))),
    ttftMs: latency(turns, 'ttftMs'), totalMs: latency(turns, 'totalMs'), toolWaitMs: latency(turns, 'toolWaitMs'),
    toolCalls, avgToolCalls: ratio(toolCalls, turns.length), failures, failureRate: ratio(failures, turns.length),
    finishReasons: topCounts(turns.map(t => normalizeFinishReason(t.finishReason))),
  };
}

function routingStats(turns, windowHours) {
  const { turns: { escalation }, failureClusters } = buildTelemetrySummary(turns);
  const switches = Object.entries(escalation.switches).sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([pair, count]) => {
      const [from, to] = pair.split(' -> ');
      return { from: model(from), to: model(to), count };
    });
  return {
    windowHours, turns: turns.length, escalation: { ...escalation, switches },
    reasoning: topCounts(turns.map(t => resolveTelemetryReasoningEffort(t) || 'unknown'), 9),
    fallback: {
      effort: turns.filter(t => t.effortFallback).length,
      agentMode: turns.filter(t => t.agentModeFallback).length,
      requestedObservedMismatch: turns.filter(t => t.modelRequested && t.modelObserved
        && t.modelRequested !== t.modelObserved && !t.escalationMeta?.triggered).length,
    },
    failureClusters: failureClusters.slice(0, 3).map(c => ({
      model: model(c.model), finishReason: normalizeFinishReason(c.finishReason), count: c.count,
      kind: ['timeout', 'rate_limit', 'network', 'auth', 'tool', 'permission', 'provider', 'runtime']
        .includes(c.errorKind) ? c.errorKind : 'other',
    })),
  };
}

function voiceStats(device) {
  const e2e = device.diagnostics?.e2eTelemetry;
  const last = e2e?.lastTurn || device.telemetry?.lastTurn;
  const recent = e2e?.recent?.length ? e2e.recent : last ? [last] : [];
  if (!e2e?.total && !recent.length) return null;
  const series = key => {
    const source = e2e?.series?.[key];
    const { p50, p90 } = source?.count ? source : summarizeLatencySeries(recent.map(r => r[key]));
    return { p50, p90 };
  };
  return {
    deviceId: device.deviceId, turns: e2e?.total || recent.length,
    ttfaMs: series('ttfaMs'), agentTtftMs: series('agentTtftMs'), toolWaitMs: series('toolWaitMs'),
    sttMs: series('sttMs'), ttsFirstMs: series('ttsFirstMs'),
    recentTurns: recent.length, heavyTools: recent.filter(r => r.toolCalls >= 3).length,
    backgroundHandoffs: recent.filter(r => r.backgrounded).length,
    heavyHandoffs: recent.filter(r => r.handoffReason === 'heavy_tools').length,
    pauseBreakdown: e2e?.pauseBreakdown || topCounts(recent.map(r => r.pauseDiagnosis).filter(Boolean)),
  };
}

module.exports = { sessionStats, routingStats, voiceStats };
