'use strict';

const crypto = require('node:crypto');
const { readInternalDesignReview } = require('./superMaster');
const { latestDeliveryAppend } = require('./workOrders');

const MAX_PROGRESS_CHECKPOINTS = 5;
const DEFAULT_BACKGROUND_WAIT_MAX_MS = 30 * 60 * 1000;
const MIN_BACKGROUND_WAIT_MAX_MS = 60 * 1000;
const MAX_BACKGROUND_WAIT_MAX_MS = 2 * 60 * 60 * 1000;
const MAX_SEEN_EVENT_IDS = 32;
const MAX_ADVISORY_FINDINGS = 12;
const MAX_PROGRESS_HISTORY = 8;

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
  'acl',
  'privacy',
  'data_loss',
  'correctness',
  'regression',
  'contract',
]);
const P0_CATEGORIES = new Set([
  'gate_failure',
  'ci_failure',
  'test_failure',
  'security',
  'acl',
  'privacy',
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

function pushBoundedUnique(list, value, maxLen = MAX_SEEN_EVENT_IDS) {
  const arr = Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item) : [];
  if (!value) return arr.slice(-maxLen);
  if (arr.includes(value)) return arr.slice(-maxLen);
  return [...arr, value].slice(-maxLen);
}

function isTrustedInFlightWaitPayload(body) {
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
  return TRUSTED_WAIT_KINDS.has(kind) && Boolean(ref) && TRUSTED_WAIT_STATUSES.has(waitStatus);
}

function classifyTrustedDeliveryState(body, {
  nowMs = Date.now(),
  priorWaitState = null,
  seenEventIds = [],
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

  if (isTrustedInFlightWaitPayload(body)) {
    const wait = body.backgroundWait;
    const kind = String(wait.kind).trim().toLowerCase();
    const ref = String(wait.ref || wait.runId || wait.jobId || wait.checkId).trim().slice(0, 120);
    const waitStatus = String(wait.status || 'in_progress').trim().toLowerCase();
    const eventId = String(wait.eventId || body.eventId || `${body.turnId || ''}:${kind}:${ref}:${waitStatus}`).trim().slice(0, 120);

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

function evidenceIndicatesGateFailure(evidence, workOrder) {
  if (workOrder?.verificationPrecheck && workOrder.verificationPrecheck.passed === false
    && Array.isArray(workOrder.verificationPrecheck.blockers) && workOrder.verificationPrecheck.blockers.length > 0) {
    return true;
  }
  const text = String(evidence || '');
  return /\b[1-9]\d*\s+(?:tests?|checks?|jobs?)\s+failed\b|(?:^|\n)\s*(?:FAIL|ERROR|FATAL)\b|门禁(?:失败|故障)|CI\s*(?:failed|失败)|测试失败|ACL\s*(?:violation|bypass|削弱)/i.test(text);
}

function normalizeCriticFinding(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const message = String(raw.message || raw.summary || raw.reason || '').trim().slice(0, 300);
  const category = String(raw.category || '').trim().toLowerCase().slice(0, 48);
  const explicitRequirement = raw.explicitRequirement === true || category === 'explicit_requirement' || category === 'requirement';
  const gateFailure = raw.gateFailure === true || P0_CATEGORIES.has(category);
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
    message,
    explicitRequirement,
    gateFailure,
    advisory: severity === 'P2' && !explicitRequirement && !gateFailure && !BLOCKING_CATEGORIES.has(category),
  };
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

function evaluateCriticSeverity({ verdict, evidence, severity, findings, workOrder } = {}) {
  const rawFindings = Array.isArray(findings) ? findings.map(normalizeCriticFinding).filter(Boolean) : [];
  const declaredSeverity = normalizeSeverityLevel(severity) || readEvidenceSeverityMarker(evidence);
  const gateFailureDetected = evidenceIndicatesGateFailure(evidence, workOrder);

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
  nowMs = Date.now(),
  maxCheckpoints = MAX_PROGRESS_CHECKPOINTS,
} = {}) {
  const safeMax = Math.max(1, Math.min(MAX_PROGRESS_CHECKPOINTS, Number(maxCheckpoints) || MAX_PROGRESS_CHECKPOINTS));
  const safeNowIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const base = priorState && typeof priorState === 'object' ? {
    count: Number(priorState.count || 0),
    maxCount: safeMax,
    lastFingerprint: String(priorState.lastFingerprint || ''),
    lastAt: String(priorState.lastAt || ''),
    noProgressCount: Number(priorState.noProgressCount || 0),
    seenEventIds: Array.isArray(priorState.seenEventIds) ? [...priorState.seenEventIds] : [],
    checkpoints: Array.isArray(priorState.checkpoints) ? [...priorState.checkpoints] : [],
  } : {
    count: 0,
    maxCount: safeMax,
    lastFingerprint: '',
    lastAt: '',
    noProgressCount: 0,
    seenEventIds: [],
    checkpoints: [],
  };

  const normalizedEventId = String(eventId || '').trim().slice(0, 120);
  if (normalizedEventId && base.seenEventIds.includes(normalizedEventId)) {
    return { accepted: true, isDuplicate: true, state: base };
  }

  const fingerprint = computeObjectiveProgressFingerprint(objectiveEvidence);
  if (!fingerprint || fingerprint === base.lastFingerprint || base.checkpoints.some((entry) => entry.fingerprint === fingerprint)) {
    const nextState = {
      ...base,
      noProgressCount: base.noProgressCount + 1,
      seenEventIds: pushBoundedUnique(base.seenEventIds, normalizedEventId),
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
  const nextState = {
    count: nextCount,
    maxCount: safeMax,
    lastFingerprint: fingerprint,
    lastAt: safeNowIso,
    noProgressCount: 0,
    seenEventIds: pushBoundedUnique(base.seenEventIds, normalizedEventId),
    checkpoints: [
      ...base.checkpoints,
      { count: nextCount, fingerprint, eventId: normalizedEventId, at: safeNowIso },
    ].slice(-MAX_PROGRESS_HISTORY),
  };
  return { accepted: true, isDuplicate: false, state: nextState };
}

function computeCriteriaDigest(acceptanceCriteria) {
  const normalized = (Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [])
    .map((item) => String(item || '').trim().replace(/\s+/g, ' '))
    .filter(Boolean);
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

  const expectedCriteriaDigest = computeCriteriaDigest(workOrder?.acceptanceCriteria);
  if (!candidateEvidence.criteriaDigest || candidateEvidence.criteriaDigest !== expectedCriteriaDigest) {
    return deny('CRITERIA_MISMATCH', 'Acceptance criteria changed or are not fully covered by prior Critic evidence.');
  }

  const coveredPaths = Array.isArray(candidateEvidence.coveredPaths) ? candidateEvidence.coveredPaths : [];
  if (normalizedChanged.length === 0 || coveredPaths.length === 0
    || normalizedChanged.some((file) => !isPathCovered(file, coveredPaths))) {
    return deny('SCOPE_UNCOVERED', 'One or more changed files are outside the prior Critic review scope.');
  }

  if (workOrder?.verificationPrecheck && workOrder.verificationPrecheck.passed === false) {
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

module.exports = {
  MAX_PROGRESS_CHECKPOINTS,
  DEFAULT_BACKGROUND_WAIT_MAX_MS,
  MIN_BACKGROUND_WAIT_MAX_MS,
  MAX_BACKGROUND_WAIT_MAX_MS,
  resolveBackgroundWaitMaxMs,
  isTrustedInFlightWaitPayload,
  classifyTrustedDeliveryState,
  isWorkOrderDeliveryInFlight,
  evaluateCriticSeverity,
  computeObjectiveProgressFingerprint,
  evaluateProgressCheckpoint,
  computeCriteriaDigest,
  evaluateTrustedCriticEvidenceReuse,
  isEligibleIsolatedBottleneckBlockedDelivery,
};
