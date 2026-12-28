'use strict';

const crypto = require('node:crypto');
const { readInternalDesignReview } = require('./superMaster');
const { canonicalAcceptanceCriteria, latestDeliveryAppend } = require('./workOrders');

const MAX_PROGRESS_CHECKPOINTS = 5;
const DEFAULT_BACKGROUND_WAIT_MAX_MS = 30 * 60 * 1000;
const MIN_BACKGROUND_WAIT_MAX_MS = 60 * 1000;
const MAX_BACKGROUND_WAIT_MAX_MS = 2 * 60 * 60 * 1000;
const MAX_SEEN_EVENT_IDS = 32;
const MAX_ADVISORY_FINDINGS = 12;
const MAX_BLOCKING_FINDINGS = 20;
const MAX_FINDING_FILES = 8;
const MAX_PROGRESS_HISTORY = 8;

const EXHAUSTIVE_PASS_CATEGORIES = [
  'boundary',
  'security_acl',
  'store_parity',
  'concurrency',
  'error_handling',
  'test_coverage',
  'contract',
];

const GATE_SUBJECT = String.raw`(?:CI|(?:unit[ \t]+)?tests?|builds?|(?:CI[ \t]+)?(?:checks?|jobs?)(?:[ \t]+(?!(?:not|never)[ \t])['"\x60]?[\w.-]+['"\x60]?)?)`;
const GATE_FAILURE_CLAIM = String.raw`(?:${GATE_SUBJECT}(?:[ \t]*(?:/|\bor\b)[ \t]*${GATE_SUBJECT})*[ \t]+(?:(?:has|have)[ \t]+)?failed|exited[ \t]+with[ \t]+(?:(?:exit[ \t]+)?code[ \t]+[1-9]\d*|(?:a[ \t]+)?non[- ]?zero[ \t]+exit[ \t]+code))`;
const REPORTED_GATE_FAILURE_RE = new RegExp(String.raw`\b${GATE_FAILURE_CLAIM}\b`, 'i');
const NEGATED_GATE_FAILURE_RE = new RegExp(
  String.raw`\b(?:no|none[ \t]+of|zero|0|without|neither|nor|not|never)[ \t]+(?:(?:evidence|confirmation|indication)[ \t]+that[ \t]+)?(?:(?:the|an?|any|all|both|of|required|exact-head|api|integration|browser|\d+)[ \t]+)*${GATE_FAILURE_CLAIM}\b`,
  'gi',
);
// Coordinated "whether" alternatives stay uncertain; a new reporting clause can assert a failure.
const GATE_CLAUSE_BOUNDARY = String.raw`[.!?](?=\s|$)|,(?![ \t]*(?:and|or)[ \t]+whether\b)|[;\r\n\u2013\u2014]|(?<!\S)--(?!\S)|\b(?:but|however|whereas|yet)\b`
  + String.raw`|\band(?=[ \t]+(?:(?:the[ \t]+)?(?:local[ \t]+)?(?:(?:CI|test|build|command)[ \t]+)?(?:output|logs?|results?)[ \t]+(?:confirms?|shows?|reports?)`
  + String.raw`|(?:I|we)[ \t]+(?:independently[ \t]+)?(?:verified|confirmed)[ \t]+that)\b)`;
const UNCONFIRMED_GATE_CLAUSE_RE = new RegExp(
  String.raw`\b(?:unclear|unknown|unsure|uncertain|unverified|unconfirmed|not[ \t]+(?:clear|known|sure|certain|verified|confirmed)`
  + String.raw`|(?:cannot|can['\u2019]t|could[ \t]+not|couldn['\u2019]t|unable[ \t]+to)[ \t]+(?:tell|determine|verify|confirm))`
  + String.raw`[ \t]+(?:whether|if|that)\b(?:(?!${GATE_CLAUSE_BOUNDARY}).)*`,
  'gi',
);

const TRUSTED_WAIT_KINDS = new Set(['critic', 'ci', 'background_job', 'subagent']);
const TRUSTED_WAIT_STATUSES = new Set(['queued', 'in_progress', 'waiting']);
const BLOCKING_CATEGORIES = new Set([
  'explicit_requirement',
  'requirement',
  'gate_failure',
  'ci_failure',
  'test_failure',
  'build_failure',
  'lint_failure',
  'security',
  'security_acl',
  'acl',
  'privacy',
  'redaction',
  'data_loss',
  'correctness',
  'regression',
  'contract',
  'boundary',
  'store_parity',
  'concurrency',
  'error_handling',
  'test_coverage',
]);
const P0_CATEGORIES = new Set([
  'gate_failure',
  'ci_failure',
  'test_failure',
  'security',
  'security_acl',
  'acl',
  'privacy',
  'redaction',
  'data_loss',
]);
const PROTECTED_HIGH_RISK_PREFIXES = [
  '.github/workflows/',
  'config/human-approval-paths.json',
  'scripts/agent-risk-tier.mjs',
  'api/src/lib/auth.js',
  'api/src/lib/azureAuth.js',
  'api/src/lib/githubAuth.js',
  'api/src/lib/humanBoundaryGate.js',
];

function resolveBackgroundWaitMaxMs(env = process.env) {
  const raw = Number(env && env.HUB_WORK_ORDER_WAIT_MAX_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_BACKGROUND_WAIT_MAX_MS;
  return Math.max(MIN_BACKGROUND_WAIT_MAX_MS, Math.min(MAX_BACKGROUND_WAIT_MAX_MS, Math.floor(raw)));
}

function normalizePath(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeRepoRelativePath(value) {
  const unwrapped = String(value || '').trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
  const normalized = normalizePath(unwrapped).replace(/:\d+(?::\d+)?$/, '').replace(/^['"`(]+|['"`),.;:]+$/g, '');
  if (!normalized || normalized.length > 260) return '';
  if (normalized.includes('\0') || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return '';
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) return '';
  return normalized;
}

function normalizeFindingCategory(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/[\s/-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function pushBoundedUnique(list, value, maxLen = MAX_SEEN_EVENT_IDS) {
  const arr = Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item) : [];
  if (!value) return arr.slice(-maxLen);
  if (arr.includes(value)) return arr.slice(-maxLen);
  return [...arr, value].slice(-maxLen);
}

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;

function normalizeFullSha(value) {
  const raw = String(value || '').trim();
  return FULL_SHA_RE.test(raw) ? raw.toLowerCase() : '';
}

function normalizePositiveInt(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

function isTrustedWaitSource(kind, wait) {
  const source = wait?.source;
  if (!source) return true; // Backwards-compatible for legacy structured host payloads without source descriptor
  if (typeof source !== 'object') return false;
  if (source.authoritative !== true || source.deliveryBound !== true) return false;
  if (kind === 'critic' && source.readOnlyScopeVerified !== true) return false;
  if (kind === 'ci' && source.authoritativeCiSource !== true) return false;
  return true;
}

function doesDeliveryBindingMatchExpected(binding, expectedBinding) {
  if (!binding || typeof binding !== 'object' || !expectedBinding || typeof expectedBinding !== 'object') {
    return true;
  }
  const expWo = String(expectedBinding.workOrderId || '').trim();
  const gotWo = String(binding.workOrderId || '').trim();
  if (expWo && gotWo && expWo !== gotWo) return false;
  const expTurn = String(expectedBinding.turnId || '').trim();
  const gotTurn = String(binding.turnId || '').trim();
  if (expTurn && gotTurn && expTurn !== gotTurn) return false;
  const expRepo = String(expectedBinding.repo || '').trim().toLowerCase();
  const gotRepo = String(binding.repo || '').trim().toLowerCase();
  if (expRepo && gotRepo && expRepo !== gotRepo) return false;
  const expPr = normalizePositiveInt(expectedBinding.prNumber);
  const gotPr = normalizePositiveInt(binding.prNumber);
  if (expPr && gotPr && expPr !== gotPr) return false;
  const expSha = normalizeFullSha(expectedBinding.headSha);
  const gotSha = normalizeFullSha(binding.headSha);
  if (expSha && gotSha && expSha !== gotSha) return false;
  return true;
}

function isTrustedInFlightWaitPayload(body, expectedBinding = null) {
  if (!body || typeof body !== 'object') return false;
  if (body.role === 'system' || ['failed', 'timed_out', 'cancelled', 'stopped'].includes(String(body.status || '').toLowerCase())) {
    return false;
  }
  const deliveryState = String(body.deliveryState || body.executionState?.phase || '').trim().toLowerCase();
  const wait = body.backgroundWait && typeof body.backgroundWait === 'object' ? body.backgroundWait : null;
  if (deliveryState !== 'in_flight' || !wait) return false;
  const kind = String(wait.kind || '').trim().toLowerCase();
  const ref = String(wait.ref || wait.runId || wait.jobId || wait.checkId || '').trim();
  const waitStatus = String(wait.status || 'in_progress').trim().toLowerCase();
  if (!TRUSTED_WAIT_KINDS.has(kind) || !ref || !TRUSTED_WAIT_STATUSES.has(waitStatus)) return false;
  if (!isTrustedWaitSource(kind, wait)) return false;
  const binding = wait.deliveryBinding || body.deliveryBinding || null;
  if (expectedBinding && binding && !doesDeliveryBindingMatchExpected(binding, expectedBinding)) {
    return false;
  }
  return true;
}

function classifyTrustedDeliveryState(body, {
  nowMs = Date.now(),
  priorWaitState = null,
  seenEventIds = [],
  expectedBinding = null,
  maxWaitMs = resolveBackgroundWaitMaxMs(),
} = {}) {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowIso = new Date(safeNowMs).toISOString();
  const seen = Array.isArray(seenEventIds) ? seenEventIds.filter(Boolean) : [];
  const rawDeliveryState = String(body?.deliveryState || body?.executionState?.phase || '').trim().toLowerCase();
  const rawStatus = String(body?.status || '').trim().toLowerCase();

  if (
    body?.role === 'system'
    || ['failed', 'timed_out', 'cancelled', 'stopped'].includes(rawStatus)
    || ['failed', 'timed_out', 'failed_or_timed_out'].includes(rawDeliveryState)
  ) {
    return {
      phase: 'failed_or_timed_out',
      reason: rawStatus === 'timed_out' || rawDeliveryState === 'timed_out' ? 'execution_timed_out' : 'execution_failed',
      isDuplicate: false,
      backgroundWait: null,
      seenEventIds: seen.slice(-MAX_SEEN_EVENT_IDS),
    };
  }

  if (isTrustedInFlightWaitPayload(body, expectedBinding)) {
    const wait = body.backgroundWait;
    const kind = String(wait.kind).trim().toLowerCase();
    const ref = String(wait.ref || wait.runId || wait.jobId || wait.checkId).trim().slice(0, 120);
    const waitStatus = String(wait.status || 'in_progress').trim().toLowerCase();
    const eventId = String(wait.eventId || body.eventId || `${body.turnId || ''}:${kind}:${ref}:${waitStatus}`).trim().slice(0, 120);
    const deliveryBinding = wait.deliveryBinding || body.deliveryBinding || null;

    const anchorStartedMs = priorWaitState?.startedAt ? Date.parse(priorWaitState.startedAt) : NaN;
    const startedAt = Number.isFinite(anchorStartedMs) ? priorWaitState.startedAt : nowIso;
    const anchorDeadlineMs = priorWaitState?.deadlineAt ? Date.parse(priorWaitState.deadlineAt) : NaN;
    const deadlineMs = Number.isFinite(anchorDeadlineMs) ? anchorDeadlineMs : (safeNowMs + maxWaitMs);
    const deadlineAt = new Date(deadlineMs).toISOString();

    if (safeNowMs >= deadlineMs) {
      return {
        phase: 'failed_or_timed_out',
        reason: 'background_wait_deadline_exceeded',
        isDuplicate: false,
        backgroundWait: null,
        seenEventIds: pushBoundedUnique(seen, eventId),
      };
    }

    if (eventId && seen.includes(eventId) && priorWaitState) {
      return {
        phase: 'in_flight',
        reason: 'duplicate_wait_event',
        isDuplicate: true,
        backgroundWait: { ...priorWaitState },
        seenEventIds: seen.slice(-MAX_SEEN_EVENT_IDS),
      };
    }

    const nextHeartbeatCount = Number(priorWaitState?.heartbeatCount || 0) + 1;
    return {
      phase: 'in_flight',
      reason: `waiting_${kind}`,
      isDuplicate: false,
      backgroundWait: {
        kind,
        ref,
        status: waitStatus,
        eventId,
        ...(wait.source ? { source: wait.source } : {}),
        ...(deliveryBinding ? { deliveryBinding } : {}),
        startedAt,
        lastHeartbeatAt: nowIso,
        deadlineAt,
        heartbeatCount: nextHeartbeatCount,
      },
      seenEventIds: pushBoundedUnique(seen, eventId),
    };
  }

  const terminalEventId = String(body?.eventId || '').trim().slice(0, 120);
  if (terminalEventId && seen.includes(terminalEventId)) {
    return {
      phase: 'has_result',
      reason: 'duplicate_terminal_event',
      isDuplicate: true,
      backgroundWait: null,
      seenEventIds: seen.slice(-MAX_SEEN_EVENT_IDS),
    };
  }

  return {
    phase: 'has_result',
    reason: 'terminal_result',
    isDuplicate: false,
    backgroundWait: null,
    seenEventIds: pushBoundedUnique(seen, terminalEventId),
  };
}

function isWorkOrderDeliveryInFlight(workOrder) {
  if (!workOrder || typeof workOrder !== 'object') return false;
  const nodes = Object.values(workOrder.nodes || {});
  if (nodes.some((n) => n && n.status === 'running' && n.deliveryPhase === 'in_flight' && n.backgroundWait)) {
    return true;
  }
  const appends = Array.isArray(workOrder.appends) ? workOrder.appends : [];
  return appends.some((a) => a && a.status === 'running' && a.deliveryPhase === 'in_flight' && a.backgroundWait);
}

function normalizeSeverityLevel(raw) {
  const value = String(raw || '').trim().toUpperCase();
  if (value === 'P0' || value === 'CRITICAL' || value === 'BLOCKER') return 'P0';
  if (value === 'P1' || value === 'HIGH' || value === 'MAJOR') return 'P1';
  if (value === 'P2' || value === 'LOW' || value === 'MINOR' || value === 'ADVISORY' || value === 'NIT') return 'P2';
  return '';
}

function isPrecheckHardGateBlocker(blocker) {
  const text = String(blocker || '');
  return /CI check\b|Structured CI status|Structured test evidence|Delivery reports an error|explicit error or failing test|测试失败|门禁(?:失败|故障)|ACL/i.test(text);
}

function isDiagnosticPrecheckCurrent(workOrder, { currentHeadSha = '', currentDeliveryKey = '' } = {}) {
  const precheck = workOrder?.verificationPrecheck;
  if (!precheck || precheck.passed !== false || !Array.isArray(precheck.blockers) || precheck.blockers.length === 0) {
    return false;
  }
  if (precheck.supersededAt) return false;
  if (currentDeliveryKey && precheck.deliveryKey && precheck.deliveryKey !== currentDeliveryKey) {
    return false;
  }
  const precheckSha = normalizeFullSha(precheck.headSha);
  const effectiveSha = normalizeFullSha(currentHeadSha || workOrder?.headSha || '');
  if (precheckSha && effectiveSha && precheckSha !== effectiveSha) {
    return false;
  }
  const diagnosticOnly = precheck.diagnosticOnly === true
    || !precheck.blockers.some(isPrecheckHardGateBlocker);
  if (diagnosticOnly && workOrder?.progressAwareness?.lastAt && precheck.evaluatedAt
    && Date.parse(workOrder.progressAwareness.lastAt) > Date.parse(precheck.evaluatedAt)) {
    return false;
  }
  return true;
}

// Only an explicitly introduced, delimited example is non-asserting. Never drop
// the rest of the line: a real failure or admission may follow the example.
function withoutReviewExamples(text) {
  return text.replace(/(?:\b(?:counterexample|example)|反例|示例)[ \t]*[:：][ \t]*(?:`[^`\r\n]*`|"[^"\r\n]*"|'[^'\r\n]*'|“[^”\r\n]*”|「[^」\r\n]*」)/gi, ' ');
}

// Canonical request fields; text-only reporters can put the same object on a
// leading reviewEvidence: JSON line immediately after the optional verdict.
function readCriticEvidence(report) {
  const missing = new Set();
  function collect(fields) {
    if (Object.hasOwn(fields, 'evidenceComplete') && fields.evidenceComplete !== true) missing.add('evidenceComplete');
    if (!Object.hasOwn(fields, 'missingEvidence')) return;
    if (!Array.isArray(fields.missingEvidence)) { missing.add('missingEvidence'); return; }
    for (const item of fields.missingEvidence) {
      missing.add(typeof item === 'string' && item.trim() ? item.trim() : 'missingEvidence');
    }
  }
  collect(report);
  const raw = String(report.evidence || '').trim();
  const body = raw
    .replace(/^VERDICT:[ \t]*PASS[ \t]*(?:(?:\r?\n)+|$)/i, '')
    .replace(/^(?:[ \t]*\r?\n)+/, '');
  const header = /^reviewEvidence:[ \t]*([^\r\n]*)(?:(?:\r?\n)+|$)/i.exec(body);
  function parseHeaderJson(jsonText) {
    try {
      const fields = JSON.parse(jsonText);
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new TypeError();
      collect(fields);
    } catch { missing.add('reviewEvidence'); }
  }
  if (header) parseHeaderJson(header[1]);
  const evidence = body.slice(header?.[0].length || 0);
  const claims = withoutReviewExamples(evidence);
  for (const [, inlineJson] of claims.matchAll(/^[ \t]*reviewEvidence:[ \t]*([^\r\n]*)$/gim)) {
    parseHeaderJson(inlineJson);
  }
  // Legacy reports: look for an admission about the artifact, not the mere
  // presence of words like "missing" somewhere in a paragraph about the diff.
  const admissions = [
    /\b(?:cannot|can't|could not|couldn't|unable to|did not|didn't|have not|haven't|never)\s+(?:read|see|view|inspect|review|verify|check|access)\s+(?:(?:the|actual|exact-head|required|PR)\s+)*[`"']?(diff|CI)\b/gi,
    /\b(diff|CI)\s+(?:(?:is|was|were|has been)\s+)?(?:missing|unavailable|unverified|not (?:been )?(?:read|inspected|reviewed|verified|checked))\b/gi,
    /(?:未(?:能)?|没有|无法)(?:查看|读取|检视|审查|验证|检查|核验)\s*(?:实际|本次|该)?\s*[`"']?(diff|CI)/gi,
    /(?:^|[.;!。；\n])\s*(?:missing|缺少|缺失)\s*(?:the\s+)?(diff|CI)(?=[\s.;!。；，,]|$)/gi,
  ];
  for (const pattern of admissions) {
    for (const [, artifact] of claims.matchAll(pattern)) missing.add(artifact.toLowerCase());
  }
  return { missingEvidence: [...missing], evidence, hasHeader: body !== raw || Boolean(header) };
}

function evidenceIndicatesGateFailure(evidence, workOrder, {
  currentHeadSha = '', currentDeliveryKey = '', missingInputsReported = false,
} = {}) {
  if (isDiagnosticPrecheckCurrent(workOrder, { currentHeadSha, currentDeliveryKey })) {
    const precheck = workOrder.verificationPrecheck;
    const diagnosticOnly = precheck.diagnosticOnly === true
      || !precheck.blockers.some(isPrecheckHardGateBlocker);
    if (!diagnosticOnly) {
      return true;
    }
    // A diagnostic-only blocker (e.g. missing anchor from an earlier Stage-1 pass) is cleared
    // once fresh verifiable evidence (commit SHA / PR / test output / URL) is supplied.
    const hasFreshAnchor = /\b[a-f0-9]{40}\b|https?:\/\/\S+|\/pull\/[1-9]\d*|\b\d+\/\d+\s*(?:passed|通过)/i.test(String(evidence || ''));
    if (!hasFreshAnchor) {
      return true;
    }
  }
  const text = String(evidence || '');
  // Keep independent assertions and log lines outside the non-asserting clause.
  const gateEvidence = missingInputsReported
    ? text.replace(UNCONFIRMED_GATE_CLAUSE_RE, ' ').replace(NEGATED_GATE_FAILURE_RE, ' ')
    : text;
  return /\b[1-9]\d*\s+(?:tests?|checks?|jobs?)\s+failed\b|(?:^|\n)\s*(?:FAIL|ERROR|FATAL)\b|门禁(?:失败|故障)|CI\s*(?:failed|失败)|测试失败|ACL\s*(?:violation|bypass|削弱)/i.test(gateEvidence)
    || (missingInputsReported && REPORTED_GATE_FAILURE_RE.test(gateEvidence));
}

function normalizeCriticFinding(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const message = String(raw.message || raw.summary || raw.reason || '').trim().slice(0, 300);
  const category = normalizeFindingCategory(raw.category);
  const explicitRequirement = raw.explicitRequirement === true || category === 'explicit_requirement' || category === 'requirement';
  const gateFailure = raw.gateFailure === true || P0_CATEGORIES.has(category);
  const rawFiles = [
    ...(Array.isArray(raw.files) ? raw.files : []),
    ...(raw.file ? [raw.file] : []),
    ...(raw.path ? [raw.path] : []),
  ];
  const files = Array.from(new Set(rawFiles.map(normalizeRepoRelativePath).filter(Boolean))).slice(0, MAX_FINDING_FILES);
  const file = files[0] || '';
  let severity = normalizeSeverityLevel(raw.severity) || 'P1';
  let upgradedFrom = '';

  // Explicit requirements and gate failures MUST NEVER be downgraded to P2.
  if (gateFailure && severity !== 'P0') {
    upgradedFrom = severity;
    severity = 'P0';
  } else if ((explicitRequirement || BLOCKING_CATEGORIES.has(category)) && severity === 'P2') {
    upgradedFrom = severity;
    severity = 'P1';
  }

  return {
    severity,
    ...(upgradedFrom ? { upgradedFrom } : {}),
    ...(category ? { category } : {}),
    ...(file ? { file } : {}),
    ...(files.length > 0 ? { files } : {}),
    message,
    explicitRequirement,
    gateFailure,
    advisory: severity === 'P2' && !explicitRequirement && !gateFailure && !BLOCKING_CATEGORIES.has(category),
  };
}

function extractFilePathsFromText(text = '') {
  const stripped = String(text || '').replace(/https?:\/\/[^\s<>"`]+/gi, ' ');
  const matches = stripped.match(/(?:^|[\s(`'"])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)(?::\d+(?::\d+)?)?(?=$|[\s)`'",.;:])/g) || [];
  const out = [];
  const seen = new Set();
  for (const token of matches) {
    const cleaned = normalizeRepoRelativePath(token.trim());
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_FINDING_FILES) break;
  }
  return out;
}

function extractStructuredBlockingFindings({ findings = null, evidence = '' } = {}) {
  if (Array.isArray(findings) && findings.length > 0) {
    return findings
      .map(normalizeCriticFinding)
      .filter((f) => f && (f.severity === 'P0' || f.severity === 'P1'))
      .slice(0, MAX_BLOCKING_FINDINGS)
      .map((f) => ({
        severity: f.severity,
        ...(f.category ? { category: f.category } : {}),
        ...(f.file ? { file: f.file } : {}),
        ...(Array.isArray(f.files) && f.files.length ? { files: f.files } : {}),
        message: f.message,
      }));
  }
  const out = [];
  const lines = String(evidence || '').split(/\r?\n/);
  for (const line of lines) {
    const sevMatch = /(?:^|\s|[-*•])(?:\[(P[01])\]|\b(P[01])\s*[:：]|\bseverity\s*[:=]\s*(P[01])\b)/i.exec(line);
    if (!sevMatch) continue;
    const severity = (sevMatch[1] || sevMatch[2] || sevMatch[3] || '').toUpperCase();
    const bracketCat = /\[P[01]\]\s*\[([a-z0-9_ -]{2,48})\]/i.exec(line);
    const kvCat = /\bcategory\s*[:=]\s*([a-z0-9_-]{2,48})/i.exec(line);
    const category = normalizeFindingCategory((bracketCat && bracketCat[1]) || (kvCat && kvCat[1]) || '');
    const files = extractFilePathsFromText(line);
    const normalized = normalizeCriticFinding({
      severity,
      category,
      files,
      message: line.trim(),
    });
    if (!normalized || (normalized.severity !== 'P0' && normalized.severity !== 'P1')) continue;
    out.push({
      severity: normalized.severity,
      ...(normalized.category ? { category: normalized.category } : {}),
      ...(normalized.file ? { file: normalized.file } : {}),
      ...(Array.isArray(normalized.files) && normalized.files.length ? { files: normalized.files } : {}),
      message: normalized.message,
    });
    if (out.length >= MAX_BLOCKING_FINDINGS) break;
  }
  return out;
}

function countRepeatCategoryBlocks(priorBlockingFindings = [], currentBlockingFindings = []) {
  const priorCategories = new Set(
    (Array.isArray(priorBlockingFindings) ? priorBlockingFindings : [])
      .map((f) => normalizeFindingCategory(f && f.category))
      .filter(Boolean),
  );
  if (priorCategories.size === 0) return { count: 0, categories: [] };
  let count = 0;
  const repeated = new Set();
  for (const finding of (Array.isArray(currentBlockingFindings) ? currentBlockingFindings : [])) {
    const cat = normalizeFindingCategory(finding && finding.category);
    if (cat && priorCategories.has(cat)) {
      count += 1;
      repeated.add(cat);
    }
  }
  return { count, categories: Array.from(repeated).sort() };
}

function severityRank(level) {
  if (level === 'P0') return 0;
  if (level === 'P1') return 1;
  if (level === 'P2') return 2;
  return 3;
}

function readEvidenceSeverityMarker(evidence) {
  const matches = [...String(evidence || '').matchAll(/^severity:[ \t]*([^\r\n]+)$/gim)];
  return matches.length === 1 ? normalizeSeverityLevel(matches[0][1]) : '';
}

function evaluateCriticSeverity({ verdict, evidence, severity, findings, workOrder, missingInputsReported = false } = {}) {
  const rawFindings = Array.isArray(findings) ? findings.map(normalizeCriticFinding).filter(Boolean) : [];
  const declaredSeverity = normalizeSeverityLevel(severity) || readEvidenceSeverityMarker(evidence);
  const gateFailureDetected = evidenceIndicatesGateFailure(verdict === 'verified'
    ? withoutReviewExamples(String(evidence || '')) : evidence, workOrder, { missingInputsReported });

  const normalizedFindings = [...rawFindings];
  if (declaredSeverity && !normalizedFindings.some((f) => severityRank(f.severity) <= severityRank(declaredSeverity))) {
    normalizedFindings.push(normalizeCriticFinding({
      severity: declaredSeverity,
      message: String(evidence || '').trim().slice(0, 200),
    }));
  }
  if (gateFailureDetected && !normalizedFindings.some((f) => f.severity === 'P0' || f.gateFailure)) {
    normalizedFindings.push({
      severity: 'P0',
      category: 'gate_failure',
      message: 'Gate or precheck failure detected; cannot downgrade.',
      explicitRequirement: false,
      gateFailure: true,
      advisory: false,
    });
  }

  // Legacy callers with no severity/findings preserve existing strict semantics.
  if (normalizedFindings.length === 0) {
    return {
      allowed: true,
      effectiveSeverity: verdict === 'rejected' ? 'P1' : '',
      blocking: verdict === 'rejected',
      consumesRejectionBudget: verdict === 'rejected',
      advisoryFindings: [],
      blockingFindings: [],
    };
  }

  const effectiveSeverity = normalizedFindings
    .map((f) => f.severity)
    .sort((a, b) => severityRank(a) - severityRank(b))[0] || 'P1';
  const blockingFindings = normalizedFindings.filter((f) => f.severity === 'P0' || f.severity === 'P1');
  const advisoryFindings = normalizedFindings.filter((f) => f.severity === 'P2' && f.advisory).slice(0, MAX_ADVISORY_FINDINGS);
  const hasBlocking = blockingFindings.length > 0;

  if (verdict === 'verified' && hasBlocking) {
    return {
      allowed: false,
      status: 409,
      code: 'CRITIC_BLOCKING_SEVERITY',
      error: `存在未解决的 ${effectiveSeverity} 实质/门禁问题，不能标记为 verified。`,
      effectiveSeverity,
      blocking: true,
      consumesRejectionBudget: false,
      advisoryFindings,
      blockingFindings,
    };
  }

  if (verdict === 'rejected' && !hasBlocking && advisoryFindings.length > 0) {
    return {
      allowed: false,
      status: 409,
      code: 'ADVISORY_P2_NON_BLOCKING',
      error: '纯建议 P2 不作硬阻、不扣减拒绝预算且不自动批准；请补充具体 P0/P1 实质或门禁缺陷，或以 verified 附带 P2 建议记录。',
      effectiveSeverity: 'P2',
      blocking: false,
      consumesRejectionBudget: false,
      advisoryFindings,
      blockingFindings: [],
    };
  }

  return {
    allowed: true,
    effectiveSeverity,
    blocking: hasBlocking,
    consumesRejectionBudget: verdict === 'rejected' && hasBlocking,
    advisoryFindings,
    blockingFindings,
  };
}

function computeObjectiveProgressFingerprint(objectiveEvidence) {
  if (!objectiveEvidence || typeof objectiveEvidence !== 'object') return '';
  const headSha = String(objectiveEvidence.headSha || objectiveEvidence.commitSha || '').trim().toLowerCase();
  const runId = String(objectiveEvidence.runId || objectiveEvidence.checkRunId || '').trim();
  const prNumber = Number.isInteger(Number(objectiveEvidence.prNumber)) && Number(objectiveEvidence.prNumber) > 0
    ? String(Number(objectiveEvidence.prNumber)) : '';
  const artifactDigest = String(objectiveEvidence.artifactDigest || objectiveEvidence.testDigest || '').trim();
  const deliveryKey = String(objectiveEvidence.deliveryKey || '').trim();
  const parts = [
    headSha ? `sha:${headSha}` : '',
    runId ? `run:${runId}` : '',
    prNumber ? `pr:${prNumber}` : '',
    artifactDigest ? `digest:${artifactDigest}` : '',
    deliveryKey ? `delivery:${deliveryKey}` : '',
  ].filter(Boolean);
  if (parts.length === 0) return '';
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}

function evaluateProgressCheckpoint({
  priorState = null,
  eventId = '',
  objectiveEvidence = null,
  deliveryKey = '',
  verificationRunId = '',
  expectedCursor,
  nowMs = Date.now(),
  maxCheckpoints = MAX_PROGRESS_CHECKPOINTS,
} = {}) {
  const safeMax = Math.max(1, Math.min(MAX_PROGRESS_CHECKPOINTS, Number(maxCheckpoints) || MAX_PROGRESS_CHECKPOINTS));
  const safeNowIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const normalizedDeliveryKey = String(deliveryKey || '').trim().slice(0, 80);
  const normalizedRunId = String(verificationRunId || '').trim().slice(0, 120);
  const priorDeliveryKey = String(priorState?.deliveryKey || '').trim();
  const sameDelivery = !normalizedDeliveryKey || !priorDeliveryKey || priorDeliveryKey === normalizedDeliveryKey;

  const base = (priorState && typeof priorState === 'object' && sameDelivery) ? {
    count: Number(priorState.count || 0),
    cursor: Number.isFinite(Number(priorState.cursor)) ? Number(priorState.cursor) : Number(priorState.count || 0),
    maxCount: safeMax,
    deliveryKey: normalizedDeliveryKey || priorDeliveryKey,
    verificationRunId: normalizedRunId || String(priorState.verificationRunId || ''),
    lastFingerprint: String(priorState.lastFingerprint || ''),
    lastHeadSha: String(priorState.lastHeadSha || ''),
    lastAt: String(priorState.lastAt || ''),
    noProgressCount: Number(priorState.noProgressCount || 0),
    seenEventIds: Array.isArray(priorState.seenEventIds) ? [...priorState.seenEventIds] : [],
    seenFingerprints: Array.isArray(priorState.seenFingerprints)
      ? [...priorState.seenFingerprints]
      : (Array.isArray(priorState.checkpoints) ? priorState.checkpoints.map((c) => c.fingerprint).filter(Boolean) : []),
    checkpoints: Array.isArray(priorState.checkpoints) ? [...priorState.checkpoints] : [],
  } : {
    count: 0,
    cursor: 0,
    maxCount: safeMax,
    deliveryKey: normalizedDeliveryKey,
    verificationRunId: normalizedRunId,
    lastFingerprint: '',
    lastHeadSha: '',
    lastAt: '',
    noProgressCount: 0,
    seenEventIds: Array.isArray(priorState?.seenEventIds) ? [...priorState.seenEventIds] : [],
    seenFingerprints: [],
    checkpoints: [],
  };

  const normalizedEventId = String(eventId || '').trim().slice(0, 120);
  if (normalizedEventId && base.seenEventIds.includes(normalizedEventId)) {
    return { accepted: true, isDuplicate: true, state: base };
  }

  if (expectedCursor !== undefined && expectedCursor !== null && expectedCursor !== '') {
    const parsedExpected = Number(expectedCursor);
    if (!Number.isSafeInteger(parsedExpected) || parsedExpected !== base.cursor) {
      return {
        accepted: false,
        isDuplicate: false,
        code: 'PROGRESS_CURSOR_MISMATCH',
        error: `进展检查点游标不匹配（期望 ${base.cursor}，收到 ${expectedCursor}）；请先读取最新进度状态后再推进。`,
        state: base,
      };
    }
  }

  const fingerprint = computeObjectiveProgressFingerprint(objectiveEvidence);
  if (!fingerprint || fingerprint === base.lastFingerprint
    || base.seenFingerprints.includes(fingerprint)
    || base.checkpoints.some((entry) => entry.fingerprint === fingerprint)) {
    const nextState = {
      ...base,
      noProgressCount: base.noProgressCount + 1,
    };
    return {
      accepted: false,
      isDuplicate: false,
      code: 'NO_OBJECTIVE_PROGRESS',
      error: '缺少新的客观进展证据（如新 commit SHA、CI runId、PR 或产物摘要），不能延长非拒绝进展预算。',
      state: nextState,
    };
  }

  if (base.count >= safeMax) {
    return {
      accepted: false,
      isDuplicate: false,
      code: 'PROGRESS_BUDGET_EXHAUSTED',
      error: `非拒绝进展感知检查已达上限（${safeMax}/${safeMax}），必须产出正式验收结论或进入自治分诊，不得转为无限返工。`,
      state: base,
    };
  }

  const nextCount = base.count + 1;
  const nextCursor = base.cursor + 1;
  const nextHeadSha = normalizeFullSha(objectiveEvidence?.headSha || objectiveEvidence?.commitSha || '') || base.lastHeadSha;
  const nextState = {
    count: nextCount,
    cursor: nextCursor,
    maxCount: safeMax,
    deliveryKey: base.deliveryKey,
    verificationRunId: base.verificationRunId,
    lastFingerprint: fingerprint,
    lastHeadSha: nextHeadSha,
    lastAt: safeNowIso,
    noProgressCount: 0,
    seenEventIds: pushBoundedUnique(base.seenEventIds, normalizedEventId),
    seenFingerprints: pushBoundedUnique(base.seenFingerprints, fingerprint, 32),
    checkpoints: [
      ...base.checkpoints,
      { count: nextCount, cursor: nextCursor, fingerprint, eventId: normalizedEventId, ...(nextHeadSha ? { headSha: nextHeadSha } : {}), at: safeNowIso },
    ].slice(-MAX_PROGRESS_HISTORY),
  };
  return { accepted: true, isDuplicate: false, state: nextState };
}

function validateDeliveryBindingMatch({
  workOrder,
  body = {},
  objectiveEvidence = null,
  allowHeadAdvance = false,
} = {}) {
  const binding = body?.deliveryBinding && typeof body.deliveryBinding === 'object' ? body.deliveryBinding : {};
  const expectedWorkOrderId = String(workOrder?.workOrderId || '').trim();
  const gotWorkOrderId = String(binding.workOrderId || '').trim();
  if (expectedWorkOrderId && gotWorkOrderId && expectedWorkOrderId !== gotWorkOrderId) {
    return {
      allowed: false,
      status: 409,
      code: 'WORK_ORDER_BINDING_MISMATCH',
      error: `验收交付绑定 workOrderId 不匹配（期望 ${expectedWorkOrderId}，收到 ${gotWorkOrderId}）。`,
    };
  }

  const expectedRepo = String(
    workOrder?.verificationPrecheck?.prReady?.repo
    || workOrder?.verificationPrecheck?.reviewBase?.repo
    || workOrder?.verificationPrecheck?.reviewBaseDelegated?.repo
    || workOrder?.configSnapshot?.projectRepo?.repo
    || workOrder?.projectRepo?.repo
    || '',
  ).trim();
  const gotRepo = String(body?.repo || objectiveEvidence?.repo || binding.repo || '').trim();
  if (expectedRepo && gotRepo && expectedRepo.toLowerCase() !== gotRepo.toLowerCase()) {
    return {
      allowed: false,
      status: 409,
      code: 'REPO_BINDING_MISMATCH',
      error: `验收交付绑定仓库不匹配（期望 ${expectedRepo}，收到 ${gotRepo}）。`,
    };
  }

  const authoritativePr = normalizePositiveInt(workOrder?.verificationPrecheck?.prReady?.prNumber
    || workOrder?.verificationPrecheck?.reviewBase?.prNumber || workOrder?.verificationPrecheck?.reviewBaseDelegated?.prNumber
    || workOrder?.prReady?.prNumber);
  const expectedPr = authoritativePr || (workOrder?.prUrl || normalizeFullSha(workOrder?.headSha || workOrder?.verificationPrecheck?.headSha || '')
    ? normalizePositiveInt(workOrder?.prNumber) : 0);
  const gotPr = normalizePositiveInt(body?.prNumber || objectiveEvidence?.prNumber || binding.prNumber);
  if (expectedPr && gotPr && expectedPr !== gotPr) {
    return {
      allowed: false,
      status: 409,
      code: 'PR_BINDING_MISMATCH',
      error: `验收交付绑定 PR 编号不匹配（期望 #${expectedPr}，收到 #${gotPr}）。`,
    };
  }

  const expectedHeadSha = normalizeFullSha(
    workOrder?.headSha
    || workOrder?.verificationPrecheck?.headSha
    || workOrder?.verificationPrecheck?.prReady?.headSha
    || '',
  );
  const rawGotSha = String(body?.headSha || objectiveEvidence?.headSha || binding.headSha || '').trim();
  if (rawGotSha) {
    const gotSha = normalizeFullSha(rawGotSha);
    if (!gotSha) {
      return {
        allowed: false,
        status: 400,
        code: 'INVALID_HEAD_SHA',
        error: 'headSha 必须为精确 40 位十六进制提交 SHA。',
      };
    }
    if (!allowHeadAdvance && expectedHeadSha && gotSha !== expectedHeadSha) {
      return {
        allowed: false,
        status: 409,
        code: 'HEAD_SHA_MISMATCH',
        error: `交付 headSha 已漂移（当前绑定 ${expectedHeadSha.slice(0, 12)}，验收提交 ${gotSha.slice(0, 12)}），须基于最新精确 HEAD 重新验收。`,
      };
    }
  }

  const gotCriteriaDigest = String(body?.criteriaDigest || binding.criteriaDigest || '').trim();
  if (gotCriteriaDigest) {
    const expectedCriteriaDigest = computeCriteriaDigest(workOrder?.acceptanceCriteria);
    if (gotCriteriaDigest !== expectedCriteriaDigest) {
      return {
        allowed: false,
        status: 409,
        code: 'CRITERIA_DIGEST_MISMATCH',
        error: '验收标准摘要（criteriaDigest）与当前工单不匹配，不能复用过时验收结论。',
      };
    }
  }

  // This is the verify request boundary that receives the original structured
  // body. A completeness declaration can veto a PASS, never grant one.
  if (String(body.verdict || '').trim().toLowerCase() === 'verified') {
    const { missingEvidence } = readCriticEvidence(body);
    if (missingEvidence.length) return { allowed: false, status: 409, code: 'CRITIC_EVIDENCE_INCOMPLETE',
      error: 'Critic review is missing required evidence.', missingEvidence };
  }
  return { allowed: true };
}

function computeCriteriaDigest(acceptanceCriteria) {
  const normalized = canonicalAcceptanceCriteria(acceptanceCriteria);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 32);
}

function isProtectedHighRiskPath(filePath) {
  const norm = normalizePath(filePath).toLowerCase();
  if (!norm) return false;
  return PROTECTED_HIGH_RISK_PREFIXES.some((prefix) => {
    const p = prefix.toLowerCase();
    return p.endsWith('/') ? norm.startsWith(p) : norm === p;
  });
}

function isPathCovered(filePath, coveredPaths) {
  const target = normalizePath(filePath);
  if (!target) return false;
  return coveredPaths.some((raw) => {
    const entry = normalizePath(raw);
    if (!entry) return false;
    return entry.endsWith('/') ? target.startsWith(entry) : target === entry;
  });
}

function evaluateTrustedCriticEvidenceReuse({
  workOrder,
  candidateEvidence,
  currentHeadSha = '',
  changedFiles = [],
  riskTier = 'L2',
} = {}) {
  const deny = (reason, detail) => ({
    reusable: false,
    reason,
    detail,
    autoApprove: false,
    requiresIndependentAcceptance: true,
  });

  if (!candidateEvidence || typeof candidateEvidence !== 'object'
    || candidateEvidence.trusted !== true
    || candidateEvidence.isolatedReadonly !== true
    || String(candidateEvidence.verdict || '').trim().toUpperCase() !== 'PASS') {
    return deny('UNTRUSTED_EVIDENCE', 'Critic evidence must be trusted, isolated readonly, and VERDICT: PASS.');
  }

  const { missingEvidence } = readCriticEvidence(candidateEvidence);
  if (missingEvidence.length) return { ...deny('CRITIC_EVIDENCE_INCOMPLETE', 'Critic review is incomplete.'), missingEvidence };

  const normalizedRisk = String(riskTier || 'L2').trim().toUpperCase();
  const normalizedChanged = (Array.isArray(changedFiles) ? changedFiles : []).map(normalizePath).filter(Boolean);
  if (normalizedRisk === 'L3' || workOrder?.pendingHumanApproval === true
    || normalizedChanged.some(isProtectedHighRiskPath)) {
    return deny('HIGH_RISK_INDEPENDENT_REQUIRED', 'High-risk or protected-path changes require fresh independent verification.');
  }

  const expectedSha = String(currentHeadSha || workOrder?.headSha || workOrder?.verificationPrecheck?.headSha || '').trim().toLowerCase();
  const candidateSha = String(candidateEvidence.headSha || '').trim().toLowerCase();
  if (!expectedSha || !candidateSha || expectedSha !== candidateSha) {
    return deny('HEAD_SHA_MISMATCH', 'Reusable Critic evidence must match the exact final headSha.');
  }

  if (candidateEvidence.workOrderId && workOrder?.workOrderId && candidateEvidence.workOrderId !== workOrder.workOrderId) {
    return deny('WORK_ORDER_MISMATCH', 'Reusable Critic evidence must match the bound workOrderId.');
  }
  const boundRepo = String(
    workOrder?.verificationPrecheck?.prReady?.repo
    || workOrder?.configSnapshot?.projectRepo?.repo
    || workOrder?.projectRepo?.repo
    || '',
  ).trim().toLowerCase();
  const candidateRepo = String(candidateEvidence.repo || '').trim().toLowerCase();
  if (boundRepo && candidateRepo && boundRepo !== candidateRepo) {
    return deny('REPO_MISMATCH', 'Reusable Critic evidence must match the bound repository.');
  }
  const boundPr = normalizePositiveInt(workOrder?.verificationPrecheck?.prReady?.prNumber || workOrder?.prNumber);
  const candidatePr = normalizePositiveInt(candidateEvidence.prNumber);
  if (boundPr && candidatePr && boundPr !== candidatePr) {
    return deny('PR_MISMATCH', 'Reusable Critic evidence must match the bound PR number.');
  }

  const expectedCriteriaDigest = computeCriteriaDigest(workOrder?.acceptanceCriteria);
  if (!candidateEvidence.criteriaDigest || candidateEvidence.criteriaDigest !== expectedCriteriaDigest) {
    return deny('CRITERIA_MISMATCH', 'Acceptance criteria changed or are not fully covered by prior Critic evidence.');
  }

  const coveredPaths = Array.isArray(candidateEvidence.coveredPaths) ? candidateEvidence.coveredPaths : [];
  if (normalizedChanged.length === 0 || coveredPaths.length === 0
    || normalizedChanged.some((file) => !isPathCovered(file, coveredPaths))) {
    return deny('SCOPE_UNCOVERED', 'One or more changed files are outside the prior Critic review scope.');
  }

  if (isDiagnosticPrecheckCurrent(workOrder, { currentHeadSha: expectedSha })) {
    return deny('CONFLICTING_FINDINGS', 'Stage-1 precheck has unresolved blockers.');
  }
  const history = Array.isArray(workOrder?.verificationHistory) ? workOrder.verificationHistory : [];
  const hasConflict = history.some((entry) => entry
    && (entry.verdict === 'rejected' || entry.effectiveSeverity === 'P0' || entry.effectiveSeverity === 'P1')
    && (!entry.headSha || String(entry.headSha).toLowerCase() === expectedSha));
  if (hasConflict) {
    return deny('CONFLICTING_FINDINGS', 'Conflicting rejection or P0/P1 finding exists for the same headSha.');
  }

  return {
    reusable: true,
    reason: 'MATCHED_TRUSTED_CRITIC_EVIDENCE',
    headSha: expectedSha,
    criteriaDigest: expectedCriteriaDigest,
    coveredCount: normalizedChanged.length,
    autoApprove: false,
    requiresIndependentAcceptance: true,
  };
}

function deliveryBlockedText(workOrder) {
  const latestAppend = latestDeliveryAppend(workOrder?.appends);
  const nodes = Object.values(workOrder?.nodes || {});
  return String(
    (latestAppend && (latestAppend.resultPreview || latestAppend.error))
    || nodes.map((n) => n?.latestAppendPreview || n?.resultPreview || n?.error || '').join('\n')
    || workOrder?.resultPreview || workOrder?.summary || '',
  ).slice(0, 12000);
}

// Route a blocked delivery to isolated verification ONLY when parallelVerification is active,
// the single bounded pivot is unspent, and a persisted prior isolated-verifier rejection
// already established the same internal_design_bottleneck key (never prose-only self-claims).
function isEligibleIsolatedBottleneckBlockedDelivery(workOrder, { policy } = {}) {
  if (!workOrder || typeof workOrder !== 'object' || !policy?.parallelVerification) return false;
  if (workOrder.stoppedAt || workOrder.supersededBy || workOrder.pendingHumanApproval || workOrder.pendingApproval) {
    return false;
  }
  if (workOrder.boundedPivot?.count || Number(workOrder.verificationAttempts || 0) !== 1) return false;
  const latestAppend = latestDeliveryAppend(workOrder.appends);
  const isBlocked = (latestAppend ? latestAppend.status : workOrder.status) === 'blocked';
  if (!isBlocked) return false;
  const prior = (workOrder.verificationHistory || []).at(-1);
  if (!prior || prior.verdict !== 'rejected' || prior.isolatedVerifier !== true
    || prior.internalDesignReview?.finding !== 'internal_design_bottleneck'
    || !prior.internalDesignReview?.design) {
    return false;
  }
  const currentReview = readInternalDesignReview(deliveryBlockedText(workOrder));
  return Boolean(currentReview && currentReview.design === prior.internalDesignReview.design);
}

function normalizeCriticEvidenceRefs(rawRefs, { maxItems = 10 } = {}) {
  if (!Array.isArray(rawRefs)) return [];
  const allowedKinds = new Set(['commit', 'pr', 'ci_check', 'test_log', 'diff', 'file', 'message', 'artifact', 'url', 'control_plane']);
  const out = [];
  const seen = new Set();
  for (const item of rawRefs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = String(item.kind || '').trim().toLowerCase();
    if (!allowedKinds.has(kind)) continue;
    const ref = String(item.ref || item.id || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (!ref) continue;
    const digest = String(item.digest || '').trim().toLowerCase();
    const validDigest = /^[a-f0-9]{12,64}$/.test(digest) ? digest : '';
    const uri = typeof item.uri === 'string' && /^https?:\/\/[^\s]{4,240}$/i.test(item.uri.trim())
      ? item.uri.trim()
      : '';
    const key = `${kind}:${ref}:${validDigest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      ref,
      ...(validDigest ? { digest: validDigest } : {}),
      ...(uri ? { uri } : {}),
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

module.exports = {
  MAX_PROGRESS_CHECKPOINTS,
  DEFAULT_BACKGROUND_WAIT_MAX_MS,
  MIN_BACKGROUND_WAIT_MAX_MS,
  MAX_BACKGROUND_WAIT_MAX_MS,
  resolveBackgroundWaitMaxMs,
  isTrustedInFlightWaitPayload,
  classifyTrustedDeliveryState,
  isWorkOrderDeliveryInFlight,
  readCriticEvidence,
  normalizeCriticEvidenceRefs,
  evaluateCriticSeverity,
  computeObjectiveProgressFingerprint,
  evaluateProgressCheckpoint,
  validateDeliveryBindingMatch,
  isDiagnosticPrecheckCurrent,
  computeCriteriaDigest,
  evaluateTrustedCriticEvidenceReuse,
  isEligibleIsolatedBottleneckBlockedDelivery,
  MAX_BLOCKING_FINDINGS,
  EXHAUSTIVE_PASS_CATEGORIES,
  normalizeRepoRelativePath,
  normalizeFindingCategory,
  extractStructuredBlockingFindings,
  countRepeatCategoryBlocks,
};
