'use strict';

// Wire schema also used by adapters/shared/tool-telemetry.mjs; the SWA API is packaged separately.
const FAILURE_KINDS = ['not_found', 'auth_or_permission', 'timeout', 'rate_limit',
  'schema_or_validation', 'network_or_upstream', 'tool_error'];
const LATENCY_BOUNDS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 300000, 86400000];
const MAX_TURN_CALLS = 4096;
const MAX_BREAKDOWN_BYTES = 2048;
const MAX_REPORT_BYTES = 32 * 1024;
const MAX_REPORT_TOOLS = 40;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const count = (values) => Object.values(values).reduce((sum, value) => sum + value, 0);

function safeToolIdentifier(value) {
  return typeof value === 'string' && /^[a-z][\w.:-]{0,63}$/i.test(value)
    && value !== 'constructor' && value !== 'prototype'
    && !/(?:^|[:._-])(?:gh[pousr]_|github_pat_|sk[-_]|akia[0-9a-z]{16}|eyJ[a-z0-9_-]+\.)/i.test(value)
    ? value : '';
}

function sanitizeFailureKinds(raw, limit = MAX_TURN_CALLS) {
  const kinds = {};
  for (const kind of FAILURE_KINDS) {
    if (integer(raw?.[kind], 1, limit)) {
      kinds[kind] = raw[kind];
      limit -= raw[kind];
    }
  }
  return kinds;
}

function sanitizeLatency(raw, calls) {
  const buckets = raw?.buckets;
  if (!Array.isArray(buckets) || !buckets.length || buckets.length > LATENCY_BOUNDS_MS.length
    || !buckets.every((n) => integer(n, 0, calls))) return null;
  const samples = count(buckets);
  const { maxMs, totalMs } = raw;
  const last = buckets.findLastIndex((n) => n > 0);
  const minMs = last > 0 ? LATENCY_BOUNDS_MS[last - 1] + 1 : 0;
  if (!integer(samples, 1, calls) || !integer(maxMs, minMs, LATENCY_BOUNDS_MS[last])
    || !integer(totalMs, maxMs, maxMs * samples)) return null;
  return { buckets: buckets.slice(0, last + 1), totalMs, maxMs };
}

function sanitizeToolBreakdown(raw) {
  const rows = [];
  const seen = new Set();
  let remaining = MAX_TURN_CALLS;
  if (!Array.isArray(raw)) return rows;
  for (const item of raw.slice(0, 16)) {
    const tool = safeToolIdentifier(item?.tool);
    if (!tool || seen.has(tool) || !integer(item.calls, 1, remaining)) continue;
    const failures = sanitizeFailureKinds(item.failures, item.calls);
    if (tool === 'report_intent' && count(failures) !== item.calls) continue;
    const latency = sanitizeLatency(item.latency, item.calls);
    const row = { tool, calls: item.calls,
      ...(count(failures) ? { failures } : {}), ...(latency ? { latency } : {}) };
    rows.push(row);
    if (Buffer.byteLength(JSON.stringify(rows)) > MAX_BREAKDOWN_BYTES) {
      rows.pop();
      continue;
    }
    remaining -= item.calls;
    seen.add(tool);
  }
  return rows;
}

function sanitizeToolEvents(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-80).filter((row) => integer(row?.ordinal, 1, MAX_TURN_CALLS)
    && integer(row.revision, 1, Number.MAX_SAFE_INTEGER)
    && ['running', 'success', 'failed', 'finished'].includes(row.status)).map((row) => ({
    label: safeToolIdentifier(row.label) || '工具',
    ordinal: row.ordinal, revision: row.revision, status: row.status,
    at: integer(row.at, 0, 8640000000000000) ? row.at : null,
    ...(integer(row.durationMs, 0, LATENCY_BOUNDS_MS.at(-1)) ? { durationMs: row.durationMs } : {}),
    ...(row.status === 'failed' && FAILURE_KINDS.includes(row.errorKind) ? { errorKind: row.errorKind } : {}),
  }));
}

function sanitizeToolExecutionTelemetry(raw, toolFailures) {
  const toolBreakdown = sanitizeToolBreakdown(raw.toolBreakdown);
  const subagentToolBreakdown = sanitizeToolBreakdown(raw.subagentToolBreakdown);
  if (!toolBreakdown.length && !subagentToolBreakdown.length) return {};
  const out = {};
  if (toolBreakdown.length) {
    const failureKinds = sanitizeFailureKinds(raw.failureKinds, toolFailures);
    const actionableToolFailures = integer(raw.actionableToolFailures, 0, toolFailures)
      ? Math.max(raw.actionableToolFailures, toolFailures - (failureKinds.not_found || 0))
      : undefined;
    out.toolBreakdown = toolBreakdown;
    out.failureKinds = failureKinds;
    if (actionableToolFailures !== undefined) out.actionableToolFailures = actionableToolFailures;
    if (raw.toolBreakdownTruncated === true || raw.toolBreakdown.length !== toolBreakdown.length) {
      out.toolBreakdownTruncated = true;
    }
  }
  if (subagentToolBreakdown.length) {
    out.subagentToolBreakdown = subagentToolBreakdown;
    if (raw.subagentToolBreakdownTruncated === true || raw.subagentToolBreakdown.length !== subagentToolBreakdown.length) {
      out.subagentToolBreakdownTruncated = true;
    }
  }
  return out;
}

function toolTelemetryProjection(message, hostId) {
  if (message.role !== 'assistant' || message.hidden || message.workOrderWait || !hostId) return null;
  const toolBreakdown = sanitizeToolBreakdown(message.reasoningMeta?.toolBreakdown);
  const subagentToolBreakdown = sanitizeToolBreakdown(message.reasoningMeta?.subagentToolBreakdown);
  if (!toolBreakdown.length && !subagentToolBreakdown.length) return null;
  return {
    toolTelemetryHost: hostId,
    ...(toolBreakdown.length
      ? {
        toolTelemetryJson: JSON.stringify(toolBreakdown),
        toolTelemetryPartial: message.reasoningMeta.toolBreakdownTruncated === true,
      }
      : {
        toolTelemetryJson: '[]',
        toolTelemetryPartial: false,
      }),
    ...(subagentToolBreakdown.length
      ? {
        subagentToolTelemetryJson: JSON.stringify(subagentToolBreakdown),
        subagentToolTelemetryPartial: message.reasoningMeta.subagentToolBreakdownTruncated === true,
      }
      : {}),
  };
}

function rollup() {
  return { calls: 0, kinds: {}, buckets: new Array(LATENCY_BOUNDS_MS.length).fill(0), totalMs: 0, maxMs: null };
}

function add(target, { calls, failures, latency }) {
  target.calls += calls;
  for (const [kind, n] of Object.entries(failures || {})) target.kinds[kind] = (target.kinds[kind] || 0) + n;
  if (latency) {
    latency.buckets.forEach((n, i) => { target.buckets[i] += n; });
    target.totalMs += latency.totalMs;
    target.maxMs = Math.max(target.maxMs ?? 0, latency.maxMs);
  }
}

function report(row) {
  const failures = count(row.kinds);
  const notFoundFailures = row.kinds.not_found || 0;
  const actionableFailures = failures - notFoundFailures;
  const durationSamples = count(row.buckets);
  const threshold = Math.ceil(0.95 * durationSamples);
  let cumulative = 0;
  const p95Bucket = row.buckets.findIndex((n) => (cumulative += n) >= threshold);
  const rate = (n) => row.calls ? Math.round(n / row.calls * 10000) / 10000 : 0;
  return {
    calls: row.calls, failures, failureRate: rate(failures),
    notFoundFailures, actionableFailures, actionableFailureRate: rate(actionableFailures),
    failureKinds: Object.fromEntries(FAILURE_KINDS.map((kind) => [kind, row.kinds[kind] || 0])),
    failureKindRates: Object.fromEntries(FAILURE_KINDS.map((kind) => [kind, rate(row.kinds[kind] || 0)])),
    durationSamples, avgMs: durationSamples ? Math.round(row.totalMs / durationSamples) : null,
    p95Ms: durationSamples ? Math.min(LATENCY_BOUNDS_MS[p95Bucket], row.maxMs) : null,
    maxMs: row.maxMs,
  };
}

function summarizeBreakdownRows(projections, jsonKey, partialKey) {
  const byTool = new Map();
  const totals = rollup();
  let sampledTurns = 0;
  let partialTurns = 0;
  for (const row of projections) {
    if (typeof row?.[jsonKey] !== 'string' || !row[jsonKey]) continue;
    let parsed;
    try { parsed = JSON.parse(row[jsonKey]); } catch { continue; }
    const tools = sanitizeToolBreakdown(parsed);
    if (!tools.length) continue;
    sampledTurns++;
    if (row[partialKey]) partialTurns++;
    for (const item of tools) {
      if (!byTool.has(item.tool)) byTool.set(item.tool, rollup());
      add(byTool.get(item.tool), item);
      add(totals, item);
    }
  }
  const ranked = Array.from(byTool, ([tool, row]) => ({ tool, ...report(row) }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const topFailing = ranked.filter((row) => row.actionableFailures)
    .sort((a, b) => b.actionableFailures - a.actionableFailures || b.actionableFailureRate - a.actionableFailureRate)
    .slice(0, 8).map(({ tool, calls, actionableFailures, actionableFailureRate, notFoundFailures }) =>
      ({ tool, calls, actionableFailures, actionableFailureRate, notFoundFailures }));
  const topSlow = ranked.filter((row) => row.durationSamples)
    .sort((a, b) => b.p95Ms - a.p95Ms || b.maxMs - a.maxMs).slice(0, 8)
    .map(({ tool, calls, durationSamples, avgMs, p95Ms, maxMs }) => ({ tool, calls, durationSamples, avgMs, p95Ms, maxMs }));
  return { totals: report(totals), tools: ranked.slice(0, MAX_REPORT_TOOLS), topFailing, topSlow,
    sampledTurns, partialTurns, omittedTools: Math.max(0, ranked.length - MAX_REPORT_TOOLS) };
}

function summarizeToolTelemetry(projections) {
  const root = summarizeBreakdownRows(projections, 'toolTelemetryJson', 'toolTelemetryPartial');
  const subagent = summarizeBreakdownRows(projections, 'subagentToolTelemetryJson', 'subagentToolTelemetryPartial');
  const result = { ...root, subagent };
  const budget = MAX_REPORT_BYTES - 1024;
  while (Buffer.byteLength(JSON.stringify(result)) > budget && (result.subagent.tools.length > 0 || result.tools.length > 0)) {
    if (result.subagent.tools.length >= result.tools.length && result.subagent.tools.length > 0) {
      result.subagent.tools.pop();
      result.subagent.omittedTools++;
    } else if (result.tools.length > 0) {
      result.tools.pop();
      result.omittedTools++;
    }
  }
  return result;
}

module.exports = {
  safeToolIdentifier,
  FAILURE_KINDS, LATENCY_BOUNDS_MS, MAX_REPORT_BYTES, sanitizeToolEvents, sanitizeToolExecutionTelemetry,
  toolTelemetryProjection, summarizeToolTelemetry,
};
