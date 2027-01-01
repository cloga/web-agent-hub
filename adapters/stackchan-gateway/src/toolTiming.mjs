// Gateway bundles run standalone. Match the Hub tool identifier guard, never
// derive a name from free-form progress text, tool inputs or error messages.
export function toolIdentifier(value) {
  return typeof value === 'string' && /^[a-z][\w.:-]{0,63}$/i.test(value)
    && value !== 'constructor' && value !== 'prototype'
    && !/(?:^|[:._-])(?:gh[pousr]_|github_pat_|sk[-_]|akia[0-9a-z]{16}|eyJ[a-z0-9_-]+\.)/i.test(value)
    ? value : '';
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function milliseconds(value) {
  return count(value) !== null && value <= 86_400_000 ? value : null;
}

export function mergeToolRows(rows) {
  const tools = new Map();
  for (const row of rows) {
    const tool = toolIdentifier(row?.tool ?? row?.name ?? row?.toolName);
    const calls = count(row?.calls);
    if (!tool || !calls) continue;
    const failures = row.failures && typeof row.failures === 'object' && !Array.isArray(row.failures)
      ? Object.values(row.failures).reduce((sum, n) => sum + (count(n) ?? 0), 0)
      : count(row.failures) ?? 0;
    const total = milliseconds(row.latency?.totalMs ?? row.totalMs ?? row.durationMs);
    const max = milliseconds(row.latency?.maxMs ?? row.maxMs) ?? (calls === 1 ? total : null);
    const item = tools.get(tool) ?? { tool, calls: 0, failures: 0, totalMs: null, maxMs: null };
    item.calls += calls;
    item.failures += Math.min(calls, failures);
    if (total !== null) item.totalMs = (item.totalMs ?? 0) + total;
    if (max !== null) item.maxMs = Math.max(item.maxMs ?? 0, max);
    tools.set(tool, item);
  }
  return [...tools.values()];
}

// Revisions replace an ordinal, so start + finish + replay count once.
export function observeTool(steps, event) {
  const ordinal = count(event?.ordinal);
  const tool = toolIdentifier(event?.name ?? (ordinal ? event.label : null));
  if (!tool || (!ordinal && event?.phase !== 'finish' && event?.phase !== 'start')) return;
  const key = ordinal || event.id || (event.phase === 'finish'
    ? [...steps].find(([, row]) => row.tool === tool && row.running)?.[0] : null) || Symbol();
  const prior = steps.get(key);
  const revision = count(event.revision);
  if (prior && revision !== null && prior.revision >= revision) return;
  if (!prior && steps.size >= 80) return;
  const running = event.phase === 'start' || event.status === 'running';
  const at = count(event.at) ?? Date.now();
  const duration = milliseconds(event.durationMs) ?? (!running && prior?.running ? milliseconds(at - prior.at) : null);
  steps.set(key, {
    tool, revision, running, at, calls: 1, failures: event.status === 'failed' || event.success === false ? 1 : 0,
    totalMs: duration, maxMs: duration,
  });
}

export function voiceToolMetrics(msg, observed = {}) {
  const rm = msg?.reasoningMeta;
  const tel = msg?.turnTelemetry;
  const sources = [rm?.toolBreakdown, tel?.toolBreakdown, msg?.toolBreakdown, tel?.toolSummary?.topTools, msg?.toolSummary?.topTools];
  let rows = sources.find((value) => Array.isArray(value) && value.length);
  if (!rows) {
    const steps = new Map();
    const events = msg?.toolEvents?.length ? msg.toolEvents : msg?.toolTrace?.tools;
    if (Array.isArray(events)) for (const event of events.slice(-80)) observeTool(steps, event);
    rows = steps.size ? [...steps.values()] : observed.toolBreakdown || [];
  }
  const toolBreakdown = mergeToolRows(rows.slice(0, 80)).slice(0, 16);
  const toolWaitMs = milliseconds(rm?.toolWaitMs ?? tel?.toolWaitMs ?? tel?.latencyBreakdown?.toolWaitMs
    ?? msg?.toolWaitMs ?? msg?.latencyBreakdown?.toolWaitMs ?? observed.toolWaitMs)
    ?? toolBreakdown.reduce((sum, row) => row.totalMs === null ? sum : (sum ?? 0) + row.totalMs, null);
  const slowest = toolBreakdown.reduce((best, row) => (row.maxMs ?? -1) > (best?.maxMs ?? -1) ? row : best, null);
  const toolCalls = count(rm?.toolCalls) ?? count(msg?.toolCallCount) ?? count(tel?.toolCalls)
    ?? count(msg?.toolCalls) ?? count(msg?.toolTrace?.totalCount)
    ?? (Math.max(count(observed.toolCalls) ?? 0, toolBreakdown.reduce((n, row) => n + row.calls, 0)) || count(observed.toolCalls));
  return {
    toolCalls, toolWaitMs, toolBreakdown,
    slowestTool: slowest?.tool ?? (toolIdentifier(rm?.slowestTool ?? tel?.slowestTool ?? msg?.slowestTool ?? observed.slowestTool) || null),
    slowestToolMs: slowest?.maxMs ?? milliseconds(rm?.slowestToolMs ?? tel?.slowestToolMs ?? msg?.slowestToolMs ?? observed.slowestToolMs),
  };
}
