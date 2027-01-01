export const TOOL_FAILURE_KINDS = Object.freeze([
  'not_found', 'auth_or_permission', 'timeout', 'rate_limit',
  'schema_or_validation', 'network_or_upstream', 'tool_error',
]);
export const TOOL_LATENCY_BOUNDS_MS = Object.freeze([50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 300000, 86400000]);
export const MAX_TOOL_EXECUTIONS = 4096;

export function safeToolIdentifier(value) {
  return typeof value === 'string' && /^[a-z][\w.:-]{0,63}$/i.test(value)
    && value !== 'constructor' && value !== 'prototype'
    && !/(?:^|[:._-])(?:gh[pousr]_|github_pat_|sk[-_]|akia[0-9a-z]{16}|eyJ[a-z0-9_-]+\.)/i.test(value)
    ? value : '';
}

export function safeToolErrorKind(value) {
  return TOOL_FAILURE_KINDS.includes(value) ? value : '';
}

function failureFromStatus(value) {
  const code = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
  if (code === 404 || code === 410) return 'not_found';
  if (code === 401 || code === 403) return 'auth_or_permission';
  if (code === 408 || code === 504) return 'timeout';
  if (code === 429) return 'rate_limit';
  if (code === 400 || code === 415 || code === 422) return 'schema_or_validation';
  if (Number.isInteger(code) && code >= 500 && code < 600) return 'network_or_upstream';
  return '';
}

// Inspect only known error fields; never stringify a result, arguments, or metadata.
export function classifyToolFailure(...evidence) {
  const texts = [];
  for (const source of evidence.slice(0, 6)) {
    for (const value of [source, source?.error, source?.response, source?.error?.response]) {
      for (const status of [value?.statusCode, value?.status, value?.code, value]) {
        const kind = failureFromStatus(status);
        if (kind) return kind;
      }
      for (const text of [value, value?.code, value?.message, value?.text]) {
        if (typeof text === 'string') texts.push(text.slice(0, 1024));
      }
    }
  }
  const matches = (pattern) => texts.some((text) => pattern.test(text));
  // Prefer an explicit HTTP status over prose describing a wrapped error.
  for (const text of texts) {
    const status = text.match(/^\s*(\d{3})(?=\s|:|$)|\b(?:HTTP(?:\/[\d.]+)?(?:\s+(?:status|error))?|status(?:Code| code)?|server (?:returned|responded with))\s*[:=]?\s*(\d{3})\b/i);
    const kind = failureFromStatus(status?.[1] || status?.[2]);
    if (kind) return kind;
  }
  if (matches(/\b(?:eacces|eperm|unauthenticated|unauthorized|forbidden|permission denied|access denied|authentication required|invalid (?:credential|token)|(?:credentials?|token) expired)\b/i)) return 'auth_or_permission';
  if (matches(/\b(?:rate[-_ ]?limit(?:ed|ing)?|too many requests|throttl(?:ed|ing))\b/i)) return 'rate_limit';
  if (matches(/\b(?:etimedout|timed?[-_ ]?out|deadline exceeded)\b/i)) return 'timeout';
  if (matches(/\b(?:invalid (?:arguments?|parameters?|input|schema)|validation (?:error|failed)|schema (?:error|mismatch))\b/i)) return 'schema_or_validation';
  if (matches(/\b(?:enoent|not[-_ ]found|does not exist|no such file or directory)\b/i)) return 'not_found';
  if (matches(/\b(?:econn(?:reset|refused|aborted)|enotfound|eai_again|network error|fetch failed|service unavailable|bad gateway|upstream error)\b/i)) return 'network_or_upstream';
  return 'tool_error';
}

export function summarizeToolExecutions(steps) {
  const tools = new Map();
  const failureKinds = {};
  let toolFailures = 0;
  let scanned = 0;
  let toolBreakdownTruncated = false;
  for (const { name, status, errorKind, start, end } of steps) {
    if (++scanned > MAX_TOOL_EXECUTIONS) {
      toolBreakdownTruncated = true;
      break;
    }
    if (status !== 'failed' && (status !== 'success' || name === 'report_intent')) continue;
    const kind = status === 'failed' ? safeToolErrorKind(errorKind) || 'tool_error' : '';
    if (kind) {
      failureKinds[kind] = (failureKinds[kind] || 0) + 1;
      toolFailures++;
    }
    const tool = safeToolIdentifier(name) || 'unknown_tool';
    if (!tools.has(tool)) {
      if (tools.size === 16) {
        toolBreakdownTruncated = true;
        continue;
      }
      tools.set(tool, { tool, calls: 0 });
    }
    const row = tools.get(tool);
    row.calls++;
    if (kind) {
      row.failures ??= {};
      row.failures[kind] = (row.failures[kind] || 0) + 1;
    }
    const durationMs = end - start;
    if (start !== null && end !== null && durationMs >= 0 && durationMs <= TOOL_LATENCY_BOUNDS_MS.at(-1)) {
      const latency = row.latency ??= { buckets: [], totalMs: 0, maxMs: 0 };
      const bucket = TOOL_LATENCY_BOUNDS_MS.findIndex((bound) => durationMs <= bound);
      while (latency.buckets.length <= bucket) latency.buckets.push(0);
      latency.buckets[bucket]++;
      latency.totalMs += durationMs;
      latency.maxMs = Math.max(latency.maxMs, durationMs);
    }
  }
  const toolBreakdown = [];
  for (const row of tools.values()) {
    toolBreakdown.push(row);
    if (JSON.stringify(toolBreakdown).length > 2048) {
      toolBreakdown.pop();
      toolBreakdownTruncated = true;
    }
  }
  return {
    toolFailures, failureKinds, toolBreakdown, toolBreakdownTruncated,
    actionableToolFailures: toolFailures - (failureKinds.not_found || 0),
  };
}
