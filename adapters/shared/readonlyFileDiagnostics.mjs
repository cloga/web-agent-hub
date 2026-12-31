import fs from 'node:fs';
import path from 'node:path';

const MAX_JSONL_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_TAIL_SCAN_BYTES = 512 * 1024;
const MAX_JSONL_TAIL_ROWS = 50;
const MAX_TAIL_LINES = 120;
const MAX_GROUP_KEYS = 100;
const SENSITIVE_BASENAME_RE = /(?:^|[^a-z0-9])(?:env|secrets?|tokens?|auth|keys?|credentials?|cookies?|passwords?|passwd|voiceprints?|apikeys?|privatekeys?)(?:$|[^a-z0-9])/i;
const SENSITIVE_FIELD_RE = /(?:token|secret|password|passwd|cookie|authorization|apiKey|api_key|credential|privateKey|private_key)/i;
const ALLOWED_TAIL_EXT_RE = /\.(?:jsonl|json|log|txt)$/i;

function getPathValue(obj, fieldPath) {
  if (!obj || typeof obj !== 'object' || !fieldPath) return undefined;
  const parts = String(fieldPath).split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function computePercentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeNumericSeries(values) {
  if (!values.length) return { count: 0, min: null, p50: null, p75: null, p90: null, p95: null, max: null, avg: null };
  const sorted = values.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round = (v) => (Number.isInteger(v) ? v : Number(v.toFixed(2)));
  return {
    count: sorted.length,
    min: round(sorted[0]),
    p50: round(computePercentile(sorted, 50)),
    p75: round(computePercentile(sorted, 75)),
    p90: round(computePercentile(sorted, 90)),
    p95: round(computePercentile(sorted, 95)),
    max: round(sorted[sorted.length - 1]),
    avg: round(sum / sorted.length),
  };
}

function readTailText(filePath, maxBytes, fsImpl) {
  const st = fsImpl.statSync(filePath);
  if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', error: 'target must be a regular file.' };
  if (st.size === 0) return { ok: true, text: '', truncatedHead: false, fileBytes: 0 };
  if (st.size <= maxBytes) {
    return { ok: true, text: fsImpl.readFileSync(filePath, 'utf8'), truncatedHead: false, fileBytes: st.size };
  }
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fsImpl.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    return { ok: true, text: buf.subarray(0, bytesRead).toString('utf8'), truncatedHead: true, fileBytes: st.size };
  } finally {
    fsImpl.closeSync(fd);
  }
}

function validateDiagnosticBasename(filePath, requireJsonl) {
  const base = path.basename(filePath);
  if (base.startsWith('.env') || base.endsWith('.env') || SENSITIVE_BASENAME_RE.test(base)) {
    return { ok: false, code: 'SENSITIVE_FILE_BLOCKED', error: 'Sensitive/credential files cannot be read via file diagnostics; use env_keys for allowlisted *.env names.' };
  }
  if (requireJsonl && !base.toLowerCase().endsWith('.jsonl')) {
    return { ok: false, code: 'INVALID_FILE_TYPE', error: 'jsonl_query requires a *.jsonl file.' };
  }
  if (!requireJsonl && !ALLOWED_TAIL_EXT_RE.test(base)) {
    return { ok: false, code: 'INVALID_FILE_TYPE', error: 'file_tail only supports .jsonl, .json, .log, or .txt files.' };
  }
  return { ok: true };
}

function resolveAllowedDiagnosticFile(rawTarget, {
  homeDir, workspaceDir, platform, fsImpl, expandHome, safeRealpath, resolveContainmentPath, isInsideRoot,
  requireJsonl = false,
}) {
  const clean = String(rawTarget || '').trim();
  if (!clean) return { ok: false, code: 'INVALID_PATH', error: 'target file path is required.' };
  const expanded = expandHome(clean, homeDir);
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : (workspaceDir ? path.resolve(workspaceDir, expanded) : '');
  if (!resolved) return { ok: false, code: 'INVALID_PATH', error: 'target must be an absolute or ~/ path.' };

  const initialCheck = validateDiagnosticBasename(resolved, requireJsonl);
  if (!initialCheck.ok) return initialCheck;

  const candidateRoots = [
    path.join(homeDir, '.web-agent-hub'),
    ...(workspaceDir ? [workspaceDir] : []),
  ];
  const allowedRoots = candidateRoots.map((r) => safeRealpath(r, fsImpl) || path.resolve(r));
  const contained = resolveContainmentPath(resolved, fsImpl);
  if (!allowedRoots.some((root) => isInsideRoot(contained.checkPath, root, platform))) {
    return { ok: false, code: 'PATH_NOT_ALLOWLISTED', error: 'File diagnostics are restricted to ~/.web-agent-hub or workspace diagnostic files.' };
  }
  if (!contained.exists) return { ok: true, exists: false, realPath: resolved };

  const realCheck = validateDiagnosticBasename(contained.realPath, requireJsonl);
  if (!realCheck.ok) return realCheck;
  return { ok: true, exists: true, realPath: contained.realPath };
}

function redactObjectStrings(value, redactText, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, 300);
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactObjectStrings(item, redactText, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 40)) {
    if (SENSITIVE_FIELD_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactObjectStrings(v, redactText, depth + 1);
    }
  }
  return out;
}

export function runJsonlQueryDiagnostic(input = {}, ctx = {}) {
  const { fsImpl, redactDiagnosticText } = ctx;
  const filterField = String(input?.filterField || '').trim();
  const groupBy = String(input?.groupBy || '').trim();
  if ((filterField && SENSITIVE_FIELD_RE.test(filterField)) || (groupBy && SENSITIVE_FIELD_RE.test(groupBy))) {
    return { ok: false, code: 'SENSITIVE_FIELD_BLOCKED', error: 'filterField/groupBy cannot target sensitive credential fields.' };
  }
  const resolved = resolveAllowedDiagnosticFile(input?.target, { ...ctx, requireJsonl: true });
  if (!resolved.ok) return resolved;
  if (!resolved.exists) {
    return { ok: true, action: 'jsonl_query', target: resolved.realPath, exists: false, totalParsed: 0, matched: 0, rows: [] };
  }

  const read = readTailText(resolved.realPath, MAX_JSONL_SCAN_BYTES, fsImpl);
  if (!read.ok) return read;
  const lines = read.text.split(/\r?\n/);
  if (read.truncatedHead && lines.length > 0) lines.shift();

  const sinceMs = input?.since ? Date.parse(String(input.since)) : NaN;
  const untilMs = input?.until ? Date.parse(String(input.until)) : NaN;
  const hasFilterEquals = input?.filterEquals !== undefined && input?.filterEquals !== null && input?.filterEquals !== '';
  const filterGt = input?.filterGt !== undefined && input?.filterGt !== '' ? Number(input.filterGt) : NaN;
  const filterLt = input?.filterLt !== undefined && input?.filterLt !== '' ? Number(input.filterLt) : NaN;
  const metricFields = Array.isArray(input?.metricFields)
    ? input.metricFields.map((f) => String(f || '').trim()).filter((f) => f && !SENSITIVE_FIELD_RE.test(f)).slice(0, 8)
    : [];
  const rawTail = Number(input?.tail);
  const tailLimit = Number.isFinite(rawTail) ? Math.max(0, Math.min(MAX_JSONL_TAIL_ROWS, Math.floor(rawTail))) : 10;

  let totalParsed = 0;
  let malformedLines = 0;
  const matchedRows = [];
  const groups = groupBy ? Object.create(null) : null;
  let groupKeyCount = 0;
  const series = new Map(metricFields.map((f) => [f, []]));

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    totalParsed += 1;

    if (Number.isFinite(sinceMs) || Number.isFinite(untilMs)) {
      const tsRaw = row.ts ?? row.at ?? row.createdAt ?? '';
      const rowMs = Date.parse(String(tsRaw));
      if (!Number.isFinite(rowMs)) continue;
      if (Number.isFinite(sinceMs) && rowMs < sinceMs) continue;
      if (Number.isFinite(untilMs) && rowMs > untilMs) continue;
    }

    if (filterField) {
      const val = getPathValue(row, filterField);
      if (hasFilterEquals && String(val) !== String(input.filterEquals)) continue;
      if (Number.isFinite(filterGt) && !(Number(val) > filterGt)) continue;
      if (Number.isFinite(filterLt) && !(Number(val) < filterLt)) continue;
    }

    matchedRows.push(row);
    if (groups) {
      const rawKey = getPathValue(row, groupBy);
      const safeKey = redactDiagnosticText(String(rawKey ?? '(empty)'), 64).replace(/\r?\n/g, ' ').slice(0, 64);
      if (safeKey in groups) {
        groups[safeKey] += 1;
      } else if (groupKeyCount < MAX_GROUP_KEYS) {
        groups[safeKey] = 1;
        groupKeyCount += 1;
      } else {
        groups['(other)'] = (groups['(other)'] || 0) + 1;
      }
    }
    for (const field of metricFields) {
      const v = Number(getPathValue(row, field));
      if (Number.isFinite(v)) series.get(field).push(v);
    }
  }

  const metrics = {};
  for (const [field, values] of series.entries()) {
    metrics[field] = summarizeNumericSeries(values);
  }

  const tailRows = tailLimit > 0
    ? matchedRows.slice(-tailLimit).map((r) => redactObjectStrings(r, redactDiagnosticText))
    : [];

  return {
    ok: true,
    action: 'jsonl_query',
    target: resolved.realPath,
    exists: true,
    fileBytes: read.fileBytes,
    truncatedHead: read.truncatedHead,
    totalParsed,
    malformedLines,
    matched: matchedRows.length,
    ...(groups ? { groups: { ...groups } } : {}),
    ...(metricFields.length ? { metrics } : {}),
    rows: tailRows,
  };
}

export function runFileTailDiagnostic(input = {}, ctx = {}) {
  const { fsImpl, redactDiagnosticText } = ctx;
  const resolved = resolveAllowedDiagnosticFile(input?.target, { ...ctx, requireJsonl: false });
  if (!resolved.ok) return resolved;
  if (!resolved.exists) {
    return { ok: true, action: 'file_tail', target: resolved.realPath, exists: false, lineCount: 0, lines: [] };
  }

  const read = readTailText(resolved.realPath, MAX_TAIL_SCAN_BYTES, fsImpl);
  if (!read.ok) return read;
  let lines = read.text.split(/\r?\n/).filter((l) => l.length > 0);
  if (read.truncatedHead && lines.length > 0) lines.shift();

  const filterRaw = String(input?.filter || '').trim().toLowerCase();
  if (filterRaw) {
    const terms = filterRaw.split('|').map((t) => t.trim()).filter(Boolean).slice(0, 6);
    if (terms.length > 0) {
      lines = lines.filter((line) => {
        const lower = line.toLowerCase();
        return terms.some((t) => lower.includes(t));
      });
    }
  }

  const rawLimit = Number(input?.lines);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_TAIL_LINES, Math.floor(rawLimit))) : 40;
  const outLines = lines.slice(-limit).map((line) => redactDiagnosticText(line, 500));

  return {
    ok: true,
    action: 'file_tail',
    target: resolved.realPath,
    exists: true,
    fileBytes: read.fileBytes,
    truncatedHead: read.truncatedHead,
    lineCount: outLines.length,
    lines: outLines,
  };
}

export async function executeDirectReadonlyDiagnostic(diagnostic, {
  runDiagnostic,
  workspaceDir = '',
  signal = null,
  sourceName = '',
} = {}) {
  const startedAt = Date.now();
  const res = await runDiagnostic(diagnostic, { workspaceDir, signal });
  return {
    status: res?.ok === false ? 'failed' : 'ok',
    deadlineBound: true,
    zeroLlm: true,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    answer: JSON.stringify(res),
    ...(res?.ok === false && res?.error ? { error: String(res.error).slice(0, 240) } : {}),
    checkedAt: new Date().toISOString(),
    sources: sourceName ? [sourceName] : [],
  };
}
