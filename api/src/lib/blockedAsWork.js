'use strict';

const crypto = require('node:crypto');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
  findMemberById,
  sha256Hex,
  verifySecret,
} = require('./auth');
const {
  computeCriteriaDigest,
  evaluateCriticSeverity,
  extractStructuredBlockingFindings,
  isWorkOrderDeliveryInFlight,
  normalizeCriticEvidenceRefs,
  readCriticEvidence,
} = require('./criticAcceptance');
const { normalizeRepo } = require('./githubAuth');
const { evaluateHumanBoundaryGate, HUMAN_TIER } = require('./humanBoundaryGate');
const { handbackDelivery } = require('./leadTriage');
const { ROLES, sanitizeId } = require('./protocol');
const { getStore } = require('./store');
const {
  MAX_VERIFICATION_REJECTIONS,
  canUseBoundedPivot,
  readInternalDesignReview,
} = require('./superMaster');
const {
  MISSING_REVIEW_INPUTS_MARKER,
  VERIFIER_ROLE,
} = require('./superMasterVerifier');
const { canAccessContinuation, sameOrder } = require('./workOrderContinuation');
const { deliveryAppends, isExecutionModeEscalation } = require('./workOrders');

const BLOCKED_AS_WORK_SCHEMA_VERSION = 1;
const MAX_BOUNDED_PIVOTS = 1;
const HANDOFF_COOLDOWN_MS = 30 * 60 * 1000; // Preserves #49 30-minute cooldown (2 * 15m)
const MAX_HANDOFF_COMPENSATIONS = 3; // Preserves #49 3-retry budget
const DEFAULT_TAKEOVER_DEADLINE_MS = 15 * 60 * 1000;
const MIN_DEADLINE_MS = 60 * 1000;
const MAX_DEADLINE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECHECK_INTERVAL_MS = 5 * 60 * 1000;
const MIN_RECHECK_INTERVAL_MS = 30 * 1000;
const DEFAULT_EVIDENCE_TASK_TTL_MS = 10 * 60 * 1000;
const MAX_EVIDENCE_TASK_TTL_MS = 30 * 60 * 1000;
const MAX_PREVIEW_CHARS = 2400; // Preserves #114 preview bound
const MAX_LINEAGE_DEPTH = 16;

const MAX_CRITIC_LEDGER_ENTRIES = 16;
const MAX_REJECTED_CRITIC_ENTRIES = 16;
const MAX_COMPENSATIONS = 16;
const MAX_DEPENDENCIES = 12;
const MAX_RECEIPT_INDEX = 32;
const MAX_HISTORY_ENTRIES = 24;
const MAX_CONFLICT_RECORDS = 12;

const BLOCKER_TYPES = Object.freeze([
  'ordinary_blocked',
  'missing_evidence',
  'internal_conflict',
  'internal_design_bottleneck',
  'l3_human_decision',
  'untrusted_ledger_hold',
]);

const BLOCKED_STATES = Object.freeze([
  'clear',
  'auto_claimed',
  'awaiting_readonly_evidence',
  'internal_conflict_recovering',
  'awaiting_human_decision',
  'pending_ledger_audit',
  'resolved',
]);

const HOST_ADAPTER_TYPES = Object.freeze(['dsh', 'copilot-cli']);
const GENUINE_L3_BOUNDARIES = Object.freeze([
  'l3_human_approval',
  'cost_or_cloud_resource',
  'product_or_safety_policy',
  'interactive_auth',
  'new_secret_or_credential',
]);
const LOSSLESS_BOUNDARY_INVARIANTS = Object.freeze([
  'no_new_cost',
  'external_contracts_preserved',
  'durable_history_preserved',
  'security_privacy_science_preserved',
  'full_tests_and_critic_required',
]);
const READONLY_COMPENSATION_KINDS = Object.freeze(new Set([
  'readonly_audit_check',
  'readonly_evidence_probe',
  'readonly_triage_wake',
]));
const ALLOWED_ACTION_TO_COMPENSATION_KINDS = Object.freeze({
  collect_readonly_evidence: new Set(['readonly_audit_check', 'readonly_evidence_probe']),
  await_explicit_l3_approval: new Set(['l3_approved_action_executed']),
  internal_conflict_retry: new Set(['internal_conflict_recovered', 'handoff_recovery_woken', 'readonly_audit_check', 'readonly_evidence_probe', 'readonly_triage_wake']),
  lead_triage_recovery: new Set(['handoff_recovery_woken', 'internal_conflict_recovered', 'rework_dispatched', 'bounded_pivot_dispatched', 'reassignment_dispatched', 'readonly_audit_check', 'readonly_evidence_probe', 'readonly_triage_wake']),
  bounded_rework: new Set(['rework_dispatched', 'bounded_pivot_dispatched', 'handoff_recovery_woken', 'internal_conflict_recovered', 'readonly_audit_check', 'readonly_evidence_probe', 'readonly_triage_wake']),
  host_reassignment: new Set(['reassignment_dispatched', 'handoff_recovery_woken', 'readonly_audit_check', 'readonly_evidence_probe', 'readonly_triage_wake']),
});

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const DESIGN_ID_RE = /^[\w.-]{1,80}$/;
const SAFE_ACTOR_RE = /^[\w.:@/-]{1,80}$/;
const SAFE_ID_RE = /^[\w.:/-]{4,96}$/;
const SAFE_ARTIFACT_RE = /^[\w.:/-]{1,64}$/;

const reply = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

const errorReply = (status, code, error, extra = {}) => reply(status, {
  ok: false,
  code,
  error,
  ...extra,
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function getHeader(request, name) {
  if (!request || !request.headers) return '';
  if (typeof request.headers.get === 'function') {
    return String(request.headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(request.headers)) {
    if (key.toLowerCase() === lower) return String(val || '');
  }
  return '';
}

function validStrictId(value) {
  return typeof value === 'string' && value.length > 0 && sanitizeId(value) === value;
}

function normalizeFullSha(value) {
  const raw = String(value || '').trim();
  if (!FULL_SHA_RE.test(raw) || /^0{40}$/.test(raw)) return '';
  return raw.toLowerCase();
}

function normalizeDesignId(value) {
  const raw = String(value || '').trim();
  return DESIGN_ID_RE.test(raw) ? raw : '';
}

function normalizeActorId(value) {
  const raw = String(value || '').trim();
  return SAFE_ACTOR_RE.test(raw) ? raw : '';
}

function normalizeSafeId(value) {
  const raw = String(value || '').trim();
  return SAFE_ID_RE.test(raw) ? raw : '';
}

function normalizeText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48) return '';
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function clampDurationMs(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function appendBounded(list, item, max) {
  const next = Array.isArray(list) ? [...list, item] : [item];
  return next.length > max ? next.slice(next.length - max) : next;
}

function canonicalJson(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value === undefined) return 'null';
  if (typeof value !== 'object') throw new TypeError('Unsupported canonical JSON value.');
  if (seen.has(value)) throw new TypeError('Circular reference in canonical JSON.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`;
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && key !== '__proto__' && key !== 'constructor' && key !== 'prototype')
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function canonicalHash(value) {
  return sha256Hex(canonicalJson(value));
}

function resolveWorkOrderRepo(workOrder, room = null) {
  const raw = workOrder?.verificationPrecheck?.prReady?.repo
    || workOrder?.configSnapshot?.projectRepo?.repo
    || (typeof workOrder?.configSnapshot?.projectRepo === 'string' ? workOrder.configSnapshot.projectRepo : '')
    || workOrder?.projectRepo?.repo
    || (typeof workOrder?.projectRepo === 'string' ? workOrder.projectRepo : '')
    || room?.projectRepo?.repo
    || (typeof room?.projectRepo === 'string' ? room.projectRepo : '')
    || '';
  return normalizeRepo(raw) || String(raw || '').trim().toLowerCase();
}

function resolveWorkOrderExecutionMode(workOrder) {
  const mode = String(workOrder?.configSnapshot?.executionMode || workOrder?.executionMode || 'hitl').trim().toLowerCase();
  return ['readonly', 'hitl', 'autopilot'].includes(mode) ? mode : 'hitl';
}

function resolveWorkOrderHeadSha(workOrder) {
  return normalizeFullSha(
    workOrder?.headSha
    || workOrder?.verificationPrecheck?.headSha
    || workOrder?.verificationPrecheck?.prReady?.headSha
    || workOrder?.blockedAsWork?.goalBinding?.boundHeadSha
    || '',
  );
}

function resolveWorkOrderGeneration(workOrder) {
  const batchAttempt = Number.isSafeInteger(Number(workOrder?.batchAttempt)) && Number(workOrder.batchAttempt) > 0
    ? Number(workOrder.batchAttempt)
    : 1;
  const appendCount = deliveryAppends(workOrder?.appends).length;
  const deliveryKey = `${batchAttempt}:${appendCount}`;
  const verificationRunId = String(workOrder?.verificationRunId || '').trim();
  const generationKey = `g:${batchAttempt}:${appendCount}:${verificationRunId || 'none'}`;
  return {
    batchAttempt,
    appendCount,
    deliveryKey,
    verificationRunId,
    generationKey,
  };
}

function resolveWorkOrderRootRef(workOrder) {
  const ref = workOrder?.pivotRoot || workOrder?.continuationOf || null;
  if (ref && validStrictId(ref.roomId) && validStrictId(ref.workOrderId)) {
    return { roomId: ref.roomId, workOrderId: ref.workOrderId };
  }
  return { roomId: workOrder.roomId, workOrderId: workOrder.workOrderId };
}

function buildGoalBinding(workOrder, rootOrder = workOrder, room = null) {
  const canonicalRoot = rootOrder || workOrder;
  const repo = resolveWorkOrderRepo(canonicalRoot, room) || resolveWorkOrderRepo(workOrder, room);
  const criteriaDigest = computeCriteriaDigest(
    Array.isArray(canonicalRoot?.acceptanceCriteria) && canonicalRoot.acceptanceCriteria.length > 0
      ? canonicalRoot.acceptanceCriteria
      : workOrder?.acceptanceCriteria,
  );
  const executionMode = resolveWorkOrderExecutionMode(workOrder);
  const boundHeadSha = resolveWorkOrderHeadSha(workOrder);
  return {
    rootRoomId: canonicalRoot.roomId,
    rootWorkOrderId: canonicalRoot.workOrderId,
    roomId: workOrder.roomId,
    workOrderId: workOrder.workOrderId,
    repo,
    criteriaDigest,
    executionMode,
    ...(boundHeadSha ? { boundHeadSha } : {}),
  };
}

function normalizeDependencies(rawDeps) {
  if (!Array.isArray(rawDeps)) return [];
  const allowedKinds = new Set([
    'work_order', 'pr', 'ci', 'host', 'evidence', 'l3_approval', 'ledger_lineage', 'internal_lock', 'external',
  ]);
  const allowedStatuses = new Set(['pending', 'blocked', 'satisfied', 'failed']);
  const out = [];
  const seen = new Set();
  for (const item of rawDeps) {
    if (!isPlainObject(item)) continue;
    const kind = String(item.kind || '').trim().toLowerCase();
    const ref = normalizeText(String(item.ref || ''), 120);
    if (!allowedKinds.has(kind) || !ref) continue;
    const status = allowedStatuses.has(String(item.status || '').trim().toLowerCase())
      ? String(item.status).trim().toLowerCase()
      : 'pending';
    const key = `${kind}:${ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      ref,
      status,
      ...(item.detail ? { detail: normalizeText(String(item.detail), 180) } : {}),
    });
    if (out.length >= MAX_DEPENDENCIES) break;
  }
  return out;
}

function normalizeArtifacts(rawArtifacts) {
  if (!Array.isArray(rawArtifacts)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawArtifacts) {
    const val = String(item || '').trim().toLowerCase();
    if (!SAFE_ARTIFACT_RE.test(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeBoundedPivot(rawPivot) {
  if (!isPlainObject(rawPivot) || !Number(rawPivot.count)) {
    return { count: 0 };
  }
  return {
    count: Math.max(1, Math.min(MAX_BOUNDED_PIVOTS, Number(rawPivot.count))),
    ...(rawPivot.design ? { design: normalizeDesignId(rawPivot.design) || String(rawPivot.design).slice(0, 80) } : {}),
    ...(rawPivot.alternative ? { alternative: normalizeText(rawPivot.alternative, 600) } : {}),
    ...(Array.isArray(rawPivot.boundary) ? { boundary: rawPivot.boundary.slice(0, 5) } : {}),
    ...(rawPivot.at ? { at: String(rawPivot.at) } : {}),
    ...(rawPivot.verificationRunId ? { verificationRunId: String(rawPivot.verificationRunId) } : {}),
    ...(rawPivot.reviewedSha ? { reviewedSha: normalizeFullSha(rawPivot.reviewedSha) } : {}),
    ...(rawPivot.criteriaDigest ? { criteriaDigest: String(rawPivot.criteriaDigest) } : {}),
    ...(rawPivot.repo ? { repo: String(rawPivot.repo) } : {}),
    ...(rawPivot.generationKey ? { generationKey: String(rawPivot.generationKey) } : {}),
    ...(rawPivot.roomId ? { roomId: String(rawPivot.roomId) } : {}),
    ...(rawPivot.workOrderId ? { workOrderId: String(rawPivot.workOrderId) } : {}),
    ...(rawPivot.adapterType ? { adapterType: String(rawPivot.adapterType) } : {}),
    ...(rawPivot.evidenceId ? { evidenceId: String(rawPivot.evidenceId) } : {}),
  };
}

function extractLegacyDesignRejections(workOrder) {
  const counts = {};
  for (const entry of (Array.isArray(workOrder?.verificationHistory) ? workOrder.verificationHistory : [])) {
    if (!entry || (entry.verdict !== 'rejected' && entry.rawVerdict !== 'rejected')) continue;
    if (entry.isolatedVerifier !== true || entry.stage1ShortCircuit === true) continue;
    const designId = normalizeDesignId(entry.designId || entry.internalDesignReview?.design || '');
    if (designId) counts[designId] = (counts[designId] || 0) + 1;
  }
  return counts;
}

function computeCriticEntryDigest(entry, prevDigest = 'genesis') {
  return canonicalHash({
    prevDigest: String(prevDigest || 'genesis'),
    evidenceId: String(entry.evidenceId || ''),
    verdict: String(entry.verdict || ''),
    rawVerdict: String(entry.rawVerdict || entry.verdict || ''),
    counted: entry.counted === true,
    rejectionOrdinal: Number(entry.rejectionOrdinal || 0),
    designId: String(entry.designId || ''),
    reviewedSha: String(entry.reviewedSha || ''),
    criteriaDigest: String(entry.criteriaDigest || ''),
    repo: String(entry.repo || ''),
    generation: entry.generation || null,
    evidenceRefs: Array.isArray(entry.evidenceRefs) ? entry.evidenceRefs : [],
    actor: entry.actor || null,
    internalDesignReview: entry.internalDesignReview || null,
    boundedPivotClaimed: entry.boundedPivotClaimed === true,
    recordedAt: String(entry.recordedAt || ''),
  });
}

function computeBudgetLedgerDigest(state) {
  const criticLedger = Array.isArray(state?.criticLedger) ? state.criticLedger : [];
  const tailDigest = criticLedger.length > 0
    ? String(criticLedger[criticLedger.length - 1]?.entryDigest || '')
    : String(state?.chainAnchorDigest || 'genesis');
  return canonicalHash({
    schemaVersion: Number(state?.schemaVersion || BLOCKED_AS_WORK_SCHEMA_VERSION),
    goalBinding: state?.goalBinding || null,
    cumulativeRejections: Number(state?.cumulativeRejections || 0),
    designRejectionCounts: isPlainObject(state?.designRejectionCounts) ? state.designRejectionCounts : {},
    boundedPivot: normalizeBoundedPivot(state?.boundedPivot),
    chainAnchorDigest: String(state?.chainAnchorDigest || 'genesis'),
    criticLedgerTailDigest: tailDigest,
    criticLedgerTotalCount: Number(state?.criticLedgerTotalCount || criticLedger.length),
    handoffCompensationCount: Number(state?.handoffCompensationCount || 0),
  });
}

function ensureBlockedAsWorkState(workOrder, rootOrder = workOrder, room = null) {
  const existing = isPlainObject(workOrder?.blockedAsWork) ? workOrder.blockedAsWork : null;
  const goalBinding = existing?.goalBinding
    ? { ...existing.goalBinding }
    : buildGoalBinding(workOrder, rootOrder, room);
  const legacyDesignCounts = extractLegacyDesignRejections(workOrder);
  const base = existing ? structuredClone(existing) : {
    schemaVersion: BLOCKED_AS_WORK_SCHEMA_VERSION,
    state: 'clear',
    blockerType: '',
    owner: '',
    deadlineAt: '',
    nextCheckAt: '',
    goalBinding,
    dependencies: [],
    authorizationScope: {
      executionMode: goalBinding.executionMode,
      repo: goalBinding.repo,
      allowedHostIds: Array.isArray(workOrder?.targetHostIds) ? [...workOrder.targetHostIds] : Object.keys(workOrder?.nodes || {}),
      readonlyOnly: goalBinding.executionMode === 'readonly',
      l3Approved: Boolean(workOrder?.humanApprovedAt && normalizeFullSha(workOrder?.approvedHeadSha) === resolveWorkOrderHeadSha(workOrder) && resolveWorkOrderHeadSha(workOrder)),
    },
    unblockAction: null,
    readonlyEvidenceTask: null,
    internalConflicts: { observedCount: 0, takeoverCount: 0, records: [] },
    firstHandling: null,
    actualCompensations: [],
    handoffCompensationCount: Number(workOrder?.handoffRecovery?.count || 0),
    cooldownUntil: '',
    cumulativeRejections: Number(workOrder?.verificationAttempts || 0),
    designRejectionCounts: legacyDesignCounts,
    boundedPivot: normalizeBoundedPivot(workOrder?.boundedPivot),
    pivotDecision: null,
    chainAnchorDigest: 'genesis',
    criticLedgerTotalCount: 0,
    criticLedger: [],
    rejectedCriticEvidence: [],
    receiptIndex: {},
    l3Approval: null,
    sideEffectsSuspended: false,
    history: [],
    ledgerDigest: '',
  };
  if (!base.ledgerDigest) {
    base.ledgerDigest = computeBudgetLedgerDigest(base);
  }
  return base;
}

function verifyBlockedAsWorkIntegrity(workOrder, room = null) {
  if (!isPlainObject(workOrder)) {
    return { trusted: false, reasonCode: 'WORK_ORDER_MISSING', detail: 'Work order record is unavailable.' };
  }
  const state = workOrder.blockedAsWork;
  if (!state) {
    return { trusted: true, initialized: false };
  }
  if (!isPlainObject(state) || state.schemaVersion !== BLOCKED_AS_WORK_SCHEMA_VERSION) {
    return { trusted: false, reasonCode: 'LEDGER_SCHEMA_INVALID', detail: 'blockedAsWork schemaVersion is invalid or corrupted.' };
  }
  if (!isPlainObject(state.goalBinding) || !validStrictId(state.goalBinding.rootRoomId) || !validStrictId(state.goalBinding.rootWorkOrderId)) {
    return { trusted: false, reasonCode: 'LEDGER_GOAL_BINDING_INVALID', detail: 'blockedAsWork goalBinding is missing or corrupted.' };
  }
  const currentRepo = resolveWorkOrderRepo(workOrder, room);
  if (state.goalBinding.repo && state.goalBinding.repo !== currentRepo) {
    return {
      trusted: false,
      reasonCode: 'BINDING_REPO_DRIFT',
      detail: `Work order repository "${currentRepo || 'empty'}" drifted from bound ledger repository "${state.goalBinding.repo}".`,
    };
  }
  if (state.goalBinding.criteriaDigest) {
    const currentDigest = computeCriteriaDigest(workOrder.acceptanceCriteria);
    if (currentDigest !== state.goalBinding.criteriaDigest) {
      return {
        trusted: false,
        reasonCode: 'BINDING_DOD_DRIFT',
        detail: 'Work order acceptance criteria (DoD) changed or were cleared out-of-band from the bound ledger digest.',
      };
    }
  }

  const ledger = Array.isArray(state.criticLedger) ? state.criticLedger : [];
  let expectedPrev = String(state.chainAnchorDigest || 'genesis');
  let countedInSlice = 0;
  let pivotClaimedInLedger = false;
  for (const entry of ledger) {
    if (!isPlainObject(entry) || !entry.entryDigest) {
      return { trusted: false, reasonCode: 'LEDGER_ENTRY_MALFORMED', detail: 'Critic ledger contains a malformed entry.' };
    }
    if (String(entry.prevDigest || '') !== expectedPrev) {
      return { trusted: false, reasonCode: 'LEDGER_CHAIN_BROKEN', detail: 'Critic ledger hash chain does not link cleanly.' };
    }
    const recomputed = computeCriticEntryDigest(entry, expectedPrev);
    if (recomputed !== entry.entryDigest) {
      return { trusted: false, reasonCode: 'LEDGER_ENTRY_TAMPERED', detail: `Critic ledger entry "${entry.evidenceId || 'unknown'}" failed digest verification.` };
    }
    if (entry.counted === true) countedInSlice += 1;
    if (entry.boundedPivotClaimed === true) pivotClaimedInLedger = true;
    expectedPrev = entry.entryDigest;
  }

  const cumulative = Number(state.cumulativeRejections);
  if (!Number.isSafeInteger(cumulative) || cumulative < 0 || cumulative < countedInSlice) {
    return { trusted: false, reasonCode: 'LEDGER_COUNTER_CORRUPTED', detail: 'Cumulative rejection counter is inconsistent with recorded Critic entries.' };
  }
  const woAttempts = Number(workOrder.verificationAttempts || 0);
  if (woAttempts < cumulative) {
    return { trusted: false, reasonCode: 'LEDGER_ATTEMPTS_REGRESSED', detail: `Work order verificationAttempts (${woAttempts}) regressed below ledger cumulativeRejections (${cumulative}).` };
  }
  const statePivotCount = Number(state.boundedPivot?.count || 0);
  const woPivotCount = Number(workOrder.boundedPivot?.count || 0);
  if (pivotClaimedInLedger && (statePivotCount < 1 || woPivotCount < 1)) {
    return { trusted: false, reasonCode: 'LEDGER_PIVOT_TAMPERED', detail: 'Bounded pivot claim recorded in Critic ledger was cleared or reset.' };
  }
  if (statePivotCount > 0 && woPivotCount < statePivotCount) {
    return { trusted: false, reasonCode: 'LEDGER_PIVOT_REGRESSED', detail: 'Work order boundedPivot regressed below ledger pivot count.' };
  }

  const expectedLedgerDigest = computeBudgetLedgerDigest(state);
  if (!state.ledgerDigest || state.ledgerDigest !== expectedLedgerDigest) {
    return { trusted: false, reasonCode: 'LEDGER_DIGEST_MISMATCH', detail: 'Top-level blockedAsWork ledgerDigest failed tamper verification.' };
  }

  return { trusted: true, initialized: true };
}

async function resolveTrustedBudgetLineage(store, workOrder, room = null) {
  if (!isPlainObject(workOrder) || !validStrictId(workOrder.roomId) || !validStrictId(workOrder.workOrderId)) {
    return { trusted: false, reasonCode: 'WORK_ORDER_INVALID', detail: 'Work order identity is invalid.' };
  }
  const chain = [];
  const visited = new Set();
  let cursor = workOrder;

  for (let hop = 0; hop <= MAX_LINEAGE_DEPTH; hop += 1) {
    const key = `${cursor.roomId}/${cursor.workOrderId}`;
    if (visited.has(key)) {
      return { trusted: false, reasonCode: 'LINEAGE_CYCLE_DETECTED', detail: `Cyclic continuation lineage detected at ${key}.` };
    }
    if (hop === MAX_LINEAGE_DEPTH) {
      return { trusted: false, reasonCode: 'LINEAGE_TOO_DEEP', detail: 'Continuation lineage exceeds maximum depth.' };
    }
    visited.add(key);

    const integrity = verifyBlockedAsWorkIntegrity(cursor, cursor === workOrder ? room : null);
    if (!integrity.trusted) {
      return { trusted: false, reasonCode: integrity.reasonCode, detail: `${key}: ${integrity.detail}` };
    }
    chain.push(cursor);

    const ref = cursor.continuationOf || (
      cursor.pivotRoot && !sameOrder(cursor.pivotRoot, cursor) ? cursor.pivotRoot : null
    );
    if (!ref || sameOrder(ref, cursor)) break;
    if (!validStrictId(ref.roomId) || !validStrictId(ref.workOrderId)) {
      return { trusted: false, reasonCode: 'LINEAGE_REF_INVALID', detail: `Invalid continuation reference on ${key}.` };
    }
    let parent;
    try {
      parent = await store.getWorkOrder(ref.roomId, ref.workOrderId);
    } catch (error) {
      return {
        trusted: false,
        reasonCode: 'LINEAGE_STORE_UNAVAILABLE',
        detail: `Failed to load ancestor work order ${ref.roomId}/${ref.workOrderId}: ${error?.message || 'store error'}.`,
      };
    }
    if (!parent || parent.roomId !== ref.roomId || parent.workOrderId !== ref.workOrderId) {
      return {
        trusted: false,
        reasonCode: 'LINEAGE_ROOT_UNAVAILABLE',
        detail: `Original lineage work order ${ref.roomId}/${ref.workOrderId} cannot be recovered.`,
      };
    }
    cursor = parent;
  }

  const root = chain[chain.length - 1];
  // If pivotRoot was explicitly recorded on leaf, it must agree with the resolved root.
  if (workOrder.pivotRoot && !sameOrder(workOrder.pivotRoot, root)) {
    return {
      trusted: false,
      reasonCode: 'LINEAGE_ROOT_MISMATCH',
      detail: `Work order pivotRoot ${workOrder.pivotRoot.roomId}/${workOrder.pivotRoot.workOrderId} disagrees with resolved root ${root.roomId}/${root.workOrderId}.`,
    };
  }

  const rootRepo = resolveWorkOrderRepo(root, root === workOrder ? room : null);
  const leafRepo = resolveWorkOrderRepo(workOrder, room);
  if (rootRepo && leafRepo !== rootRepo) {
    return {
      trusted: false,
      reasonCode: 'LINEAGE_REPO_MISMATCH',
      detail: `Continuation repository "${leafRepo || 'empty'}" does not match original repository "${rootRepo}".`,
    };
  }

  const rootCriteria = Array.isArray(root.acceptanceCriteria) ? root.acceptanceCriteria : [];
  const leafCriteria = Array.isArray(workOrder.acceptanceCriteria) ? workOrder.acceptanceCriteria : [];
  if (rootCriteria.length > 0 && computeCriteriaDigest(rootCriteria) !== computeCriteriaDigest(leafCriteria)) {
    return {
      trusted: false,
      reasonCode: 'LINEAGE_DOD_MISMATCH',
      detail: 'Continuation acceptance criteria (DoD) do not match the original work order.',
    };
  }

  const rootMode = resolveWorkOrderExecutionMode(root);
  const leafMode = resolveWorkOrderExecutionMode(workOrder);
  if (isExecutionModeEscalation(leafMode, rootMode)) {
    return {
      trusted: false,
      reasonCode: 'LINEAGE_MODE_ESCALATED',
      detail: `Continuation executionMode "${leafMode}" escalates above original mode "${rootMode}".`,
    };
  }

  // Verify the child did not regress cumulative budget below root's persisted budget.
  const rootRejections = Math.max(
    Number(root.verificationAttempts || 0),
    Number(root.blockedAsWork?.cumulativeRejections || 0),
  );
  const rootPivot = normalizeBoundedPivot(root.boundedPivot || root.blockedAsWork?.boundedPivot);
  if (workOrder !== root && workOrder.blockedAsWork) {
    if (Number(workOrder.blockedAsWork.cumulativeRejections || 0) < 0) {
      return { trusted: false, reasonCode: 'LEDGER_COUNTER_CORRUPTED', detail: 'Child cumulativeRejections is negative.' };
    }
    if (workOrder.blockedAsWork.goalBinding
      && (workOrder.blockedAsWork.goalBinding.rootRoomId !== root.roomId
        || workOrder.blockedAsWork.goalBinding.rootWorkOrderId !== root.workOrderId)) {
      return { trusted: false, reasonCode: 'LINEAGE_GOAL_BINDING_MISMATCH', detail: 'Child goalBinding does not point to canonical root.' };
    }
  }

  return {
    trusted: true,
    root,
    chain,
    isContinuation: chain.length > 1,
    rootRef: { roomId: root.roomId, workOrderId: root.workOrderId },
    repo: rootRepo || leafRepo,
    criteriaDigest: computeCriteriaDigest(rootCriteria.length > 0 ? rootCriteria : leafCriteria),
    cumulativeRejections: Math.max(rootRejections, Number(workOrder.verificationAttempts || 0), Number(workOrder.blockedAsWork?.cumulativeRejections || 0)),
    boundedPivot: rootPivot.count > 0 ? rootPivot : normalizeBoundedPivot(workOrder.boundedPivot || workOrder.blockedAsWork?.boundedPivot),
  };
}

function defaultOwnerForWorkOrder(workOrder, room = null, fallback = 'super_master_lead_triage') {
  const memberId = workOrder?.createdBy?.memberId || room?.memberId || '';
  if (fallback === 'human_owner') {
    return memberId ? `owner:${sanitizeId(memberId)}` : 'hub_owner';
  }
  return fallback;
}

function recordFirstHandlingOnce(state, {
  episodeId,
  detectedAt,
  handledAt,
  handlerActor,
  adapterType = 'hub',
  hostId = '',
  blockerType,
  initialActionKind,
  note = '',
}) {
  if (state.firstHandling && state.firstHandling.handledAt) {
    return state.firstHandling;
  }
  const detectedMs = Date.parse(detectedAt);
  const handledMs = Date.parse(handledAt);
  const handlingLatencyMs = Number.isFinite(detectedMs) && Number.isFinite(handledMs)
    ? Math.max(0, handledMs - detectedMs)
    : 0;
  return {
    episodeId,
    detectedAt: Number.isFinite(detectedMs) ? new Date(detectedMs).toISOString() : handledAt,
    handledAt,
    handlingLatencyMs,
    handlerActor: normalizeActorId(handlerActor) || 'hub_autonomy',
    adapterType: HOST_ADAPTER_TYPES.includes(adapterType) ? adapterType : 'hub',
    ...(hostId ? { hostId: sanitizeId(hostId) } : {}),
    blockerType,
    initialActionKind,
    resolved: false,
    ...(note ? { note: normalizeText(note, 220) } : {}),
  };
}

function buildUntrustedLedgerHoldPatch(latest, {
  reasonCode,
  detail,
  actorId = 'hub_autonomy',
  nowMs = Date.now(),
  room = null,
}) {
  const nowIso = new Date(nowMs).toISOString();
  const deadlineAt = new Date(nowMs + DEFAULT_TAKEOVER_DEADLINE_MS).toISOString();
  const nextCheckAt = new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString();
  const owner = defaultOwnerForWorkOrder(latest, room, 'human_owner');
  const existing = isPlainObject(latest?.blockedAsWork) ? structuredClone(latest.blockedAsWork) : null;
  const episodeId = `ep_ledger_${reasonCode}_${latest.workOrderId}`;
  const state = existing || ensureBlockedAsWorkState(latest, latest, room);

  // Preserve original budget counters strictly without resetting or opening fresh quota.
  const nextState = {
    ...state,
    schemaVersion: BLOCKED_AS_WORK_SCHEMA_VERSION,
    state: 'pending_ledger_audit',
    blockerType: 'untrusted_ledger_hold',
    owner,
    deadlineAt,
    nextCheckAt,
    sideEffectsSuspended: true,
    dependencies: normalizeDependencies([
      ...(state.dependencies || []),
      {
        kind: 'ledger_lineage',
        ref: `${latest.roomId}/${latest.workOrderId}`,
        status: 'blocked',
        detail: `${reasonCode}: ${normalizeText(detail, 140)}`,
      },
    ]),
    unblockAction: {
      kind: 'verify_ledger_lineage',
      readonly: true,
      requiresL3Approval: false,
      summary: `Audit and restore trusted root ledger (${reasonCode}) before resuming any budget or side effects.`,
      maxAttempts: 1,
      attempts: 0,
      status: 'pending_audit',
    },
    pivotDecision: {
      status: 'unavailable',
      designId: '',
      reasonCode: 'UNTRUSTED_LEDGER',
      reasonDetail: `${reasonCode}: ${normalizeText(detail, 200)}`,
      nextAction: {
        kind: 'verify_ledger_lineage',
        owner,
        deadlineAt,
        nextCheckAt,
        readonly: true,
        summary: 'Hold work order with explicit owner; verify and restore root budget ledger without opening fresh quota.',
      },
      decidedAt: nowIso,
    },
    firstHandling: recordFirstHandlingOnce(state, {
      episodeId,
      detectedAt: nowIso,
      handledAt: nowIso,
      handlerActor: actorId,
      adapterType: 'hub',
      blockerType: 'untrusted_ledger_hold',
      initialActionKind: 'hold_pending_ledger_audit',
      note: `${reasonCode}: ${detail}`,
    }),
    history: appendBounded(state.history, {
      event: 'untrusted_ledger_hold',
      reasonCode,
      actor: actorId,
      at: nowIso,
    }, MAX_HISTORY_ENTRIES),
  };
  // Do NOT fabricate a fresh valid digest over an already-corrupted ledger; keep prior digest so tampering stays auditable.
  if (!existing) {
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
  }
  return nextState;
}

async function enterUntrustedLedgerHold(store, roomId, workOrderId, {
  reasonCode,
  detail,
  actorId = 'hub_autonomy',
  nowMs = Date.now(),
  room = null,
}) {
  const mutated = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    const nextState = buildUntrustedLedgerHoldPatch(latest, { reasonCode, detail, actorId, nowMs, room });
    return { patch: { blockedAsWork: nextState }, result: nextState };
  });
  return mutated.workOrder;
}

function parseStructuredInternalDesignReview(body, evidenceText) {
  const fromText = readInternalDesignReview(evidenceText || '');
  if (fromText) return fromText;
  const raw = isPlainObject(body?.internalDesignReview) ? body.internalDesignReview : null;
  if (!raw) return null;
  const finding = String(raw.finding || '').trim();
  const design = normalizeDesignId(raw.design || body?.designId || '');
  const alternative = typeof raw.alternative === 'string' ? raw.alternative.trim() : '';
  const boundary = Array.isArray(raw.boundary)
    ? [...new Set(raw.boundary.map((v) => String(v || '').trim()).filter(Boolean))]
    : [];
  if (finding !== 'internal_design_bottleneck'
    || !design
    || alternative.length < 16 || alternative.length > 600
    || boundary.length !== LOSSLESS_BOUNDARY_INVARIANTS.length
    || LOSSLESS_BOUNDARY_INVARIANTS.some((inv) => !boundary.includes(inv))) {
    return null;
  }
  return { finding, design, alternative, boundary };
}

function hasActiveHumanDecisionGate(workOrder, state = null, rootOrder = null) {
  const orders = [workOrder, rootOrder].filter(Boolean);
  for (const ord of orders) {
    if (ord.pendingHumanApproval === true
      || ord.pendingApproval === true
      || ord.escalationTier === HUMAN_TIER
      || ord.blockedAsWork?.state === 'awaiting_human_decision'
      || ord.blockedAsWork?.blockerType === 'l3_human_decision') {
      return true;
    }
  }
  return Boolean(
    state?.state === 'awaiting_human_decision'
    || state?.blockerType === 'l3_human_decision'
    || state?.unblockAction?.requiresL3Approval === true,
  );
}

function hasActiveL3Boundary(workOrder, state = null, rootOrder = null) {
  if (hasActiveHumanDecisionGate(workOrder, state, rootOrder)) return true;
  const orders = [workOrder, rootOrder].filter(Boolean);
  return orders.some((ord) => String(ord.riskTier || '').toUpperCase() === 'L3');
}

function isContinuationPivotCandidate({
  latest,
  root,
  rootState = null,
  internalDesignReview = null,
  baseAttempts = 0,
  isolatedVerifier = false,
}) {
  if (!isolatedVerifier || !internalDesignReview || baseAttempts !== 1) return false;
  const effectiveRootState = rootState || root?.blockedAsWork || null;
  const existingRootPivot = normalizeBoundedPivot(root?.boundedPivot || effectiveRootState?.boundedPivot);
  if (existingRootPivot.count > 0) return false;
  if (hasActiveL3Boundary(latest, latest?.blockedAsWork, root) || hasActiveL3Boundary(root, effectiveRootState)) return false;
  const ledgerFallbackHistory = (effectiveRootState?.criticLedger || [])
    .filter((e) => e && e.counted === true && e.actor?.isolatedVerifier === true)
    .map((e) => ({
      verdict: e.rawVerdict || e.verdict,
      isolatedVerifier: true,
      internalDesignReview: e.internalDesignReview || (e.designId ? { design: e.designId } : null),
    }));
  const candidateHistory = (latest?.verificationHistory && latest.verificationHistory.length > 0)
    ? latest.verificationHistory
    : ((root?.verificationHistory && root.verificationHistory.length > 0)
      ? root.verificationHistory
      : ledgerFallbackHistory);
  return canUseBoundedPivot({
    ...latest,
    verificationAttempts: baseAttempts,
    verificationHistory: candidateHistory,
    boundedPivot: { count: 0 },
  }, internalDesignReview, { isolatedVerifier: true });
}

function detectGenuineL3Boundary({
  workOrder,
  rootOrder = null,
  blockerCategory = '',
  checkedControlPlanes = [],
  whyNotSelfHealable = '',
  internalConflict = null,
  internalDesignReview = null,
}) {
  // Reproducing internal conflicts with a recoverable path must NEVER escalate to human L3 decision.
  if (internalConflict && internalConflict.recoverable !== false) {
    return { isL3: false, reason: 'Recoverable internal conflict stays in autonomous backend recovery.' };
  }
  const normalizedCategory = String(blockerCategory || '').trim().toLowerCase();
  if (!GENUINE_L3_BOUNDARIES.includes(normalizedCategory)) {
    return { isL3: false, reason: 'Blocker category is not a genuine L3 human decision boundary.' };
  }
  if (internalDesignReview && !workOrder?.boundedPivot?.count
    && Number(workOrder?.verificationAttempts || 0) < MAX_VERIFICATION_REJECTIONS
    && normalizedCategory !== 'l3_human_approval') {
    return { isL3: false, reason: 'Untried lossless internal redesign must not escalate as human boundary.' };
  }
  // Derive L3 risk strictly from persisted workOrder / rootOrder records — never trust caller-supplied riskTier.
  const persistedL3 = String(workOrder?.riskTier || '').toUpperCase() === 'L3'
    || String(rootOrder?.riskTier || '').toUpperCase() === 'L3'
    || rootOrder?.pendingHumanApproval === true;
  const orderWithRisk = {
    ...workOrder,
    ...(persistedL3 ? { pendingHumanApproval: true } : {}),
  };
  const gate = evaluateHumanBoundaryGate({
    blockerCategory: normalizedCategory,
    order: orderWithRisk,
    checkedControlPlanes,
    whyNotSelfHealable,
  });
  if (!gate.allowed) {
    return { isL3: false, reason: gate.reason };
  }
  return { isL3: true, blockerCategory: normalizedCategory, escalationTier: HUMAN_TIER };
}

function readEffectiveHandoffCooldown(workOrder, state, nowMs) {
  const candidates = [];
  if (state?.cooldownUntil) {
    const ms = Date.parse(state.cooldownUntil);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  if (workOrder?.triageParentHandbackAt) {
    const ms = Date.parse(workOrder.triageParentHandbackAt);
    if (Number.isFinite(ms)) candidates.push(ms + HANDOFF_COOLDOWN_MS);
  }
  if (Number.isFinite(Number(workOrder?.handoffRecovery?.nextRetryAt)) && Number(workOrder.handoffRecovery.nextRetryAt) > 0) {
    candidates.push(Number(workOrder.handoffRecovery.nextRetryAt));
  }
  const maxMs = candidates.length ? Math.max(...candidates) : 0;
  return {
    active: maxMs > nowMs,
    cooldownUntil: maxMs > 0 ? new Date(maxMs).toISOString() : '',
    remainingMs: maxMs > nowMs ? maxMs - nowMs : 0,
  };
}

function readEffectiveHandoffCompensationCount(workOrder, state) {
  return Math.max(
    Number(workOrder?.handoffRecovery?.count || 0),
    Number(state?.handoffCompensationCount || 0),
  );
}

function isL3ApprovalValid(workOrder, state, { requiredHeadSha = '', actionKind = '', requireWildcard = false, nowMs = Date.now() } = {}) {
  const boundSha = normalizeFullSha(requiredHeadSha || resolveWorkOrderHeadSha(workOrder));
  const record = state?.l3Approval || null;
  if (record && record.approvedBy && record.approvedAt) {
    if (record.expiresAt && Date.parse(record.expiresAt) <= nowMs) return false;
    if (boundSha && record.approvedHeadSha && record.approvedHeadSha !== boundSha) return false;
    if (boundSha && !record.approvedHeadSha) return false;
    if (requireWildcard && record.approvedActionKind !== '*') return false;
    if (actionKind && record.approvedActionKind && record.approvedActionKind !== '*' && record.approvedActionKind !== actionKind) {
      return false;
    }
    return true;
  }
  if (workOrder?.humanApprovedAt && boundSha && normalizeFullSha(workOrder.approvedHeadSha) === boundSha) {
    return true;
  }
  return false;
}

function recordReceipt(index, receiptId, entry) {
  const next = isPlainObject(index) ? { ...index } : {};
  next[receiptId] = entry;
  const keys = Object.keys(next);
  if (keys.length > MAX_RECEIPT_INDEX) {
    keys.sort((a, b) => String(next[a]?.at || '').localeCompare(String(next[b]?.at || '')));
    for (const staleKey of keys.slice(0, keys.length - MAX_RECEIPT_INDEX)) {
      delete next[staleKey];
    }
  }
  return next;
}

function buildPivotNextAction({
  reasonCode,
  nextTotalRejections,
  owner,
  l3Owner,
  deadlineAt,
  nextCheckAt,
}) {
  if (reasonCode === 'L3_APPROVAL_REQUIRED') {
    return {
      kind: 'await_explicit_l3_approval',
      owner: l3Owner,
      deadlineAt,
      nextCheckAt,
      readonly: true,
      requiresL3Approval: true,
      summary: 'Await explicit Owner L3 approval bound to exact headSha before executing out-of-scope action.',
    };
  }
  if (reasonCode === 'FIRST_REJECTION_REWORK_REQUIRED' || nextTotalRejections < MAX_VERIFICATION_REJECTIONS) {
    return {
      kind: 'dispatch_same_design_rework',
      owner,
      deadlineAt,
      nextCheckAt,
      readonly: false,
      requiresL3Approval: false,
      summary: 'Dispatch bounded same-design rework addressing structured Critic P0/P1 findings.',
    };
  }
  return {
    kind: 'escalate_to_lead_triage',
    owner,
    deadlineAt,
    nextCheckAt,
    readonly: true,
    requiresL3Approval: false,
    summary: `Alternative design cannot start (${reasonCode}); route to bounded internal lead triage without resetting budget.`,
  };
}

function buildSyncFromHandleVerifyPatch({
  latest,
  root,
  room = null,
  rawVerdict,
  effectiveVerdict,
  evidence = '',
  body = {},
  actor = {},
  reviewedSha = '',
  missingReviewInputs = false,
  reviewedRejection = false,
  internalDesignReview = null,
  boundedPivot = false,
  rootPivot = null,
  nextAttempts = 0,
  unifiedNeedsL3Approval = false,
  isHumanL3Escalation = null,
  escalatedByCircuitBreaker = false,
  generationOverride = null,
  sourceOrderRef = null,
  repoOverride = '',
  criteriaDigestOverride = '',
  nowIso = new Date().toISOString(),
}) {
  const nowMs = Date.parse(nowIso) || Date.now();
  const state = ensureBlockedAsWorkState(latest, root || latest, room);
  const generation = generationOverride || resolveWorkOrderGeneration(latest);
  const repo = repoOverride || resolveWorkOrderRepo(root || latest, room) || resolveWorkOrderRepo(latest, room);
  const criteriaDigest = criteriaDigestOverride || computeCriteriaDigest(
    Array.isArray(root?.acceptanceCriteria) && root.acceptanceCriteria.length > 0
      ? root.acceptanceCriteria
      : latest.acceptanceCriteria,
  );
  const deadlineAt = new Date(nowMs + DEFAULT_TAKEOVER_DEADLINE_MS).toISOString();
  const nextCheckAt = new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString();
  const owner = defaultOwnerForWorkOrder(latest, room, 'super_master_lead_triage');
  const l3Owner = defaultOwnerForWorkOrder(latest, room, 'human_owner');

  if (missingReviewInputs) {
    const missingArtifacts = normalizeArtifacts(body.missingEvidence || readCriticEvidence({ ...body, evidence }).missingEvidence);
    const taskArtifacts = missingArtifacts.length > 0 ? missingArtifacts : ['required_review_inputs'];
    const sameTaskActive = state.readonlyEvidenceTask
      && state.readonlyEvidenceTask.status === 'open'
      && state.readonlyEvidenceTask.generationKey === generation.generationKey
      && state.readonlyEvidenceTask.boundHeadSha === (reviewedSha || resolveWorkOrderHeadSha(latest))
      && Date.parse(state.readonlyEvidenceTask.deadlineAt) > nowMs;
    const taskDeadlineAt = new Date(nowMs + DEFAULT_EVIDENCE_TASK_TTL_MS).toISOString();
    const readonlyEvidenceTask = sameTaskActive ? state.readonlyEvidenceTask : {
      taskId: `evtask_${crypto.randomBytes(6).toString('hex')}`,
      status: 'open',
      readonly: true,
      executionMode: 'readonly',
      consumesReworkBudget: false,
      requestedArtifacts: taskArtifacts,
      owner,
      assignedHostId: actor.hostId || (latest.targetHostIds || [])[0] || '',
      adapterType: HOST_ADAPTER_TYPES.includes(actor.adapterType) ? actor.adapterType : 'hub',
      generationKey: generation.generationKey,
      deliveryKey: generation.deliveryKey,
      boundHeadSha: reviewedSha || resolveWorkOrderHeadSha(latest),
      createdAt: nowIso,
      deadlineAt: taskDeadlineAt,
      nextCheckAt: new Date(nowMs + Math.min(DEFAULT_RECHECK_INTERVAL_MS, DEFAULT_EVIDENCE_TASK_TTL_MS)).toISOString(),
    };
    const nextState = {
      ...state,
      state: 'awaiting_readonly_evidence',
      blockerType: 'missing_evidence',
      owner,
      deadlineAt: readonlyEvidenceTask.deadlineAt,
      nextCheckAt: readonlyEvidenceTask.nextCheckAt,
      readonlyEvidenceTask,
      authorizationScope: {
        ...(state.authorizationScope || {}),
        executionMode: resolveWorkOrderExecutionMode(latest),
        repo,
        readonlyOnly: true,
        allowedActions: ['collect_readonly_evidence'],
      },
      dependencies: normalizeDependencies([
        ...(state.dependencies || []),
        { kind: 'evidence', ref: readonlyEvidenceTask.taskId, status: 'pending', detail: taskArtifacts.join(', ') },
      ]),
      unblockAction: {
        kind: 'dispatch_readonly_evidence_task',
        readonly: true,
        requiresL3Approval: false,
        summary: `Collect missing read-only evidence (${taskArtifacts.join(', ')}) without consuming rework quota.`,
        maxAttempts: 1,
        attempts: 1,
        status: 'open',
      },
      firstHandling: recordFirstHandlingOnce(state, {
        episodeId: `ep_missing_ev_${generation.generationKey}`,
        detectedAt: nowIso,
        handledAt: nowIso,
        handlerActor: actor.hostId || actor.member?.memberId || 'isolated_verifier',
        adapterType: actor.adapterType || 'hub',
        hostId: actor.hostId || '',
        blockerType: 'missing_evidence',
        initialActionKind: 'dispatch_readonly_evidence_task',
        note: `Missing review inputs: ${taskArtifacts.join(', ')}`,
      }),
      history: appendBounded(state.history, {
        event: 'missing_evidence_readonly_task',
        taskId: readonlyEvidenceTask.taskId,
        consumesReworkBudget: false,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
    return nextState;
  }

  const designId = normalizeDesignId(body.designId || internalDesignReview?.design || '');
  const evidenceRefs = normalizeCriticEvidenceRefs(body.evidenceRefs);
  if (evidenceRefs.length === 0 && reviewedSha) {
    evidenceRefs.push({ kind: 'commit', ref: reviewedSha });
  }
  const prevDigest = state.criticLedger.length > 0
    ? state.criticLedger[state.criticLedger.length - 1].entryDigest
    : state.chainAnchorDigest;
  const lockOwner = sourceOrderRef && sourceOrderRef.roomId && sourceOrderRef.workOrderId
    ? sourceOrderRef
    : { roomId: latest.roomId, workOrderId: latest.workOrderId };
  const evidenceId = normalizeSafeId(body.evidenceId || body.eventId || '')
    || `cv_${sha256Hex(`${lockOwner.roomId}:${lockOwner.workOrderId}:${generation.generationKey}:${rawVerdict}:${reviewedSha}`).slice(0, 16)}`;

  const isolatedCountedRejection = reviewedRejection && Boolean(actor.verifierSession);
  const nextDesignCounts = { ...(state.designRejectionCounts || {}) };
  if (isolatedCountedRejection && designId) {
    nextDesignCounts[designId] = Number(nextDesignCounts[designId] || 0) + 1;
  }
  const nextCumulative = Math.max(Number(state.cumulativeRejections || 0), Number(nextAttempts || 0));
  const normalizedPivot = normalizeBoundedPivot(rootPivot || state.boundedPivot);
  const canonicalPayloadDigest = canonicalHash({
    evidenceId,
    verdict: rawVerdict,
    designId,
    reviewedSha,
    criteriaDigest,
    repo,
    generation,
    evidenceRefs,
    internalDesignReview: internalDesignReview || null,
  });

  const entry = {
    evidenceId,
    verdict: unifiedNeedsL3Approval ? 'verified' : effectiveVerdict,
    rawVerdict,
    counted: isolatedCountedRejection,
    rejectionOrdinal: isolatedCountedRejection ? nextCumulative : 0,
    designId,
    reviewedSha,
    criteriaDigest,
    repo,
    generation,
    evidenceRefs,
    actor: {
      actorType: actor.actorType || 'member',
      memberId: actor.member?.memberId || '',
      hostId: actor.hostId || '',
      adapterType: HOST_ADAPTER_TYPES.includes(actor.adapterType) ? actor.adapterType : 'hub',
      verifierSessionId: actor.verifierSession?.sessionId || '',
      isolatedVerifier: Boolean(actor.verifierSession),
    },
    internalDesignReview: internalDesignReview || null,
    boundedPivotClaimed: Boolean(boundedPivot),
    recordedAt: nowIso,
    prevDigest,
  };
  entry.entryDigest = computeCriticEntryDigest(entry, prevDigest);

  let nextLedger = [...state.criticLedger, entry];
  let nextAnchor = state.chainAnchorDigest || 'genesis';
  if (nextLedger.length > MAX_CRITIC_LEDGER_ENTRIES) {
    const pruned = nextLedger.slice(0, nextLedger.length - MAX_CRITIC_LEDGER_ENTRIES);
    nextAnchor = pruned[pruned.length - 1].entryDigest;
    nextLedger = nextLedger.slice(nextLedger.length - MAX_CRITIC_LEDGER_ENTRIES);
  }

  let pivotDecision = state.pivotDecision;
  if (isolatedCountedRejection) {
    if (boundedPivot) {
      pivotDecision = {
        status: 'claimed',
        designId,
        reasonCode: 'BOUNDED_PIVOT_CLAIMED',
        reasonDetail: 'Claimed unique lossless Bounded Pivot quota (1/1) after two matching independent Critic rejections.',
        nextAction: {
          kind: 'dispatch_bounded_pivot_rework',
          owner,
          deadlineAt,
          nextCheckAt,
          readonly: false,
          requiresL3Approval: false,
          summary: `Execute lossless alternative architecture: ${normalizeText(internalDesignReview?.alternative || '', 160)}`,
        },
        decidedAt: nowIso,
        verificationRunId: generation.verificationRunId,
        reviewedSha,
      };
    } else {
      let reasonCode = 'FIRST_REJECTION_REWORK_REQUIRED';
      if (normalizedPivot.count >= MAX_BOUNDED_PIVOTS || nextCumulative > MAX_VERIFICATION_REJECTIONS) {
        reasonCode = 'PIVOT_BUDGET_EXHAUSTED';
      } else if (latest.pendingHumanApproval || String(latest.riskTier || '').toUpperCase() === 'L3') {
        reasonCode = 'L3_APPROVAL_REQUIRED';
      } else if (nextCumulative >= MAX_VERIFICATION_REJECTIONS && !designId) reasonCode = 'DESIGN_ID_REQUIRED';
      else if (nextCumulative >= MAX_VERIFICATION_REJECTIONS && Number(nextDesignCounts[designId] || 0) < 2) {
        reasonCode = 'DESIGN_ID_MISMATCH';
      } else if (nextCumulative >= MAX_VERIFICATION_REJECTIONS && !internalDesignReview) {
        reasonCode = 'LOSSLESS_ALTERNATIVE_UNAVAILABLE';
      }
      pivotDecision = {
        status: normalizedPivot.count >= MAX_BOUNDED_PIVOTS || nextCumulative > MAX_VERIFICATION_REJECTIONS ? 'exhausted' : 'denied',
        designId,
        reasonCode,
        reasonDetail: `Bounded Pivot not started (${reasonCode}).`,
        nextAction: buildPivotNextAction({
          reasonCode,
          nextTotalRejections: nextCumulative,
          owner,
          l3Owner,
          deadlineAt,
          nextCheckAt,
        }),
        decidedAt: nowIso,
        verificationRunId: generation.verificationRunId,
        reviewedSha,
      };
    }
  }

  const humanL3Active = isHumanL3Escalation !== null
    ? Boolean(isHumanL3Escalation)
    : Boolean(unifiedNeedsL3Approval || effectiveVerdict === 'escalated');
  const isSyncingChildToRoot = Boolean(sourceOrderRef && !sameOrder(sourceOrderRef, latest));
  const latestHasTopLevelHumanGate = Boolean(
    latest.pendingHumanApproval === true
    || latest.pendingApproval === true
    || latest.escalationTier === HUMAN_TIER,
  );
  const approvedAndVerified = Boolean(
    !isSyncingChildToRoot
    && effectiveVerdict === 'verified'
    && !unifiedNeedsL3Approval
    && latest.pendingHumanApproval !== true
    && latest.pendingApproval !== true
    && isL3ApprovalValid(latest, state, { requiredHeadSha: reviewedSha, requireWildcard: true, nowMs }),
  );
  const preserveExistingL3 = !humanL3Active
    && !approvedAndVerified
    && (isSyncingChildToRoot || latestHasTopLevelHumanGate)
    && (state.state === 'awaiting_human_decision' || state.blockerType === 'l3_human_decision');
  const nextBlockedState = (humanL3Active || preserveExistingL3)
    ? 'awaiting_human_decision'
    : effectiveVerdict === 'verified'
      ? 'resolved'
      : 'auto_claimed';
  const nextBlockerType = (humanL3Active || preserveExistingL3)
    ? 'l3_human_decision'
    : effectiveVerdict === 'verified'
      ? ''
      : (boundedPivot ? 'internal_design_bottleneck' : 'ordinary_blocked');
  const lockEffectiveVerdict = unifiedNeedsL3Approval ? 'escalated' : effectiveVerdict;
  let nextReceiptIndex = recordReceipt(state.receiptIndex, evidenceId, {
    kind: 'critic_verdict',
    sourceRoomId: lockOwner.roomId,
    sourceWorkOrderId: lockOwner.workOrderId,
    generationKey: generation.generationKey,
    rawVerdict,
    payloadDigest: canonicalPayloadDigest,
    verdict: entry.verdict,
    effectiveVerdict: lockEffectiveVerdict,
    isHumanL3Escalation: humanL3Active,
    escalatedByCircuitBreaker: Boolean(escalatedByCircuitBreaker),
    nextAttempts: nextCumulative,
    counted: entry.counted,
    rejectionOrdinal: entry.rejectionOrdinal,
    boundedPivotClaimed: entry.boundedPivotClaimed,
    digest: entry.entryDigest,
    at: nowIso,
  });
  nextReceiptIndex = recordReceipt(nextReceiptIndex, `run:${lockOwner.roomId}:${lockOwner.workOrderId}:${generation.generationKey}`, {
    kind: 'run_verdict_lock',
    sourceRoomId: lockOwner.roomId,
    sourceWorkOrderId: lockOwner.workOrderId,
    generationKey: generation.generationKey,
    evidenceId,
    rawVerdict,
    payloadDigest: canonicalPayloadDigest,
    effectiveVerdict: lockEffectiveVerdict,
    isHumanL3Escalation: humanL3Active,
    escalatedByCircuitBreaker: Boolean(escalatedByCircuitBreaker),
    nextAttempts: nextCumulative,
    boundedPivotClaimed: Boolean(boundedPivot),
    at: nowIso,
  });
  const nextState = {
    ...state,
    state: nextBlockedState,
    blockerType: nextBlockerType,
    owner: nextBlockedState === 'awaiting_human_decision' ? l3Owner : owner,
    deadlineAt: nextBlockedState === 'resolved' ? '' : deadlineAt,
    nextCheckAt: nextBlockedState === 'resolved' ? '' : nextCheckAt,
    goalBinding: {
      ...state.goalBinding,
      ...(reviewedSha ? { boundHeadSha: reviewedSha } : {}),
    },
    cumulativeRejections: nextCumulative,
    designRejectionCounts: nextDesignCounts,
    boundedPivot: normalizedPivot,
    pivotDecision,
    chainAnchorDigest: nextAnchor,
    criticLedgerTotalCount: Number(state.criticLedgerTotalCount || 0) + 1,
    criticLedger: nextLedger,
    receiptIndex: nextReceiptIndex,
    ...(humanL3Active ? {
      unblockAction: {
        kind: 'await_explicit_l3_approval',
        readonly: true,
        requiresL3Approval: true,
        summary: 'Await explicit Owner L3 approval before executing restricted action.',
        maxAttempts: 1,
        attempts: 0,
        status: 'pending_approval',
      },
    } : nextBlockedState === 'resolved' ? {
      unblockAction: null,
    } : (!preserveExistingL3 && state.unblockAction?.requiresL3Approval === true ? {
      unblockAction: (pivotDecision?.nextAction && pivotDecision.nextAction.requiresL3Approval !== true)
        ? pivotDecision.nextAction
        : null,
    } : {})),
    history: appendBounded(state.history, {
      event: 'critic_verdict_synced',
      evidenceId,
      verdict: entry.verdict,
      counted: entry.counted,
      boundedPivotClaimed: entry.boundedPivotClaimed,
      at: nowIso,
    }, MAX_HISTORY_ENTRIES),
  };
  nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
  return nextState;
}

async function syncContinuationRootFromHandleVerify(store, {
  latest,
  root,
  room = null,
  rawVerdict,
  effectiveVerdict = rawVerdict,
  evidence = '',
  body = {},
  actor = {},
  reviewedSha = '',
  missingReviewInputs = false,
  reviewedRejection = false,
  internalDesignReview = null,
  boundedPivot = false,
  rootPivot = null,
  nextAttempts = 0,
  unifiedNeedsL3Approval = false,
  genuineL3Escalation = false,
  escalatedByCircuitBreaker = false,
  nowIso = new Date().toISOString(),
}) {
  if (!root || sameOrder(root, latest) || missingReviewInputs) {
    const blockedAsWork = buildSyncFromHandleVerifyPatch({
      latest,
      root: root || latest,
      room,
      rawVerdict,
      effectiveVerdict,
      evidence,
      body,
      actor,
      reviewedSha,
      missingReviewInputs,
      reviewedRejection,
      internalDesignReview,
      boundedPivot,
      rootPivot,
      nextAttempts,
      unifiedNeedsL3Approval,
      isHumanL3Escalation: Boolean(unifiedNeedsL3Approval || effectiveVerdict === 'escalated'),
      escalatedByCircuitBreaker,
      nowIso,
    });
    return {
      blockedAsWork,
      authoritativeAttempts: nextAttempts,
      authoritativePivot: rootPivot,
      authoritativeVerdict: effectiveVerdict,
      authoritativeBreaker: escalatedByCircuitBreaker,
      authoritativeBoundedPivot: boundedPivot,
      alreadyCommitted: false,
    };
  }
  const childGeneration = resolveWorkOrderGeneration(latest);
  const childRunLockKey = `run:${latest.roomId}:${latest.workOrderId}:${childGeneration.generationKey}`;
  const deterministicEvidenceId = normalizeSafeId(body.evidenceId || body.eventId || '')
    || `cv_${sha256Hex(`${latest.roomId}:${latest.workOrderId}:${childGeneration.generationKey}:${rawVerdict}:${reviewedSha}`).slice(0, 16)}`;
  const childDesignId = normalizeDesignId(body.designId || internalDesignReview?.design || '');
  const childEvidenceRefs = normalizeCriticEvidenceRefs(body.evidenceRefs);
  if (childEvidenceRefs.length === 0 && reviewedSha) {
    childEvidenceRefs.push({ kind: 'commit', ref: reviewedSha });
  }
  const expectedRepo = resolveWorkOrderRepo(root, root.roomId === latest.roomId ? room : null) || resolveWorkOrderRepo(latest, room);
  const expectedCriteriaDigest = computeCriteriaDigest(
    Array.isArray(root?.acceptanceCriteria) && root.acceptanceCriteria.length > 0
      ? root.acceptanceCriteria
      : latest.acceptanceCriteria,
  );
  const expectedPayloadDigest = canonicalHash({
    evidenceId: deterministicEvidenceId,
    verdict: rawVerdict,
    designId: childDesignId,
    reviewedSha,
    criteriaDigest: expectedCriteriaDigest,
    repo: expectedRepo,
    generation: childGeneration,
    evidenceRefs: childEvidenceRefs,
    internalDesignReview: internalDesignReview || null,
  });

  const rootMut = await store.mutateWorkOrder(root.roomId, root.workOrderId, (original) => {
    const rootIntegrity = verifyBlockedAsWorkIntegrity(original, original.roomId === latest.roomId ? room : null);
    if (!rootIntegrity.trusted) {
      return { abort: true, result: { untrusted: rootIntegrity } };
    }
    const originalState = ensureBlockedAsWorkState(original, original, original.roomId === latest.roomId ? room : null);
    // Scoped idempotency guard: only treat an existing lock as alreadyCommitted when it matches
    // the exact (roomId, workOrderId, generationKey) AND canonical payloadDigest; fail closed otherwise!
    const priorRunLock = originalState.receiptIndex?.[childRunLockKey] || null;
    if (priorRunLock && priorRunLock.kind === 'run_verdict_lock') {
      const linkedReceipt = priorRunLock.evidenceId ? originalState.receiptIndex?.[priorRunLock.evidenceId] : null;
      const lockDigest = priorRunLock.payloadDigest || linkedReceipt?.payloadDigest || '';
      const lockRoomId = priorRunLock.sourceRoomId || linkedReceipt?.sourceRoomId || linkedReceipt?.claimRoomId || '';
      const lockWorkOrderId = priorRunLock.sourceWorkOrderId || linkedReceipt?.sourceWorkOrderId || linkedReceipt?.claimWorkOrderId || '';
      const lockGenKey = priorRunLock.generationKey || linkedReceipt?.generationKey || '';
      const lockVerdict = priorRunLock.effectiveVerdict || linkedReceipt?.effectiveVerdict || linkedReceipt?.verdict || '';
      const exactRunMatch = Boolean(
        lockDigest && lockDigest === expectedPayloadDigest
        && lockVerdict
        && (!lockRoomId || lockRoomId === latest.roomId)
        && (!lockWorkOrderId || lockWorkOrderId === latest.workOrderId)
        && (!lockGenKey || lockGenKey === childGeneration.generationKey),
      );
      if (!exactRunMatch) {
        return {
          abort: true,
          result: {
            replayedEvidenceId: true,
            error: `Verification run "${childGeneration.generationKey}" already committed a different verdict payload.`,
          },
        };
      }
      return {
        abort: true,
        result: {
          alreadyCommitted: true,
          syncedRoot: originalState,
          lockMeta: {
            ...(linkedReceipt || {}),
            ...priorRunLock,
            effectiveVerdict: lockVerdict,
          },
        },
      };
    }
    const priorById = originalState.receiptIndex?.[deterministicEvidenceId] || null;
    if (priorById) {
      const exactSameCommit = priorById.kind === 'critic_verdict'
        && priorById.sourceRoomId === latest.roomId
        && priorById.sourceWorkOrderId === latest.workOrderId
        && priorById.generationKey === childGeneration.generationKey
        && priorById.payloadDigest === expectedPayloadDigest;
      if (exactSameCommit) {
        return {
          abort: true,
          result: {
            alreadyCommitted: true,
            syncedRoot: originalState,
            lockMeta: priorById,
          },
        };
      }
      return {
        abort: true,
        result: {
          replayedEvidenceId: true,
          error: `evidenceId "${deterministicEvidenceId}" was already used by a different work order, generation, or payload.`,
        },
      };
    }

    // Evaluate live Bounded Pivot claim and 2-rejection circuit breaker atomically inside the single root CAS.
    const baseRootAttempts = Math.max(
      Number(original.verificationAttempts || 0),
      Number(originalState.cumulativeRejections || 0),
      Number(latest.verificationAttempts || 0),
    );
    const existingRootPivot = normalizeBoundedPivot(original.boundedPivot || originalState.boundedPivot);

    let claimedPivot = false;
    let effectiveRootPivot = existingRootPivot;
    if (reviewedRejection && isContinuationPivotCandidate({
      latest,
      root: original,
      rootState: originalState,
      internalDesignReview,
      baseAttempts: baseRootAttempts,
      isolatedVerifier: Boolean(actor.verifierSession),
    })) {
      claimedPivot = true;
      effectiveRootPivot = normalizeBoundedPivot({
        count: 1,
        design: internalDesignReview.design,
        alternative: internalDesignReview.alternative,
        boundary: internalDesignReview.boundary,
        at: nowIso,
        verificationRunId: childGeneration.verificationRunId,
        reviewedSha,
        roomId: latest.roomId,
        workOrderId: latest.workOrderId,
      });
    }

    const nextRootAttempts = reviewedRejection ? baseRootAttempts + 1 : baseRootAttempts;
    const liveBreaker = Boolean(reviewedRejection && nextRootAttempts >= MAX_VERIFICATION_REJECTIONS && !claimedPivot);
    const canonicalVerdict = unifiedNeedsL3Approval
      ? 'escalated'
      : (liveBreaker ? 'escalated' : rawVerdict);
    // Separate genuine L3 human-decision escalation from autonomous Lead-Triage routing!
    const existingHumanBoundary = hasActiveHumanDecisionGate(latest, latest.blockedAsWork, original);
    const isHumanL3Escalation = Boolean(
      unifiedNeedsL3Approval
      || (canonicalVerdict === 'escalated' && (existingHumanBoundary || (!liveBreaker && genuineL3Escalation))),
    );

    const syncedRoot = buildSyncFromHandleVerifyPatch({
      latest: original,
      root: original,
      room: original.roomId === latest.roomId ? room : null,
      rawVerdict,
      effectiveVerdict: canonicalVerdict,
      evidence,
      body: { ...body, evidenceId: deterministicEvidenceId },
      actor,
      reviewedSha,
      missingReviewInputs: false,
      reviewedRejection,
      internalDesignReview,
      boundedPivot: claimedPivot,
      rootPivot: effectiveRootPivot,
      nextAttempts: nextRootAttempts,
      unifiedNeedsL3Approval,
      isHumanL3Escalation,
      escalatedByCircuitBreaker: liveBreaker,
      generationOverride: childGeneration,
      sourceOrderRef: { roomId: latest.roomId, workOrderId: latest.workOrderId },
      repoOverride: expectedRepo,
      criteriaDigestOverride: expectedCriteriaDigest,
      nowIso,
    });
    return {
      patch: {
        verificationAttempts: nextRootAttempts,
        ...(effectiveRootPivot.count > 0 ? { boundedPivot: effectiveRootPivot } : {}),
        ...(isHumanL3Escalation ? { pendingHumanApproval: true, escalationTier: HUMAN_TIER } : {}),
        blockedAsWork: syncedRoot,
      },
      result: {
        alreadyCommitted: false,
        syncedRoot,
        lockMeta: syncedRoot.receiptIndex?.[childRunLockKey] || syncedRoot.receiptIndex?.[deterministicEvidenceId] || null,
      },
    };
  });

  if (rootMut.result?.untrusted) {
    return { untrusted: rootMut.result.untrusted };
  }
  if (rootMut.result?.replayedEvidenceId) {
    return { replayedEvidenceId: true, error: rootMut.result.error };
  }
  const syncedRoot = rootMut.result?.syncedRoot;
  if (!syncedRoot) {
    return { untrusted: { reasonCode: 'LINEAGE_ROOT_UNAVAILABLE', detail: 'Canonical root work order disappeared during sync.' } };
  }
  const lockMeta = rootMut.result?.lockMeta || null;
  const authoritativeAttempts = Number(lockMeta?.nextAttempts ?? syncedRoot.cumulativeRejections);
  const authoritativePivot = syncedRoot.boundedPivot;
  const authoritativeVerdict = lockMeta?.effectiveVerdict || rawVerdict;
  const authoritativeBreaker = Boolean(lockMeta?.escalatedByCircuitBreaker);
  const authoritativeBoundedPivot = Boolean(lockMeta?.boundedPivotClaimed);
  const authoritativeHumanL3 = Boolean(lockMeta?.isHumanL3Escalation);

  const childBase = buildSyncFromHandleVerifyPatch({
    latest,
    root: rootMut.workOrder || root,
    room,
    rawVerdict,
    effectiveVerdict: authoritativeVerdict,
    evidence,
    body: { ...body, evidenceId: deterministicEvidenceId },
    actor,
    reviewedSha,
    missingReviewInputs: false,
    reviewedRejection,
    internalDesignReview,
    boundedPivot: authoritativeBoundedPivot,
    rootPivot: authoritativePivot,
    nextAttempts: syncedRoot.cumulativeRejections,
    unifiedNeedsL3Approval,
    isHumanL3Escalation: authoritativeHumanL3,
    escalatedByCircuitBreaker: authoritativeBreaker,
    repoOverride: expectedRepo,
    criteriaDigestOverride: expectedCriteriaDigest,
    nowIso,
  });
  const mirrored = {
    ...childBase,
    cumulativeRejections: syncedRoot.cumulativeRejections,
    designRejectionCounts: structuredClone(syncedRoot.designRejectionCounts),
    boundedPivot: structuredClone(syncedRoot.boundedPivot),
    pivotDecision: structuredClone(syncedRoot.pivotDecision),
    chainAnchorDigest: syncedRoot.chainAnchorDigest,
    criticLedgerTotalCount: syncedRoot.criticLedgerTotalCount,
    criticLedger: structuredClone(syncedRoot.criticLedger),
    receiptIndex: structuredClone(syncedRoot.receiptIndex),
  };
  mirrored.ledgerDigest = computeBudgetLedgerDigest(mirrored);
  return {
    blockedAsWork: mirrored,
    authoritativeAttempts: syncedRoot.cumulativeRejections,
    authoritativePivot,
    authoritativeVerdict,
    authoritativeBreaker,
    authoritativeBoundedPivot,
    authoritativeHumanL3,
    committedAttempts: authoritativeAttempts,
    alreadyCommitted: rootMut.result?.alreadyCommitted === true,
  };
}

function buildReworkFailureTakeoverPatch({
  latest,
  room = null,
  needsApproval = false,
  conflictStatus = 0,
  errorCode = '',
  errorMessage = '',
  nowIso = new Date().toISOString(),
}) {
  const nowMs = Date.parse(nowIso) || Date.now();
  const integrity = verifyBlockedAsWorkIntegrity(latest, room);
  if (!integrity.trusted) {
    return buildUntrustedLedgerHoldPatch(latest, {
      reasonCode: integrity.reasonCode,
      detail: integrity.detail,
      actorId: 'hub_autonomy',
      nowMs,
      room,
    });
  }
  const state = ensureBlockedAsWorkState(latest, latest, room);
  const deadlineAt = new Date(nowMs + DEFAULT_TAKEOVER_DEADLINE_MS).toISOString();
  const nextCheckAt = new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString();
  const isInternalConflict = !needsApproval && (
    conflictStatus === 409
    || /conflict|concurrent|etag|cas|append/i.test(`${errorCode} ${errorMessage}`)
  );
  const blockerType = needsApproval
    ? 'l3_human_decision'
    : (isInternalConflict ? 'internal_conflict' : 'ordinary_blocked');
  const nextBlockedState = needsApproval
    ? 'awaiting_human_decision'
    : (isInternalConflict ? 'internal_conflict_recovering' : 'auto_claimed');
  const owner = defaultOwnerForWorkOrder(latest, room, needsApproval ? 'human_owner' : 'super_master_lead_triage');
  const prevConflicts = state.internalConflicts || { observedCount: 0, takeoverCount: 0, records: [] };
  const nextConflicts = isInternalConflict ? {
    observedCount: Number(prevConflicts.observedCount || 0) + 1,
    takeoverCount: Math.max(1, Number(prevConflicts.takeoverCount || 0)),
    records: appendBounded(prevConflicts.records, {
      code: normalizeText(errorCode || 'APPEND_CONFLICT', 64),
      noActualAppend: true,
      recoverable: true,
      at: nowIso,
    }, MAX_CONFLICT_RECORDS),
  } : prevConflicts;
  const nextState = {
    ...state,
    state: nextBlockedState,
    blockerType,
    owner,
    deadlineAt,
    nextCheckAt,
    internalConflicts: nextConflicts,
    unblockAction: needsApproval
      ? {
        kind: 'await_explicit_l3_approval',
        readonly: true,
        requiresL3Approval: true,
        summary: 'Await explicit Owner policy approval before starting automatic rework.',
        maxAttempts: 1,
        attempts: 0,
        status: 'pending_approval',
      }
      : {
        kind: isInternalConflict ? 'internal_conflict_retry' : 'lead_triage_recovery',
        readonly: false,
        requiresL3Approval: false,
        summary: isInternalConflict
          ? 'Recover internal append conflict autonomously without escalating to human decision.'
          : 'Auto-claimed blocked rework failure under bounded internal triage.',
        maxAttempts: 1,
        attempts: 0,
        status: 'claimed',
      },
    firstHandling: recordFirstHandlingOnce(state, {
      episodeId: `ep_rework_${latest.verificationRunId || latest.workOrderId}_${blockerType}`,
      detectedAt: nowIso,
      handledAt: nowIso,
      handlerActor: 'hub_autonomy',
      adapterType: 'hub',
      blockerType,
      initialActionKind: needsApproval ? 'open_l3_decision_wait' : (isInternalConflict ? 'record_internal_conflict_recovery' : 'register_blocked_takeover'),
      note: normalizeText(errorMessage || errorCode, 200),
    }),
    history: appendBounded(state.history, {
      event: needsApproval ? 'rework_l3_approval_required' : (isInternalConflict ? 'internal_conflict_recorded' : 'rework_blocked_claimed'),
      code: errorCode || '',
      at: nowIso,
    }, MAX_HISTORY_ENTRIES),
  };
  nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
  return nextState;
}

// ---------------------------------------------------------------------------
// Core Transactional State-Machine API
// ---------------------------------------------------------------------------

async function resolveHostAdapterType(store, hostId, agentNode = null) {
  if (!validStrictId(hostId)) return '';
  const hosts = typeof store.listHosts === 'function' ? await store.listHosts() : [];
  const liveHost = hosts.find((h) => h && h.hostId === hostId) || null;
  const node = agentNode || (typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostId) : null);
  const adapterType = liveHost?.adapterType || node?.adapterType || '';
  return HOST_ADAPTER_TYPES.includes(adapterType) ? adapterType : '';
}

async function claimBlockedWorkOrder({
  store,
  roomId,
  workOrderId,
  blockerType = 'ordinary_blocked',
  reason = '',
  detectedAt = '',
  owner = '',
  deadlineMs = DEFAULT_TAKEOVER_DEADLINE_MS,
  nextCheckMs = DEFAULT_RECHECK_INTERVAL_MS,
  dependencies = [],
  blockerCategory = '',
  checkedControlPlanes = [],
  whyNotSelfHealable = '',
  missingArtifacts = [],
  internalConflict = null,
  riskTier = '',
  hostId = '',
  adapterType = '',
  idempotencyKey = '',
  actorId = 'hub_autonomy',
  nowMs = Date.now(),
}) {
  const [room, existing] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !existing) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  if (existing.stoppedAt || existing.status === 'stopped' || existing.supersededBy) {
    return { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Stopped or superseded work orders cannot be claimed.' };
  }

  const lineage = await resolveTrustedBudgetLineage(store, existing, room);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, roomId, workOrderId, {
      reasonCode: lineage.reasonCode,
      detail: lineage.detail,
      actorId,
      nowMs,
      room,
    });
    return {
      ok: false,
      status: 409,
      code: 'UNTRUSTED_LEDGER',
      error: `Cannot recover trusted budget ledger (${lineage.reasonCode}); holding work order in owned pending-audit state without opening fresh budget or replaying side effects.`,
      workOrder: held,
      blockedAsWork: held?.blockedAsWork || null,
    };
  }

  let verifiedAdapter = 'hub';
  if (hostId) {
    verifiedAdapter = await resolveHostAdapterType(store, hostId);
    if (!verifiedAdapter) {
      return { ok: false, status: 403, code: 'UNSUPPORTED_HOST_ADAPTER', error: `Host "${hostId}" is not a registered DSH or Copilot host.` };
    }
    if (adapterType && adapterType !== verifiedAdapter) {
      return { ok: false, status: 403, code: 'ADAPTER_TYPE_MISMATCH', error: `Declared adapterType "${adapterType}" does not match registered adapter "${verifiedAdapter}".` };
    }
  } else if (adapterType && HOST_ADAPTER_TYPES.includes(adapterType)) {
    verifiedAdapter = adapterType;
  }

  const requestedType = String(blockerType || 'ordinary_blocked').trim().toLowerCase();
  if (!BLOCKER_TYPES.includes(requestedType) || requestedType === 'untrusted_ledger_hold') {
    return { ok: false, status: 400, code: 'INVALID_BLOCKER_TYPE', error: `Unsupported blockerType "${blockerType}".` };
  }

  const nowIso = new Date(nowMs).toISOString();
  const normalizedDetectedAt = normalizeIsoTimestamp(detectedAt) || nowIso;
  const safeDeadlineMs = clampDurationMs(deadlineMs, DEFAULT_TAKEOVER_DEADLINE_MS, MIN_DEADLINE_MS, MAX_DEADLINE_MS);
  const safeRecheckMs = clampDurationMs(nextCheckMs, DEFAULT_RECHECK_INTERVAL_MS, MIN_RECHECK_INTERVAL_MS, safeDeadlineMs);
  const safeIdemKey = idempotencyKey ? normalizeSafeId(idempotencyKey) : '';
  if (idempotencyKey && !safeIdemKey) {
    return { ok: false, status: 400, code: 'INVALID_IDEMPOTENCY_KEY', error: 'idempotencyKey must be 4..96 safe characters.' };
  }

  const mutated = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (latest.stoppedAt || latest.status === 'stopped' || latest.supersededBy) {
      return { abort: true, result: { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Work order became inactive.' } };
    }
    const state = ensureBlockedAsWorkState(latest, lineage.root, room);
    const generation = resolveWorkOrderGeneration(latest);
    const boundHeadSha = resolveWorkOrderHeadSha(latest);

    // Sync cumulative budget monotonically from canonical root lineage.
    state.cumulativeRejections = Math.max(state.cumulativeRejections, lineage.cumulativeRejections);
    if (lineage.boundedPivot.count > Number(state.boundedPivot?.count || 0)) {
      state.boundedPivot = lineage.boundedPivot;
    }
    const syncTopLevelBudgetPatch = (nextState) => ({
      verificationAttempts: nextState.cumulativeRejections,
      ...(nextState.boundedPivot?.count > 0 ? { boundedPivot: nextState.boundedPivot } : {}),
    });

    if (safeIdemKey && state.receiptIndex?.[safeIdemKey]) {
      const prior = state.receiptIndex[safeIdemKey];
      return {
        abort: true,
        result: {
          ok: true,
          status: 200,
          deduplicated: true,
          blockedAsWork: state,
          readonlyEvidenceTask: state.readonlyEvidenceTask,
          priorReceipt: prior,
        },
      };
    }

    // Never allow a bound host or non-L3 takeover to disarm an active unapproved L3 / human boundary.
    // A narrow scoped L3 approval (approvedActionKind !== '*') must NOT unlock /takeover to clear the gate.
    const l3BoundaryActive = hasActiveHumanDecisionGate(latest, state, lineage.root);
    const wildcardL3Approved = isL3ApprovalValid(latest, state, {
      requiredHeadSha: boundHeadSha,
      actionKind: '*',
      requireWildcard: true,
      nowMs,
    });
    if (l3BoundaryActive && !wildcardL3Approved && !(requestedType === 'l3_human_decision' && !isPlainObject(internalConflict))) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 403,
          code: 'L3_APPROVAL_REQUIRED',
          error: 'Active unapproved L3 / human decision boundary cannot be cleared or overridden by a non-L3 takeover.',
        },
      };
    }

    const supersedeOpenEvidenceTask = (currentTask) => (
      currentTask && currentTask.status === 'open'
        ? { ...currentTask, status: 'superseded', supersededAt: nowIso }
        : currentTask
    );

    const parsedConflict = isPlainObject(internalConflict) ? {
      kind: normalizeText(internalConflict.kind || 'append_conflict', 64) || 'append_conflict',
      conflictKey: normalizeText(internalConflict.conflictKey || `${generation.generationKey}:conflict`, 96),
      noActualAppend: internalConflict.noActualAppend !== false,
      recoverable: internalConflict.recoverable !== false,
      detail: normalizeText(internalConflict.detail || reason || 'Internal append conflict without actual append.', 200),
    } : null;

    const detectedMissing = normalizeArtifacts([
      ...missingArtifacts,
      ...readCriticEvidence({ evidence: reason }).missingEvidence,
    ]);
    const severityProbe = evaluateCriticSeverity({
      verdict: 'rejected',
      evidence: reason,
      workOrder: latest,
      missingInputsReported: requestedType === 'missing_evidence' || detectedMissing.length > 0,
    });
    const hasHiddenBlockingDefect = requestedType === 'missing_evidence'
      && (severityProbe.blockingFindings.some((f) => f.gateFailure || f.severity === 'P0')
        || extractStructuredBlockingFindings({ evidence: reason }).length > 0);
    if (hasHiddenBlockingDefect) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'MISSING_EVIDENCE_MASKS_BLOCKING_DEFECT',
          error: 'Missing-evidence classification cannot mask a concrete P0/P1 defect or CI/gate failure.',
        },
      };
    }

    // Determine canonical blocker type deterministically.
    let effectiveType = requestedType;
    let downgradedFromHuman = false;
    if (parsedConflict && parsedConflict.recoverable) {
      if (effectiveType === 'l3_human_decision') downgradedFromHuman = true;
      effectiveType = 'internal_conflict';
    } else if (requestedType === 'missing_evidence') {
      effectiveType = 'missing_evidence';
    } else if (requestedType === 'l3_human_decision') {
      const l3Check = detectGenuineL3Boundary({
        workOrder: latest,
        rootOrder: lineage.root,
        blockerCategory,
        checkedControlPlanes,
        whyNotSelfHealable,
        internalConflict: parsedConflict,
        internalDesignReview: readInternalDesignReview(reason),
      });
      if (!l3Check.isL3) {
        return {
          abort: true,
          result: {
            ok: false,
            status: 409,
            code: 'L3_BOUNDARY_NOT_MET',
            error: `Cannot escalate to human L3 decision: ${l3Check.reason}`,
          },
        };
      }
      effectiveType = 'l3_human_decision';
    }

    const effectiveDeadlineAt = new Date(nowMs + safeDeadlineMs).toISOString();
    const effectiveNextCheckAt = new Date(nowMs + safeRecheckMs).toISOString();
    const normalizedOwner = normalizeActorId(owner) || defaultOwnerForWorkOrder(
      latest,
      room,
      effectiveType === 'l3_human_decision' ? 'human_owner' : 'super_master_lead_triage',
    );
    const baseScope = {
      executionMode: resolveWorkOrderExecutionMode(latest),
      repo: lineage.repo,
      allowedHostIds: Array.isArray(latest.targetHostIds) && latest.targetHostIds.length > 0
        ? [...latest.targetHostIds]
        : Object.keys(latest.nodes || {}),
      readonlyOnly: effectiveType === 'missing_evidence' || resolveWorkOrderExecutionMode(latest) === 'readonly',
      allowedActions: effectiveType === 'missing_evidence'
        ? ['collect_readonly_evidence']
        : effectiveType === 'l3_human_decision'
          ? ['await_explicit_l3_approval']
          : effectiveType === 'internal_conflict'
            ? ['internal_conflict_retry']
            : ['lead_triage_recovery', 'bounded_rework', 'host_reassignment'],
      l3Approved: isL3ApprovalValid(latest, state, { requiredHeadSha: boundHeadSha, nowMs }),
      ...(boundHeadSha ? { boundHeadSha } : {}),
    };

    if (effectiveType === 'missing_evidence') {
      const requestedArtifacts = detectedMissing.length > 0 ? detectedMissing : ['required_review_inputs'];
      const activeTask = state.readonlyEvidenceTask;
      const sameTaskOpen = Boolean(
        activeTask
        && activeTask.status === 'open'
        && activeTask.generationKey === generation.generationKey
        && activeTask.boundHeadSha === boundHeadSha
        && Date.parse(activeTask.deadlineAt) > nowMs,
      );
      if (sameTaskOpen) {
        return {
          abort: true,
          result: {
            ok: true,
            status: 200,
            deduplicated: true,
            blockedAsWork: state,
            readonlyEvidenceTask: activeTask,
          },
        };
      }
      const taskTtl = clampDurationMs(deadlineMs, DEFAULT_EVIDENCE_TASK_TTL_MS, MIN_DEADLINE_MS, MAX_EVIDENCE_TASK_TTL_MS);
      const taskDeadlineAt = new Date(nowMs + taskTtl).toISOString();
      const taskNextCheckAt = new Date(nowMs + Math.min(safeRecheckMs, taskTtl)).toISOString();
      const readonlyEvidenceTask = {
        taskId: `evtask_${crypto.randomBytes(6).toString('hex')}`,
        status: 'open',
        readonly: true,
        executionMode: 'readonly',
        consumesReworkBudget: false,
        requestedArtifacts,
        owner: normalizedOwner,
        assignedHostId: hostId || (latest.targetHostIds || [])[0] || '',
        adapterType: verifiedAdapter,
        generationKey: generation.generationKey,
        deliveryKey: generation.deliveryKey,
        boundHeadSha,
        createdAt: nowIso,
        deadlineAt: taskDeadlineAt,
        nextCheckAt: taskNextCheckAt,
      };
      const episodeId = `ep_missing_${generation.generationKey}_${boundHeadSha || 'nosha'}`;
      const nextState = {
        ...state,
        state: 'awaiting_readonly_evidence',
        blockerType: 'missing_evidence',
        owner: normalizedOwner,
        deadlineAt: taskDeadlineAt,
        nextCheckAt: taskNextCheckAt,
        dependencies: normalizeDependencies([
          ...dependencies,
          { kind: 'evidence', ref: readonlyEvidenceTask.taskId, status: 'pending', detail: requestedArtifacts.join(', ') },
        ]),
        authorizationScope: baseScope,
        unblockAction: {
          kind: 'dispatch_readonly_evidence_task',
          readonly: true,
          requiresL3Approval: false,
          summary: `Run single time-bounded read-only evidence collection (${requestedArtifacts.join(', ')}); consumes zero rework budget.`,
          maxAttempts: 1,
          attempts: 1,
          status: 'open',
          taskId: readonlyEvidenceTask.taskId,
        },
        readonlyEvidenceTask,
        firstHandling: recordFirstHandlingOnce(state, {
          episodeId,
          detectedAt: normalizedDetectedAt,
          handledAt: nowIso,
          handlerActor: actorId,
          adapterType: verifiedAdapter,
          hostId,
          blockerType: 'missing_evidence',
          initialActionKind: 'dispatch_readonly_evidence_task',
          note: reason || `Requested read-only artifacts: ${requestedArtifacts.join(', ')}`,
        }),
        ...(safeIdemKey ? {
          receiptIndex: recordReceipt(state.receiptIndex, safeIdemKey, {
            kind: 'takeover_missing_evidence',
            taskId: readonlyEvidenceTask.taskId,
            at: nowIso,
          }),
        } : {}),
        history: appendBounded(state.history, {
          event: 'readonly_evidence_task_created',
          taskId: readonlyEvidenceTask.taskId,
          adapterType: verifiedAdapter,
          consumesReworkBudget: false,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
      return {
        patch: { ...syncTopLevelBudgetPatch(nextState), blockedAsWork: nextState },
        result: {
          ok: true,
          status: 200,
          deduplicated: false,
          blockedAsWork: nextState,
          readonlyEvidenceTask,
        },
      };
    }

    if (effectiveType === 'internal_conflict') {
      const conflictInfo = parsedConflict || {
        kind: 'append_conflict',
        conflictKey: `${generation.generationKey}:conflict`,
        noActualAppend: true,
        recoverable: true,
        detail: normalizeText(reason || 'Internal conflict observed with recoverable path.', 200),
      };
      const prev = state.internalConflicts || { observedCount: 0, takeoverCount: 0, records: [] };
      const alreadyActiveTakeover = state.state === 'internal_conflict_recovering'
        && Date.parse(state.deadlineAt || '') > nowMs
        && Number(prev.takeoverCount || 0) >= 1;
      const nextObserved = Number(prev.observedCount || 0) + 1;
      const nextTakeovers = alreadyActiveTakeover ? Number(prev.takeoverCount || 1) : Number(prev.takeoverCount || 0) + 1;
      const episodeId = `ep_conflict_${conflictInfo.conflictKey}`;
      const nextState = {
        ...state,
        state: 'internal_conflict_recovering',
        blockerType: 'internal_conflict',
        owner: normalizedOwner,
        deadlineAt: alreadyActiveTakeover ? state.deadlineAt : effectiveDeadlineAt,
        nextCheckAt: effectiveNextCheckAt,
        readonlyEvidenceTask: supersedeOpenEvidenceTask(state.readonlyEvidenceTask),
        dependencies: normalizeDependencies([
          ...dependencies,
          { kind: 'internal_lock', ref: conflictInfo.conflictKey, status: 'pending', detail: conflictInfo.detail },
        ]),
        authorizationScope: baseScope,
        unblockAction: {
          kind: 'internal_conflict_retry',
          readonly: false,
          requiresL3Approval: false,
          summary: 'Recover internal conflict autonomously with at most one active takeover and zero human escalation.',
          maxAttempts: 1,
          attempts: nextTakeovers,
          status: 'claimed',
        },
        internalConflicts: {
          observedCount: nextObserved,
          takeoverCount: nextTakeovers,
          records: appendBounded(prev.records, {
            kind: conflictInfo.kind,
            conflictKey: conflictInfo.conflictKey,
            noActualAppend: conflictInfo.noActualAppend,
            recoverable: true,
            downgradedFromHuman,
            adapterType: verifiedAdapter,
            hostId: hostId || '',
            at: nowIso,
          }, MAX_CONFLICT_RECORDS),
        },
        firstHandling: recordFirstHandlingOnce(state, {
          episodeId,
          detectedAt: normalizedDetectedAt,
          handledAt: nowIso,
          handlerActor: actorId,
          adapterType: verifiedAdapter,
          hostId,
          blockerType: 'internal_conflict',
          initialActionKind: 'record_internal_conflict_recovery',
          note: conflictInfo.detail,
        }),
        ...(safeIdemKey ? {
          receiptIndex: recordReceipt(state.receiptIndex, safeIdemKey, {
            kind: 'takeover_internal_conflict',
            observedCount: nextObserved,
            takeoverCount: nextTakeovers,
            at: nowIso,
          }),
        } : {}),
        history: appendBounded(state.history, {
          event: 'internal_conflict_observed',
          observedCount: nextObserved,
          takeoverCount: nextTakeovers,
          downgradedFromHuman,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
      return {
        patch: {
          ...syncTopLevelBudgetPatch(nextState),
          blockedAsWork: nextState,
          // Guarantee internal conflicts never trigger human alerts or human decision escalation.
          escalationTier: '',
          pendingHumanApproval: false,
          verificationAlertPending: false,
        },
        result: {
          ok: true,
          status: 200,
          deduplicated: alreadyActiveTakeover,
          downgradedFromHuman,
          blockedAsWork: nextState,
        },
      };
    }

    if (effectiveType === 'l3_human_decision') {
      const normalizedCategory = String(blockerCategory || 'l3_human_approval').trim().toLowerCase();
      const episodeId = `ep_l3_${normalizedCategory}_${boundHeadSha || generation.generationKey}`;
      const nextState = {
        ...state,
        state: 'awaiting_human_decision',
        blockerType: 'l3_human_decision',
        owner: normalizedOwner,
        deadlineAt: effectiveDeadlineAt,
        nextCheckAt: effectiveNextCheckAt,
        readonlyEvidenceTask: supersedeOpenEvidenceTask(state.readonlyEvidenceTask),
        dependencies: normalizeDependencies([
          ...dependencies,
          {
            kind: 'l3_approval',
            ref: boundHeadSha || latest.workOrderId,
            status: 'pending',
            detail: `${normalizedCategory}: ${normalizeText(whyNotSelfHealable || reason, 140)}`,
          },
        ]),
        authorizationScope: {
          ...baseScope,
          l3Approved: false,
        },
        unblockAction: {
          kind: 'await_explicit_l3_approval',
          readonly: true,
          requiresL3Approval: true,
          summary: `Genuine L3 boundary (${normalizedCategory}); await explicit Owner approval bound to headSha before executing out-of-scope action.`,
          maxAttempts: 1,
          attempts: 0,
          status: 'pending_approval',
        },
        firstHandling: recordFirstHandlingOnce(state, {
          episodeId,
          detectedAt: normalizedDetectedAt,
          handledAt: nowIso,
          handlerActor: actorId,
          adapterType: verifiedAdapter,
          hostId,
          blockerType: 'l3_human_decision',
          initialActionKind: 'open_l3_decision_wait',
          note: normalizeText(whyNotSelfHealable || reason || normalizedCategory, 200),
        }),
        ...(safeIdemKey ? {
          receiptIndex: recordReceipt(state.receiptIndex, safeIdemKey, {
            kind: 'takeover_l3_human_decision',
            blockerCategory: normalizedCategory,
            at: nowIso,
          }),
        } : {}),
        history: appendBounded(state.history, {
          event: 'l3_decision_registered',
          blockerCategory: normalizedCategory,
          owner: normalizedOwner,
          nextCheckAt: effectiveNextCheckAt,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
      return {
        patch: {
          ...syncTopLevelBudgetPatch(nextState),
          blockedAsWork: nextState,
          escalationTier: HUMAN_TIER,
          pendingHumanApproval: true,
          verificationAlertPending: true,
          escalationMeta: {
            blockerCategory: normalizedCategory,
            checkedControlPlanes: Array.isArray(checkedControlPlanes) ? checkedControlPlanes.slice(0, 8) : [],
            whyNotSelfHealable: normalizeText(whyNotSelfHealable || reason, 400),
          },
        },
        result: {
          ok: true,
          status: 200,
          deduplicated: false,
          blockedAsWork: nextState,
        },
      };
    }

    // Ordinary blocked / internal_design_bottleneck automatic takeover (no user message required).
    const alreadyClaimed = state.state === 'auto_claimed'
      && state.blockerType === effectiveType
      && Date.parse(state.deadlineAt || '') > nowMs
      && state.unblockAction?.generationKey === generation.generationKey;
    if (alreadyClaimed) {
      return {
        abort: true,
        result: {
          ok: true,
          status: 200,
          deduplicated: true,
          blockedAsWork: state,
        },
      };
    }

    const episodeId = `ep_block_${effectiveType}_${generation.generationKey}`;
    const nextState = {
      ...state,
      state: 'auto_claimed',
      blockerType: effectiveType,
      owner: normalizedOwner,
      deadlineAt: effectiveDeadlineAt,
      nextCheckAt: effectiveNextCheckAt,
      readonlyEvidenceTask: supersedeOpenEvidenceTask(state.readonlyEvidenceTask),
      dependencies: normalizeDependencies(dependencies),
      authorizationScope: baseScope,
      unblockAction: {
        kind: effectiveType === 'internal_design_bottleneck' ? 'isolated_design_review_and_rework' : 'bounded_autonomous_unblock',
        readonly: baseScope.readonlyOnly,
        requiresL3Approval: false,
        summary: normalizeText(reason || 'Automatically claimed blocked work order with bounded unblock action.', 220),
        maxAttempts: MAX_HANDOFF_COMPENSATIONS,
        attempts: 0,
        status: 'claimed',
        generationKey: generation.generationKey,
        cooldownMs: HANDOFF_COOLDOWN_MS,
      },
      firstHandling: recordFirstHandlingOnce(state, {
        episodeId,
        detectedAt: normalizedDetectedAt,
        handledAt: nowIso,
        handlerActor: actorId,
        adapterType: verifiedAdapter,
        hostId,
        blockerType: effectiveType,
        initialActionKind: 'register_blocked_takeover',
        note: normalizeText(reason, 200),
      }),
      ...(safeIdemKey ? {
        receiptIndex: recordReceipt(state.receiptIndex, safeIdemKey, {
          kind: 'takeover_ordinary_blocked',
          blockerType: effectiveType,
          at: nowIso,
        }),
      } : {}),
      history: appendBounded(state.history, {
        event: 'blocked_auto_claimed',
        blockerType: effectiveType,
        owner: normalizedOwner,
        adapterType: verifiedAdapter,
        deadlineAt: effectiveDeadlineAt,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
    return {
      patch: { ...syncTopLevelBudgetPatch(nextState), blockedAsWork: nextState },
      result: {
        ok: true,
        status: 200,
        deduplicated: false,
        blockedAsWork: nextState,
      },
    };
  });

  if (!mutated.workOrder) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  return {
    ...mutated.result,
    workOrder: mutated.workOrder,
  };
}

async function completeReadonlyEvidenceTask({
  store,
  roomId,
  workOrderId,
  taskId,
  evidenceRefs = [],
  redactedPreview = '',
  hostId = '',
  adapterType = '',
  idempotencyKey = '',
  actorId = 'hub_autonomy',
  nowMs = Date.now(),
}) {
  const [room, existing] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !existing) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  if (existing.stoppedAt || existing.status === 'stopped' || existing.supersededBy) {
    return { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Stopped or superseded work orders cannot complete evidence tasks.' };
  }
  const lineage = await resolveTrustedBudgetLineage(store, existing, room);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, roomId, workOrderId, {
      reasonCode: lineage.reasonCode, detail: lineage.detail, actorId, nowMs, room,
    });
    return { ok: false, status: 409, code: 'UNTRUSTED_LEDGER', error: lineage.detail, workOrder: held };
  }

  let verifiedAdapter = 'hub';
  if (hostId) {
    verifiedAdapter = await resolveHostAdapterType(store, hostId);
    if (!verifiedAdapter) {
      return { ok: false, status: 403, code: 'UNSUPPORTED_HOST_ADAPTER', error: 'Host is not a registered DSH or Copilot host.' };
    }
    if (adapterType && adapterType !== verifiedAdapter) {
      return { ok: false, status: 403, code: 'ADAPTER_TYPE_MISMATCH', error: 'Adapter type mismatch.' };
    }
  } else if (adapterType && HOST_ADAPTER_TYPES.includes(adapterType)) {
    verifiedAdapter = adapterType;
  }

  const normalizedRefs = normalizeCriticEvidenceRefs(evidenceRefs);
  if (normalizedRefs.length === 0) {
    return { ok: false, status: 400, code: 'EVIDENCE_REFS_REQUIRED', error: 'Provide at least one structured read-only evidenceRef.' };
  }
  const boundedPreview = String(redactedPreview || '').trim().slice(0, MAX_PREVIEW_CHARS);
  const nowIso = new Date(nowMs).toISOString();

  const mutated = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (latest.stoppedAt || latest.status === 'stopped' || latest.supersededBy) {
      return { abort: true, result: { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Work order became inactive.' } };
    }
    const state = ensureBlockedAsWorkState(latest, lineage.root, room);
    if (hasActiveHumanDecisionGate(latest, state, lineage.root)
      && !isL3ApprovalValid(latest, state, { requiredHeadSha: resolveWorkOrderHeadSha(latest), actionKind: 'readonly_evidence_collected', nowMs })) {
      return { abort: true, result: { ok: false, status: 403, code: 'L3_APPROVAL_REQUIRED', error: 'Active L3 human decision gate cannot be overwritten by a read-only evidence task.' } };
    }
    const task = state.readonlyEvidenceTask;
    if (!task || task.taskId !== taskId) {
      return { abort: true, result: { ok: false, status: 404, code: 'EVIDENCE_TASK_NOT_FOUND', error: 'Matching read-only evidence task not found.' } };
    }
    if (task.status === 'completed') {
      return { abort: true, result: { ok: true, status: 200, deduplicated: true, blockedAsWork: state, readonlyEvidenceTask: task } };
    }
    if (task.status === 'superseded' || state.state !== 'awaiting_readonly_evidence' || state.blockerType !== 'missing_evidence') {
      return { abort: true, result: { ok: false, status: 409, code: 'EVIDENCE_TASK_SUPERSEDED', error: 'Read-only evidence task was superseded by a newer blocker state.' } };
    }
    if (Date.parse(task.deadlineAt) <= nowMs) {
      const expiredTask = { ...task, status: 'expired', expiredAt: nowIso };
      const nextState = { ...state, readonlyEvidenceTask: expiredTask };
      nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
      return {
        patch: { blockedAsWork: nextState },
        result: { ok: false, status: 409, code: 'EVIDENCE_TASK_EXPIRED', error: 'Read-only evidence task expired; request a new bounded read-only collection.' },
      };
    }
    const generation = resolveWorkOrderGeneration(latest);
    if (task.generationKey !== generation.generationKey) {
      return { abort: true, result: { ok: false, status: 409, code: 'GENERATION_MISMATCH', error: 'Work order generation advanced; evidence task is stale.' } };
    }
    const currentHead = resolveWorkOrderHeadSha(latest);
    if (task.boundHeadSha && currentHead && task.boundHeadSha !== currentHead) {
      return { abort: true, status: 409, code: 'STALE_REVIEWED_SHA', error: 'Work order headSha drifted from read-only evidence task binding.' };
    }

    const completedTask = {
      ...task,
      status: 'completed',
      completedAt: nowIso,
      completedBy: normalizeActorId(actorId) || 'hub_autonomy',
      completedAdapterType: verifiedAdapter,
      ...(hostId ? { completedHostId: hostId } : {}),
      collectedRefs: normalizedRefs,
      ...(boundedPreview ? { previewDigest: sha256Hex(boundedPreview).slice(0, 24), previewLength: boundedPreview.length } : {}),
      consumesReworkBudget: false,
    };
    const compId = `comp_${crypto.randomBytes(6).toString('hex')}`;
    const compEntry = {
      compensationId: compId,
      idempotencyKey: normalizeSafeId(idempotencyKey) || `evcomp_${taskId}`,
      episodeId: state.firstHandling?.episodeId || taskId,
      kind: 'readonly_evidence_collected',
      status: 'succeeded',
      actor: normalizeActorId(actorId) || 'hub_autonomy',
      ...(hostId ? { hostId } : {}),
      adapterType: verifiedAdapter,
      generationKey: generation.generationKey,
      deliveryKey: generation.deliveryKey,
      attemptNumber: 1,
      executedAt: nowIso,
      consumesReworkBudget: false,
      evidenceRefs: normalizedRefs,
      summary: `Collected ${normalizedRefs.length} read-only evidence ref(s) without consuming rework budget.`,
    };
    const nextState = {
      ...state,
      state: 'resolved',
      blockerType: '',
      readonlyEvidenceTask: completedTask,
      dependencies: (state.dependencies || []).map((dep) => (
        dep.kind === 'evidence' && dep.ref === taskId ? { ...dep, status: 'satisfied' } : dep
      )),
      unblockAction: state.unblockAction ? { ...state.unblockAction, status: 'completed' } : null,
      actualCompensations: appendBounded(state.actualCompensations, compEntry, MAX_COMPENSATIONS),
      history: appendBounded(state.history, {
        event: 'readonly_evidence_task_completed',
        taskId,
        adapterType: verifiedAdapter,
        consumesReworkBudget: false,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
    return {
      patch: { blockedAsWork: nextState },
      result: {
        ok: true,
        status: 200,
        deduplicated: false,
        blockedAsWork: nextState,
        readonlyEvidenceTask: completedTask,
        compensation: compEntry,
      },
    };
  });

  if (!mutated.workOrder) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  return { ...mutated.result, workOrder: mutated.workOrder };
}

async function recordCriticVerdictToLedger({
  store,
  roomId,
  workOrderId,
  body = {},
  actor = {},
  env = process.env,
  nowMs = Date.now(),
}) {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, code: 'INVALID_BODY', error: 'Expected JSON object body.' };
  }
  // Never allow client-forged boundedPivot overrides in verdict payloads.
  if (Object.hasOwn(body, 'boundedPivot')) {
    return { ok: false, status: 400, code: 'FORGED_PIVOT_CLAIM', error: 'boundedPivot budget cannot be supplied or overridden by callers.' };
  }

  const [room, existing] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !existing) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }

  const nowIso = new Date(nowMs).toISOString();

  // 1. Fresh authority & revocation verification BEFORE counting or claiming.
  const member = actor.member || (room.memberId ? findMemberById(room.memberId, env) : null);
  if (!member || !canMemberAccessSession(member, room)) {
    return { ok: false, status: 403, code: 'AUTHORITY_REVOKED', error: 'Session authority is revoked or unavailable.' };
  }

  let verifiedAdapter = 'hub';
  let verifierSession = actor.verifierSession || null;
  const hostId = sanitizeId(actor.hostId || body.hostId || '');

  if (actor.source === 'host_token' || hostId) {
    const node = typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostId) : null;
    if (!node || node.enabled === false || !canMemberAccessAgentNode(member, hostId, node)) {
      return { ok: false, status: 403, code: 'AUTHORITY_REVOKED', error: 'Host authority is disabled or revoked.' };
    }
    verifiedAdapter = await resolveHostAdapterType(store, hostId, node);
    if (!verifiedAdapter) {
      return { ok: false, status: 403, code: 'UNSUPPORTED_HOST_ADAPTER', error: 'Host is not a registered DSH or Copilot adapter.' };
    }
    if (body.adapterType && body.adapterType !== verifiedAdapter) {
      return { ok: false, status: 403, code: 'ADAPTER_TYPE_MISMATCH', error: `Declared adapterType "${body.adapterType}" mismatches registered "${verifiedAdapter}".` };
    }
  }

  // Independent Critic verifier session check (anti-forgery).
  const verifierSessionId = sanitizeId(verifierSession?.sessionId || body.verifierSessionId || '');
  if (!verifierSession && verifierSessionId && typeof store.getSession === 'function') {
    verifierSession = await store.getSession(verifierSessionId);
  }
  const hasBoundIsolatedVerifier = Boolean(
    verifierSession
    && !verifierSession.archivedAt
    && verifierSession.sessionRole === VERIFIER_ROLE
    && verifierSession.targetWorkOrderRoomId === roomId
    && verifierSession.targetWorkOrderId === workOrderId
    && (!hostId || verifierSession.hostId === hostId)
    && (!existing.verifierHostId || verifierSession.hostId === existing.verifierHostId),
  );
  if (!hasBoundIsolatedVerifier) {
    return {
      ok: false,
      status: 403,
      code: 'FORGED_OR_NON_INDEPENDENT_CRITIC',
      error: 'Only an active, unarchived isolated independent Critic verifier session bound to this work order may record counted verdicts.',
    };
  }
  // Always verify the bound verifier host's live node authority even when Owner or verifier token calls.
  if (verifierSession.hostId && typeof store.getAgentNode === 'function') {
    const verifierNode = await store.getAgentNode(verifierSession.hostId);
    if (!verifierNode || verifierNode.enabled === false || !canMemberAccessAgentNode(member, verifierSession.hostId, verifierNode)) {
      return { ok: false, status: 403, code: 'AUTHORITY_REVOKED', error: 'Verifier host authority is disabled or revoked.' };
    }
    const resolvedVerifierAdapter = await resolveHostAdapterType(store, verifierSession.hostId, verifierNode);
    if (!resolvedVerifierAdapter) {
      return { ok: false, status: 403, code: 'UNSUPPORTED_HOST_ADAPTER', error: 'Verifier host is not a registered DSH or Copilot adapter.' };
    }
    if (body.adapterType && body.adapterType !== resolvedVerifierAdapter) {
      return { ok: false, status: 403, code: 'ADAPTER_TYPE_MISMATCH', error: `Declared adapterType "${body.adapterType}" mismatches registered "${resolvedVerifierAdapter}".` };
    }
    verifiedAdapter = resolvedVerifierAdapter;
  }

  // 2. Trusted root lineage verification.
  const lineage = await resolveTrustedBudgetLineage(store, existing, room);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, roomId, workOrderId, {
      reasonCode: lineage.reasonCode, detail: lineage.detail, actorId: actor.actorId || hostId || member.memberId, nowMs, room,
    });
    return {
      ok: false,
      status: 409,
      code: 'UNTRUSTED_LEDGER',
      error: `Cannot recover trusted budget ledger (${lineage.reasonCode}); holding in owned pending-audit state.`,
      workOrder: held,
      blockedAsWork: held?.blockedAsWork || null,
    };
  }

  const evidenceId = normalizeSafeId(body.evidenceId || body.receiptId || '');
  if (!evidenceId) {
    return { ok: false, status: 400, code: 'MISSING_EVIDENCE_ID', error: 'Provide a unique evidenceId/receiptId (4..96 safe chars).' };
  }

  const rawVerdict = String(body.verdict || '').trim().toLowerCase();
  if (['in_progress', 'pending', 'running', 'queued'].includes(rawVerdict)) {
    return {
      ok: false,
      status: 409,
      code: 'VERDICT_NOT_TERMINAL',
      error: `Non-terminal verdict "${rawVerdict}" cannot count toward rework or Bounded Pivot budget.`,
    };
  }
  if (!['verified', 'rejected', 'escalated', 'missing_evidence'].includes(rawVerdict)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_VERDICT',
      error: 'verdict must be verified, rejected, escalated, or missing_evidence.',
    };
  }

  const evidenceText = String(body.evidence || '').trim().slice(0, MAX_PREVIEW_CHARS);
  const evidenceRefs = normalizeCriticEvidenceRefs(body.evidenceRefs);
  const internalDesignReview = parseStructuredInternalDesignReview(body, evidenceText);
  const designId = normalizeDesignId(body.designId || internalDesignReview?.design || '');

  // Helper to persist rejected audit entry without mutating any budget counter.
  const persistRejectedAudit = async (status, code, error) => {
    const res = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
      const state = ensureBlockedAsWorkState(latest, lineage.root, room);
      const nextState = {
        ...state,
        rejectedCriticEvidence: appendBounded(state.rejectedCriticEvidence, {
          evidenceId,
          verdict: rawVerdict,
          designId,
          code,
          reason: normalizeText(error, 200),
          adapterType: verifiedAdapter,
          hostId: verifierSession.hostId || hostId || '',
          at: nowIso,
        }, MAX_REJECTED_CRITIC_ENTRIES),
        history: appendBounded(state.history, {
          event: 'critic_evidence_rejected',
          evidenceId,
          code,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
      return { patch: { blockedAsWork: nextState }, result: nextState };
    });
    return {
      ok: false,
      status,
      code,
      error,
      counted: false,
      workOrder: res.workOrder,
      blockedAsWork: res.result,
    };
  };

  // 3. Validate inactive / in-flight / generation / late / SHA / repo / DoD bindings.
  if (existing.stoppedAt || existing.status === 'stopped' || existing.supersededBy) {
    return persistRejectedAudit(409, 'WORK_ORDER_INACTIVE', 'Stopped or superseded work orders cannot accept verdicts.');
  }
  if (isWorkOrderDeliveryInFlight(existing) || ['running', 'queued', 'retrying'].includes(existing.status)) {
    return persistRejectedAudit(409, 'DELIVERY_IN_FLIGHT', 'Work order delivery is still in-flight; pending work cannot count toward budget.');
  }

  const expectedGen = resolveWorkOrderGeneration(existing);
  const submittedGen = isPlainObject(body.generation) ? body.generation : {};
  const submittedRunId = String(submittedGen.verificationRunId || body.verificationRunId || verifierSession.verificationRunId || '').trim();
  const submittedBatch = submittedGen.batchAttempt !== undefined ? Number(submittedGen.batchAttempt) : expectedGen.batchAttempt;
  const submittedDeliveryKey = String(submittedGen.deliveryKey || body.deliveryKey || expectedGen.deliveryKey).trim();

  const submittedRepo = normalizeRepo(body.repo || '');
  const submittedCriteriaDigest = String(body.criteriaDigest || '').trim();
  const expectedHeadSha = resolveWorkOrderHeadSha(existing);
  const reviewedSha = normalizeFullSha(body.reviewedSha || body.headSha || '');

  // Check idempotent retry / altered replay BEFORE active-run closure check so retries of a just-committed
  // evidenceId return deduplicated=true and tampered replays return REPLAYED_EVIDENCE_ID deterministically.
  const prePayloadDigest = canonicalHash({
    evidenceId,
    verdict: rawVerdict,
    designId,
    reviewedSha,
    criteriaDigest: submittedCriteriaDigest,
    repo: submittedRepo,
    generation: expectedGen,
    evidenceRefs,
    internalDesignReview,
  });
  const rootPriorReceipt = lineage.root?.blockedAsWork?.receiptIndex?.[evidenceId];
  if (rootPriorReceipt && rootPriorReceipt.kind === 'critic_verdict') {
    if (rootPriorReceipt.payloadDigest === prePayloadDigest) {
      return {
        ok: true,
        status: 200,
        deduplicated: true,
        counted: rootPriorReceipt.counted === true,
        effectiveVerdict: rootPriorReceipt.verdict || rawVerdict,
        boundedPivotClaimed: rootPriorReceipt.boundedPivotClaimed === true,
        verificationAttempts: lineage.cumulativeRejections,
        boundedPivot: lineage.boundedPivot,
        pivotDecision: lineage.root.blockedAsWork.pivotDecision || null,
        workOrder: existing,
        blockedAsWork: existing.blockedAsWork || lineage.root.blockedAsWork,
      };
    }
    return persistRejectedAudit(409, 'REPLAYED_EVIDENCE_ID', `evidenceId "${evidenceId}" was already recorded with a different payload.`);
  }

  if (!expectedGen.verificationRunId || !submittedRunId || submittedRunId !== expectedGen.verificationRunId
    || verifierSession.verificationRunId !== expectedGen.verificationRunId) {
    return persistRejectedAudit(409, 'LATE_OR_WRONG_GENERATION', `verificationRunId "${submittedRunId || 'missing'}" does not match active run "${expectedGen.verificationRunId || 'none'}".`);
  }
  if (!['preparing', 'verifying'].includes(existing.verificationStatus)) {
    return persistRejectedAudit(409, 'LATE_CRITIC_VERDICT', `Verification run "${expectedGen.verificationRunId}" is no longer active (status=${existing.verificationStatus || 'none'}).`);
  }
  if (existing.verificationLeaseUntil && Date.parse(existing.verificationLeaseUntil) <= nowMs) {
    return persistRejectedAudit(409, 'LATE_CRITIC_VERDICT', 'Critic verdict arrived after the verification run lease expired.');
  }
  if (submittedBatch !== expectedGen.batchAttempt || submittedDeliveryKey !== expectedGen.deliveryKey) {
    return persistRejectedAudit(409, 'GENERATION_MISMATCH', `Submitted generation (${submittedBatch}/${submittedDeliveryKey}) does not match active generation (${expectedGen.batchAttempt}/${expectedGen.deliveryKey}).`);
  }

  if (!submittedRepo || (lineage.repo && submittedRepo !== lineage.repo)) {
    return persistRejectedAudit(409, 'REPO_BINDING_MISMATCH', `Submitted repository "${body.repo || ''}" does not match bound repository "${lineage.repo}".`);
  }

  if (!submittedCriteriaDigest || submittedCriteriaDigest !== lineage.criteriaDigest) {
    return persistRejectedAudit(409, 'DOD_BINDING_MISMATCH', 'Submitted criteriaDigest (DoD) does not match the bound work-order DoD.');
  }

  if (!reviewedSha || !expectedHeadSha || reviewedSha !== expectedHeadSha) {
    return persistRejectedAudit(409, 'STALE_REVIEWED_SHA', `reviewedSha "${body.reviewedSha || ''}" does not match exact bound headSha "${expectedHeadSha || 'missing'}".`);
  }

  // 4. Missing evidence -> single bounded read-only evidence task, NEVER consumes rework budget!
  const parsedCriticEvidence = readCriticEvidence({ ...body, evidence: evidenceText });
  const explicitMissing = rawVerdict === 'missing_evidence'
    || body.evidenceComplete === false
    || (Array.isArray(body.missingEvidence) && body.missingEvidence.length > 0)
    || evidenceText.startsWith(`${MISSING_REVIEW_INPUTS_MARKER} `)
    || parsedCriticEvidence.missingEvidence.length > 0;

  const severityEval = evaluateCriticSeverity({
    verdict: rawVerdict === 'missing_evidence' ? 'rejected' : rawVerdict,
    evidence: evidenceText,
    severity: body.severity,
    findings: body.findings,
    workOrder: existing,
    missingInputsReported: explicitMissing,
  });

  const genuineMissingEvidence = explicitMissing
    && severityEval.blockingFindings.length === 0
    && extractStructuredBlockingFindings({ findings: body.findings, evidence: evidenceText }).length === 0;

  if (genuineMissingEvidence) {
    const missingArtifacts = normalizeArtifacts([
      ...(Array.isArray(body.missingEvidence) ? body.missingEvidence : []),
      ...parsedCriticEvidence.missingEvidence,
    ]);
    const claimed = await claimBlockedWorkOrder({
      store,
      roomId,
      workOrderId,
      blockerType: 'missing_evidence',
      reason: evidenceText || 'Critic reported missing required review evidence.',
      missingArtifacts: missingArtifacts.length > 0 ? missingArtifacts : ['diff', 'ci_checks'],
      hostId: verifierSession.hostId || hostId,
      adapterType: verifiedAdapter,
      actorId: actor.actorId || verifierSession.hostId || member.memberId,
      nowMs,
    });
    return {
      ...claimed,
      counted: false,
      verdict: 'missing_evidence',
      verificationAttempts: lineage.cumulativeRejections,
      boundedPivot: lineage.boundedPivot,
    };
  }

  if (rawVerdict === 'missing_evidence') {
    return persistRejectedAudit(
      409,
      'MISSING_EVIDENCE_MASKS_BLOCKING_DEFECT',
      'Cannot classify as missing_evidence when blocking P0/P1 defects or gate failures are present.',
    );
  }

  if (!severityEval.allowed) {
    return persistRejectedAudit(severityEval.status || 409, severityEval.code, severityEval.error);
  }

  // Anti-forgery: require at least one structured evidenceRef (prevents prose-only fabrication).
  if (evidenceRefs.length === 0) {
    return persistRejectedAudit(400, 'EVIDENCE_REFS_REQUIRED', 'Terminal Critic verdicts must include at least one structured evidenceRef.');
  }

  // Gate verdict='escalated' strictly through genuine L3 human boundary validation.
  let validatedEscalation = null;
  if (rawVerdict === 'escalated') {
    const l3Check = detectGenuineL3Boundary({
      workOrder: existing,
      rootOrder: lineage.root,
      blockerCategory: body.blockerCategory,
      checkedControlPlanes: body.checkedControlPlanes,
      whyNotSelfHealable: body.whyNotSelfHealable,
      internalConflict: body.internalConflict,
      internalDesignReview,
    });
    if (!l3Check.isL3) {
      return persistRejectedAudit(409, 'L3_BOUNDARY_NOT_MET', `Cannot escalate Critic verdict to human decision: ${l3Check.reason}`);
    }
    validatedEscalation = {
      blockerCategory: l3Check.blockerCategory,
      checkedControlPlanes: Array.isArray(body.checkedControlPlanes) ? body.checkedControlPlanes.slice(0, 8) : [],
      whyNotSelfHealable: normalizeText(body.whyNotSelfHealable || evidenceText, 400),
    };
  }

  const isCountedRejection = rawVerdict === 'rejected';
  const canonicalPayloadDigest = canonicalHash({
    evidenceId,
    verdict: rawVerdict,
    designId,
    reviewedSha,
    criteriaDigest: submittedCriteriaDigest,
    repo: submittedRepo,
    generation: expectedGen,
    evidenceRefs,
    internalDesignReview,
  });

  // 5. Atomic root budget claim (CAS on root work order first — guarantees single Bounded Pivot under concurrency, duplicates, restarts & continuations!).
  const rootRef = lineage.rootRef;
  const deadlineAt = new Date(nowMs + DEFAULT_TAKEOVER_DEADLINE_MS).toISOString();
  const nextCheckAt = new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString();
  const owner = defaultOwnerForWorkOrder(existing, room, 'super_master_lead_triage');
  const l3Owner = defaultOwnerForWorkOrder(existing, room, 'human_owner');

  const rootMutation = await store.mutateWorkOrder(rootRef.roomId, rootRef.workOrderId, (rootLatest) => {
    const rootIntegrity = verifyBlockedAsWorkIntegrity(rootLatest, rootLatest.roomId === roomId ? room : null);
    if (!rootIntegrity.trusted) {
      return { abort: true, result: { ok: false, status: 409, code: 'UNTRUSTED_LEDGER', error: rootIntegrity.detail } };
    }
    const rootState = ensureBlockedAsWorkState(rootLatest, rootLatest, rootLatest.roomId === roomId ? room : null);

    // Idempotent duplicate / replay detection on canonical root.
    const existingReceipt = rootState.receiptIndex?.[evidenceId];
    if (existingReceipt) {
      if (existingReceipt.payloadDigest === canonicalPayloadDigest) {
        return {
          abort: true,
          result: {
            ok: true,
            status: 200,
            deduplicated: true,
            counted: existingReceipt.counted === true,
            boundedPivotClaimed: existingReceipt.boundedPivotClaimed === true,
            rootState,
            verificationAttempts: rootState.cumulativeRejections,
            boundedPivot: rootState.boundedPivot,
            pivotDecision: rootState.pivotDecision,
          },
        };
      }
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'REPLAYED_EVIDENCE_ID',
          error: `evidenceId "${evidenceId}" was already recorded with a different payload.`,
        },
      };
    }

    // Prevent a second different evidenceId from double-counting the exact same verificationRunId + generationKey.
    const runReplayKey = `run:${roomId}:${workOrderId}:${expectedGen.generationKey}`;
    if (rootState.receiptIndex?.[runReplayKey]) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'DUPLICATE_RUN_VERDICT',
          error: `A terminal Critic verdict was already recorded for run "${expectedGen.verificationRunId}".`,
        },
      };
    }

    // Re-verify live CAS preconditions on same-order root to eliminate TOCTOU races.
    const isSameOrderCheck = rootLatest.roomId === roomId && rootLatest.workOrderId === workOrderId;
    if (isSameOrderCheck) {
      if (rootLatest.stoppedAt || rootLatest.status === 'stopped' || rootLatest.supersededBy) {
        return { abort: true, result: { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Work order became inactive.' } };
      }
      if (isWorkOrderDeliveryInFlight(rootLatest) || ['running', 'queued', 'retrying'].includes(rootLatest.status)) {
        return { abort: true, result: { ok: false, status: 409, code: 'DELIVERY_IN_FLIGHT', error: 'Work order delivery is in-flight.' } };
      }
      const liveGen = resolveWorkOrderGeneration(rootLatest);
      if (liveGen.generationKey !== expectedGen.generationKey || !['preparing', 'verifying'].includes(rootLatest.verificationStatus)) {
        return { abort: true, result: { ok: false, status: 409, code: 'LATE_OR_WRONG_GENERATION', error: 'Verification run changed or closed concurrently.' } };
      }
      if (resolveWorkOrderHeadSha(rootLatest) !== reviewedSha) {
        return { abort: true, result: { ok: false, status: 409, code: 'STALE_REVIEWED_SHA', error: 'Work order headSha changed concurrently.' } };
      }
    }

    const prevRejections = Math.max(
      Number(rootLatest.verificationAttempts || 0),
      Number(rootState.cumulativeRejections || 0),
    );
    const prevPivot = normalizeBoundedPivot(rootLatest.boundedPivot || rootState.boundedPivot);
    const nextDesignCounts = { ...(rootState.designRejectionCounts || {}) };
    const priorSameDesignCount = designId ? Number(nextDesignCounts[designId] || 0) : 0;
    const priorCountedIsolatedEntry = [...(rootState.criticLedger || [])]
      .reverse()
      .find((item) => item && item.counted === true && item.actor?.isolatedVerifier === true);
    const legacyPriorEntry = !priorCountedIsolatedEntry
      ? [...(rootLatest.verificationHistory || [])]
        .reverse()
        .find((item) => item && (item.verdict === 'rejected' || item.rawVerdict === 'rejected') && item.isolatedVerifier === true)
      : null;
    const immediatePriorDesignId = normalizeDesignId(
      priorCountedIsolatedEntry?.designId
      || priorCountedIsolatedEntry?.internalDesignReview?.design
      || legacyPriorEntry?.designId
      || legacyPriorEntry?.internalDesignReview?.design
      || '',
    );

    let nextRejections = prevRejections;
    let nextSameDesignCount = priorSameDesignCount;
    let boundedPivotClaimed = false;
    let nextPivot = prevPivot;
    let pivotDecision = rootState.pivotDecision;
    let circuitBreakerTripped = false;
    let effectiveVerdict = rawVerdict;

    if (isCountedRejection) {
      nextRejections = prevRejections + 1;
      if (designId) {
        nextSameDesignCount = priorSameDesignCount + 1;
        nextDesignCounts[designId] = nextSameDesignCount;
      }

      const isL3Restricted = hasActiveL3Boundary(existing, existing.blockedAsWork, rootLatest)
        || hasActiveL3Boundary(rootLatest, rootState);
      const consecutiveSameDesign = Boolean(designId && immediatePriorDesignId && immediatePriorDesignId === designId);
      const pivotEligible = Boolean(
        hasBoundIsolatedVerifier
        && designId
        && prevRejections === 1
        && nextRejections === MAX_VERIFICATION_REJECTIONS
        && nextSameDesignCount === 2
        && consecutiveSameDesign
        && prevPivot.count === 0
        && internalDesignReview
        && internalDesignReview.design === designId
        && !isL3Restricted,
      );

      if (pivotEligible) {
        boundedPivotClaimed = true;
        nextPivot = {
          count: 1,
          design: designId,
          alternative: internalDesignReview.alternative,
          boundary: internalDesignReview.boundary,
          at: nowIso,
          verificationRunId: expectedGen.verificationRunId,
          reviewedSha,
          criteriaDigest: submittedCriteriaDigest,
          repo: submittedRepo,
          generationKey: expectedGen.generationKey,
          roomId,
          workOrderId,
          adapterType: verifiedAdapter,
          evidenceId,
        };
        pivotDecision = {
          status: 'claimed',
          designId,
          reasonCode: 'BOUNDED_PIVOT_CLAIMED',
          reasonDetail: `Claimed unique lossless Bounded Pivot quota (1/1) for design "${designId}" after 2 ordered independent rejections.`,
          nextAction: {
            kind: 'dispatch_bounded_pivot_rework',
            owner,
            deadlineAt,
            nextCheckAt,
            readonly: false,
            requiresL3Approval: false,
            summary: `Implement lossless alternative architecture: ${normalizeText(internalDesignReview.alternative, 160)}`,
          },
          decidedAt: nowIso,
          verificationRunId: expectedGen.verificationRunId,
          reviewedSha,
        };
      } else {
        let reasonCode = 'FIRST_REJECTION_REWORK_REQUIRED';
        let reasonDetail = 'First matching independent rejection recorded; proceed with same-design rework.';
        if (prevPivot.count >= MAX_BOUNDED_PIVOTS || nextRejections > MAX_VERIFICATION_REJECTIONS) {
          reasonCode = 'PIVOT_BUDGET_EXHAUSTED';
          reasonDetail = 'Bounded Pivot quota is exhausted or past the 2-rejection circuit breaker; third or subsequent rejection receives zero new budget.';
        } else if (isL3Restricted) {
          reasonCode = 'L3_APPROVAL_REQUIRED';
          reasonDetail = 'Work order is under L3 / human approval restriction; cannot claim autonomous Bounded Pivot.';
        } else if (nextRejections >= MAX_VERIFICATION_REJECTIONS && !designId) {
          reasonCode = 'DESIGN_ID_REQUIRED';
          reasonDetail = 'Missing structured designId; cannot prove two matching rejections on the same design.';
        } else if (nextRejections >= MAX_VERIFICATION_REJECTIONS && (nextSameDesignCount < 2 || !consecutiveSameDesign)) {
          reasonCode = 'DESIGN_ID_MISMATCH';
          reasonDetail = `Rejections targeted different designs ("${designId}" vs prior "${immediatePriorDesignId || 'none'}"); need 2 consecutive matching rejections on same design.`;
        } else if (nextSameDesignCount >= 2 && !internalDesignReview) {
          reasonCode = 'LOSSLESS_ALTERNATIVE_UNAVAILABLE';
          reasonDetail = 'Missing valid internal_design_bottleneck review with concrete alternativeArchitecture and all 5 lossless invariants.';
        }

        if (nextRejections >= MAX_VERIFICATION_REJECTIONS) {
          circuitBreakerTripped = true;
          effectiveVerdict = isL3Restricted ? 'escalated' : 'needs_lead_triage';
        }
        pivotDecision = {
          status: (prevPivot.count >= MAX_BOUNDED_PIVOTS || nextRejections > MAX_VERIFICATION_REJECTIONS) ? 'exhausted' : 'denied',
          designId,
          reasonCode,
          reasonDetail,
          nextAction: buildPivotNextAction({
            reasonCode,
            nextTotalRejections: nextRejections,
            owner,
            l3Owner,
            deadlineAt,
            nextCheckAt,
          }),
          decidedAt: nowIso,
          verificationRunId: expectedGen.verificationRunId,
          reviewedSha,
        };
      }
    }

    const prevDigest = rootState.criticLedger.length > 0
      ? rootState.criticLedger[rootState.criticLedger.length - 1].entryDigest
      : rootState.chainAnchorDigest;
    const entry = {
      evidenceId,
      verdict: effectiveVerdict,
      rawVerdict,
      counted: isCountedRejection,
      rejectionOrdinal: isCountedRejection ? nextRejections : 0,
      designId,
      reviewedSha,
      criteriaDigest: submittedCriteriaDigest,
      repo: submittedRepo,
      generation: expectedGen,
      evidenceRefs,
      actor: {
        actorType: actor.source || 'host_token',
        memberId: member.memberId,
        hostId: verifierSession.hostId || hostId,
        adapterType: verifiedAdapter,
        verifierSessionId: verifierSession.sessionId,
        isolatedVerifier: true,
      },
      internalDesignReview,
      boundedPivotClaimed,
      recordedAt: nowIso,
      prevDigest,
    };
    entry.entryDigest = computeCriticEntryDigest(entry, prevDigest);

    let nextLedger = [...rootState.criticLedger, entry];
    let nextAnchor = rootState.chainAnchorDigest || 'genesis';
    if (nextLedger.length > MAX_CRITIC_LEDGER_ENTRIES) {
      const pruned = nextLedger.slice(0, nextLedger.length - MAX_CRITIC_LEDGER_ENTRIES);
      nextAnchor = pruned[pruned.length - 1].entryDigest;
      nextLedger = nextLedger.slice(nextLedger.length - MAX_CRITIC_LEDGER_ENTRIES);
    }

    const isHumanL3 = effectiveVerdict === 'escalated';
    let nextReceiptIndex = recordReceipt(rootState.receiptIndex, evidenceId, {
      kind: 'critic_verdict',
      sourceRoomId: roomId,
      sourceWorkOrderId: workOrderId,
      generationKey: expectedGen.generationKey,
      rawVerdict,
      payloadDigest: canonicalPayloadDigest,
      verdict: effectiveVerdict,
      effectiveVerdict,
      isHumanL3Escalation: isHumanL3,
      escalatedByCircuitBreaker: circuitBreakerTripped,
      nextAttempts: nextRejections,
      counted: isCountedRejection,
      rejectionOrdinal: entry.rejectionOrdinal,
      boundedPivotClaimed,
      claimRoomId: roomId,
      claimWorkOrderId: workOrderId,
      at: nowIso,
    });
    nextReceiptIndex = recordReceipt(nextReceiptIndex, runReplayKey, {
      kind: 'run_verdict_lock',
      sourceRoomId: roomId,
      sourceWorkOrderId: workOrderId,
      generationKey: expectedGen.generationKey,
      evidenceId,
      rawVerdict,
      payloadDigest: canonicalPayloadDigest,
      effectiveVerdict,
      isHumanL3Escalation: isHumanL3,
      escalatedByCircuitBreaker: circuitBreakerTripped,
      nextAttempts: nextRejections,
      boundedPivotClaimed,
      at: nowIso,
    });

    const isSameOrder = rootLatest.roomId === roomId && rootLatest.workOrderId === workOrderId;
    const propagateEscalationToRoot = !isSameOrder && effectiveVerdict === 'escalated';
    const nextState = {
      ...rootState,
      ...((isSameOrder || propagateEscalationToRoot) ? {
        state: effectiveVerdict === 'verified'
          ? 'resolved'
          : effectiveVerdict === 'escalated'
            ? 'awaiting_human_decision'
            : 'auto_claimed',
        blockerType: effectiveVerdict === 'verified'
          ? ''
          : effectiveVerdict === 'escalated'
            ? 'l3_human_decision'
            : (boundedPivotClaimed ? 'internal_design_bottleneck' : 'ordinary_blocked'),
        owner: effectiveVerdict === 'escalated' ? l3Owner : owner,
        deadlineAt: effectiveVerdict === 'verified' ? '' : deadlineAt,
        nextCheckAt: effectiveVerdict === 'verified' ? '' : nextCheckAt,
        unblockAction: effectiveVerdict === 'escalated'
          ? {
            kind: 'await_explicit_l3_approval',
            readonly: true,
            requiresL3Approval: true,
            summary: 'Await explicit Owner L3 approval before executing restricted action.',
            maxAttempts: 1,
            attempts: 0,
            status: 'pending_approval',
          }
          : (pivotDecision?.nextAction || rootState.unblockAction),
      } : {}),
      goalBinding: {
        ...rootState.goalBinding,
        boundHeadSha: reviewedSha,
      },
      cumulativeRejections: nextRejections,
      designRejectionCounts: nextDesignCounts,
      boundedPivot: nextPivot,
      pivotDecision,
      chainAnchorDigest: nextAnchor,
      criticLedgerTotalCount: Number(rootState.criticLedgerTotalCount || 0) + 1,
      criticLedger: nextLedger,
      receiptIndex: nextReceiptIndex,
      firstHandling: isSameOrder && isCountedRejection
        ? recordFirstHandlingOnce(rootState, {
          episodeId: `ep_critic_${expectedGen.generationKey}`,
          detectedAt: nowIso,
          handledAt: nowIso,
          handlerActor: verifierSession.hostId || member.memberId,
          adapterType: verifiedAdapter,
          hostId: verifierSession.hostId || hostId,
          blockerType: boundedPivotClaimed ? 'internal_design_bottleneck' : 'ordinary_blocked',
          initialActionKind: boundedPivotClaimed ? 'claim_bounded_pivot' : (circuitBreakerTripped ? 'circuit_breaker_triage' : 'schedule_rework'),
          note: pivotDecision?.reasonDetail || '',
        })
        : rootState.firstHandling,
      history: appendBounded(rootState.history, {
        event: boundedPivotClaimed ? 'bounded_pivot_claimed' : 'critic_verdict_recorded',
        evidenceId,
        verdict: effectiveVerdict,
        designId,
        counted: isCountedRejection,
        rejectionOrdinal: entry.rejectionOrdinal,
        adapterType: verifiedAdapter,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);

    const patch = {
      verificationAttempts: nextRejections,
      boundedPivot: nextPivot,
      blockedAsWork: nextState,
      ...(propagateEscalationToRoot ? {
        escalationTier: HUMAN_TIER,
        pendingHumanApproval: true,
        verificationAlertPending: true,
        ...(validatedEscalation ? { escalationMeta: validatedEscalation } : {}),
      } : {}),
      ...(isSameOrder ? {
        verificationStatus: effectiveVerdict,
        verifiedAt: nowIso,
        verificationEvidence: evidenceText.slice(0, 600),
        ...(effectiveVerdict === 'escalated' ? {
          escalationTier: HUMAN_TIER,
          pendingHumanApproval: true,
          verificationAlertPending: true,
          ...(validatedEscalation ? { escalationMeta: validatedEscalation } : {}),
        } : {}),
        verificationHistory: appendBounded(rootLatest.verificationHistory, {
          verdict: effectiveVerdict,
          ...(isCountedRejection ? { rawVerdict: 'rejected' } : {}),
          designId,
          reviewedSha,
          headSha: reviewedSha,
          criteriaDigest: submittedCriteriaDigest,
          generationKey: expectedGen.generationKey,
          evidenceRefs,
          evidence: evidenceText.slice(0, 600),
          attempt: nextRejections,
          verificationRunId: expectedGen.verificationRunId,
          isolatedVerifier: true,
          adapterType: verifiedAdapter,
          ...(internalDesignReview ? { internalDesignReview } : {}),
          ...(boundedPivotClaimed ? { boundedPivot: true } : {}),
          at: nowIso,
        }, 4),
      } : {}),
    };
    return {
      patch,
      result: {
        ok: true,
        status: 200,
        deduplicated: false,
        counted: isCountedRejection,
        effectiveVerdict,
        circuitBreakerTripped,
        boundedPivotClaimed,
        verificationAttempts: nextRejections,
        boundedPivot: nextPivot,
        pivotDecision,
        entry,
        rootState: nextState,
      },
    };
  });

  if (!rootMutation.workOrder) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Canonical root work order not found.' };
  }
  const res = rootMutation.result;
  if (!res || !res.ok) {
    if (res?.code === 'UNTRUSTED_LEDGER') {
      await enterUntrustedLedgerHold(store, roomId, workOrderId, {
        reasonCode: 'LEDGER_INTEGRITY_FAILED', detail: res.error, actorId: member.memberId, nowMs, room,
      });
    }
    return res || { ok: false, status: 500, code: 'LEDGER_MUTATION_FAILED', error: 'Failed to update root ledger.' };
  }

  // 6. If this is a continuation child, synchronize authoritative root state onto the child work order.
  if (rootRef.roomId !== roomId || rootRef.workOrderId !== workOrderId) {
    const childMutation = await store.mutateWorkOrder(roomId, workOrderId, (childLatest) => {
      const childState = ensureBlockedAsWorkState(childLatest, rootMutation.workOrder, room);
      const effectiveVerdict = res.effectiveVerdict || rawVerdict;
      const alreadySynced = Boolean(childState.receiptIndex?.[evidenceId]);
      const nextChildState = alreadySynced ? childState : {
        ...childState,
        state: effectiveVerdict === 'verified'
          ? 'resolved'
          : effectiveVerdict === 'escalated'
            ? 'awaiting_human_decision'
            : 'auto_claimed',
        blockerType: effectiveVerdict === 'verified'
          ? ''
          : effectiveVerdict === 'escalated'
            ? 'l3_human_decision'
            : (res.boundedPivotClaimed ? 'internal_design_bottleneck' : 'ordinary_blocked'),
        owner: effectiveVerdict === 'escalated' ? l3Owner : owner,
        deadlineAt: effectiveVerdict === 'verified' ? '' : deadlineAt,
        nextCheckAt: effectiveVerdict === 'verified' ? '' : nextCheckAt,
        goalBinding: {
          ...childState.goalBinding,
          rootRoomId: rootRef.roomId,
          rootWorkOrderId: rootRef.workOrderId,
          boundHeadSha: reviewedSha,
        },
        unblockAction: res.pivotDecision?.nextAction || childState.unblockAction,
        cumulativeRejections: res.rootState.cumulativeRejections,
        designRejectionCounts: structuredClone(res.rootState.designRejectionCounts),
        boundedPivot: structuredClone(res.rootState.boundedPivot),
        pivotDecision: structuredClone(res.pivotDecision),
        chainAnchorDigest: res.rootState.chainAnchorDigest,
        criticLedgerTotalCount: res.rootState.criticLedgerTotalCount,
        criticLedger: structuredClone(res.rootState.criticLedger),
        receiptIndex: recordReceipt(childState.receiptIndex, evidenceId, {
          kind: 'critic_verdict_synced',
          payloadDigest: canonicalPayloadDigest,
          counted: res.counted,
          boundedPivotClaimed: res.boundedPivotClaimed,
          at: nowIso,
        }),
        firstHandling: isCountedRejection
          ? recordFirstHandlingOnce(childState, {
            episodeId: `ep_critic_${expectedGen.generationKey}`,
            detectedAt: nowIso,
            handledAt: nowIso,
            handlerActor: verifierSession.hostId || member.memberId,
            adapterType: verifiedAdapter,
            hostId: verifierSession.hostId || hostId,
            blockerType: res.boundedPivotClaimed ? 'internal_design_bottleneck' : 'ordinary_blocked',
            initialActionKind: res.boundedPivotClaimed ? 'claim_bounded_pivot' : 'schedule_rework',
            note: res.pivotDecision?.reasonDetail || '',
          })
          : childState.firstHandling,
        history: appendBounded(childState.history, {
          event: res.boundedPivotClaimed ? 'bounded_pivot_claimed' : 'critic_verdict_recorded',
          evidenceId,
          verdict: effectiveVerdict,
          designId,
          counted: res.counted,
          adapterType: verifiedAdapter,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      nextChildState.ledgerDigest = computeBudgetLedgerDigest(nextChildState);
      return {
        patch: {
          verificationAttempts: res.rootState.cumulativeRejections,
          boundedPivot: res.rootState.boundedPivot,
          verificationStatus: effectiveVerdict,
          verifiedAt: nowIso,
          verificationEvidence: evidenceText.slice(0, 600),
          ...(effectiveVerdict === 'escalated' ? {
            escalationTier: HUMAN_TIER,
            pendingHumanApproval: true,
            verificationAlertPending: true,
            ...(validatedEscalation ? { escalationMeta: validatedEscalation } : {}),
          } : {}),
          blockedAsWork: nextChildState,
          ...(alreadySynced ? {} : {
            verificationHistory: appendBounded(childLatest.verificationHistory, {
              verdict: effectiveVerdict,
              ...(isCountedRejection ? { rawVerdict: 'rejected' } : {}),
              designId,
              reviewedSha,
              headSha: reviewedSha,
              criteriaDigest: submittedCriteriaDigest,
              generationKey: expectedGen.generationKey,
              evidenceRefs,
              evidence: evidenceText.slice(0, 600),
              attempt: res.rootState.cumulativeRejections,
              verificationRunId: expectedGen.verificationRunId,
              isolatedVerifier: true,
              adapterType: verifiedAdapter,
              ...(internalDesignReview ? { internalDesignReview } : {}),
              ...(res.boundedPivotClaimed ? { boundedPivot: true } : {}),
              at: nowIso,
            }, 4),
          }),
        },
        result: nextChildState,
      };
    });
    return {
      ...res,
      workOrder: childMutation.workOrder,
      rootWorkOrder: rootMutation.workOrder,
      blockedAsWork: childMutation.result,
    };
  }

  return {
    ...res,
    workOrder: rootMutation.workOrder,
    rootWorkOrder: rootMutation.workOrder,
    blockedAsWork: res.rootState,
  };
}

async function executeBlockedCompensation({
  store,
  roomId,
  workOrderId,
  kind = 'handoff_recovery_woken',
  idempotencyKey = '',
  summary = '',
  requiresL3Approval = false,
  actionExecutionMode = '',
  hostId = '',
  adapterType = '',
  evidenceRefs = [],
  actorId = 'hub_autonomy',
  executor = null,
  nowMs = Date.now(),
}) {
  const [room, existing] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !existing) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  if (existing.stoppedAt || existing.status === 'stopped' || existing.supersededBy) {
    return { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Stopped or superseded work orders cannot execute compensations.', executed: false };
  }
  const normalizedKind = normalizeText(kind || 'handoff_recovery_woken', 64) || 'handoff_recovery_woken';
  if (normalizedKind === 'readonly_evidence_collected') {
    return {
      ok: false,
      status: 400,
      code: 'USE_EVIDENCE_TASK_ENDPOINT',
      error: 'readonly_evidence_collected must be recorded via completeReadonlyEvidenceTask / /evidence-task against an open read-only task.',
      executed: false,
    };
  }

  const lineage = await resolveTrustedBudgetLineage(store, existing, room);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, roomId, workOrderId, {
      reasonCode: lineage.reasonCode, detail: lineage.detail, actorId, nowMs, room,
    });
    return {
      ok: false,
      status: 409,
      code: 'UNTRUSTED_LEDGER_SIDE_EFFECTS_SUSPENDED',
      error: `Untrusted ledger (${lineage.reasonCode}); side effects are suspended while held for audit.`,
      executed: false,
      workOrder: held,
      blockedAsWork: held?.blockedAsWork || null,
    };
  }

  let verifiedAdapter = 'hub';
  if (hostId) {
    verifiedAdapter = await resolveHostAdapterType(store, hostId);
    if (!verifiedAdapter) {
      return { ok: false, status: 403, code: 'UNSUPPORTED_HOST_ADAPTER', error: 'Host is not a registered DSH or Copilot adapter.' };
    }
    if (adapterType && adapterType !== verifiedAdapter) {
      return { ok: false, status: 403, code: 'ADAPTER_TYPE_MISMATCH', error: 'Adapter type mismatch.' };
    }
  } else if (adapterType && HOST_ADAPTER_TYPES.includes(adapterType)) {
    verifiedAdapter = adapterType;
  }

  const safeIdemKey = normalizeSafeId(idempotencyKey || '');
  if (!safeIdemKey) {
    return { ok: false, status: 400, code: 'MISSING_IDEMPOTENCY_KEY', error: 'Provide a valid idempotencyKey (4..96 safe chars).' };
  }

  const nowIso = new Date(nowMs).toISOString();
  const normalizedRefs = normalizeCriticEvidenceRefs(evidenceRefs);

  const preCheck = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (latest.stoppedAt || latest.status === 'stopped' || latest.supersededBy) {
      return { abort: true, result: { ok: false, status: 409, code: 'WORK_ORDER_INACTIVE', error: 'Work order became inactive.', executed: false } };
    }
    const state = ensureBlockedAsWorkState(latest, lineage.root, room);
    const generation = resolveWorkOrderGeneration(latest);
    const boundHeadSha = resolveWorkOrderHeadSha(latest);

    if (state.state === 'pending_ledger_audit' || state.sideEffectsSuspended) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'UNTRUSTED_LEDGER_SIDE_EFFECTS_SUSPENDED',
          error: 'Work order is held pending ledger audit; side effects cannot be replayed.',
          executed: false,
        },
      };
    }

    // Strict L3 & execution-scope gate BEFORE executing any side effect.
    // kind === 'l3_approved_action_executed' ALWAYS requires explicit valid Owner L3 approval.
    // Active L3 boundaries on EITHER latest OR canonical lineage.root are enforced identically.
    const needsL3 = Boolean(
      requiresL3Approval
      || normalizedKind === 'l3_approved_action_executed'
      || hasActiveL3Boundary(latest, state, lineage.root),
    );
    const l3ApprovedNow = needsL3
      ? isL3ApprovalValid(latest, state, { requiredHeadSha: boundHeadSha, actionKind: normalizedKind, nowMs })
      : false;
    if (needsL3 && !l3ApprovedNow) {
      const refreshedNextCheck = new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString();
      const heldState = {
        ...state,
        nextCheckAt: refreshedNextCheck,
        history: appendBounded(state.history, {
          event: 'l3_action_blocked_without_approval',
          kind: normalizedKind,
          actor: actorId,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      heldState.ledgerDigest = computeBudgetLedgerDigest(heldState);
      return {
        patch: { blockedAsWork: heldState },
        result: {
          ok: false,
          status: 403,
          code: 'L3_APPROVAL_REQUIRED',
          error: 'Missing explicit Owner L3 approval bound to current headSha; out-of-scope action blocked.',
          executed: false,
          blockedAsWork: heldState,
        },
      };
    }

    const baseMode = resolveWorkOrderExecutionMode(latest);
    if (actionExecutionMode && isExecutionModeEscalation(actionExecutionMode, baseMode)) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 403,
          code: 'SCOPE_ESCALATION_BLOCKED',
          error: `Action executionMode "${actionExecutionMode}" exceeds authorized scope "${baseMode}".`,
          executed: false,
        },
      };
    }
    const isReadonlyScope = Boolean(
      state.authorizationScope?.readonlyOnly === true
      || baseMode === 'readonly'
      || state.state === 'awaiting_readonly_evidence'
      || state.blockerType === 'missing_evidence',
    );
    const isReadonlyKind = READONLY_COMPENSATION_KINDS.has(normalizedKind);
    if (isReadonlyScope && !l3ApprovedNow) {
      if ((actionExecutionMode && actionExecutionMode !== 'readonly') || !isReadonlyKind) {
        return {
          abort: true,
          result: {
            ok: false,
            status: 403,
            code: 'READONLY_SCOPE_REQUIRED',
            error: `Current authorization scope permits read-only actions only; "${normalizedKind}" is blocked.`,
            executed: false,
          },
        };
      }
    }
    const allowedActions = Array.isArray(state.authorizationScope?.allowedActions)
      ? state.authorizationScope.allowedActions
      : [];
    if (allowedActions.length > 0 && !l3ApprovedNow) {
      const permitted = allowedActions.some((action) => ALLOWED_ACTION_TO_COMPENSATION_KINDS[action]?.has(normalizedKind));
      if (!permitted) {
        return {
          abort: true,
          result: {
            ok: false,
            status: 403,
            code: 'ACTION_OUT_OF_SCOPE',
            error: `Compensation kind "${normalizedKind}" is outside allowedActions (${allowedActions.join(', ')}).`,
            executed: false,
          },
        };
      }
    }

    // Idempotency dedup (preserves #49 dedup).
    if (state.receiptIndex?.[safeIdemKey] || state.actualCompensations.some((c) => c.idempotencyKey === safeIdemKey)) {
      return {
        abort: true,
        result: {
          ok: true,
          status: 200,
          executed: false,
          deduplicated: true,
          suppressedBy: 'idempotency_key',
          blockedAsWork: state,
        },
      };
    }

    // #49 cooldown check (30 minutes) and 3-retry budget for handoff/unblock compensations.
    // Only a genuinely L3-approved Owner execution bypasses #49 handoff retry cap.
    const countsAgainstHandoffCap = !(normalizedKind === 'l3_approved_action_executed' && l3ApprovedNow);
    const cooldown = readEffectiveHandoffCooldown(latest, state, nowMs);
    if (countsAgainstHandoffCap && cooldown.active) {
      return {
        abort: true,
        result: {
          ok: true,
          status: 200,
          executed: false,
          deduplicated: true,
          suppressedBy: 'cooldown_active',
          cooldownUntil: cooldown.cooldownUntil,
          blockedAsWork: state,
        },
      };
    }

    const effectiveCount = readEffectiveHandoffCompensationCount(latest, state);
    if (countsAgainstHandoffCap && (effectiveCount >= MAX_HANDOFF_COMPENSATIONS || latest.handoffRecovery?.exhaustedAt)) {
      return {
        abort: true,
        result: {
          ok: false,
          status: 409,
          code: 'HANDOFF_COMPENSATION_EXHAUSTED',
          error: `Compensation retry budget exhausted (${effectiveCount}/${MAX_HANDOFF_COMPENSATIONS}); preserving #49 cap.`,
          executed: false,
          blockedAsWork: state,
        },
      };
    }

    const nextAttempt = countsAgainstHandoffCap ? effectiveCount + 1 : effectiveCount;
    const nextCooldownMs = countsAgainstHandoffCap ? (nowMs + HANDOFF_COOLDOWN_MS) : 0;
    const nextCooldownUntil = nextCooldownMs ? new Date(nextCooldownMs).toISOString() : state.cooldownUntil;
    const compensationId = `comp_${crypto.randomBytes(6).toString('hex')}`;
    const compEntry = {
      compensationId,
      idempotencyKey: safeIdemKey,
      episodeId: state.firstHandling?.episodeId || `ep_${generation.generationKey}`,
      kind: normalizedKind,
      status: 'succeeded',
      actor: normalizeActorId(actorId) || 'hub_autonomy',
      ...(hostId ? { hostId } : {}),
      adapterType: verifiedAdapter,
      generationKey: generation.generationKey,
      deliveryKey: generation.deliveryKey,
      handoffDeliveryHash: handbackDelivery(latest).slice(0, 16),
      attemptNumber: nextAttempt,
      executedAt: nowIso,
      ...(nextCooldownUntil ? { cooldownUntil: nextCooldownUntil } : {}),
      ...(normalizedRefs.length ? { evidenceRefs: normalizedRefs } : {}),
      summary: normalizeText(summary || `Executed bounded compensation (${normalizedKind}).`, 220),
    };

    const nextState = {
      ...state,
      handoffCompensationCount: nextAttempt,
      cooldownUntil: nextCooldownUntil || state.cooldownUntil,
      actualCompensations: appendBounded(state.actualCompensations, compEntry, MAX_COMPENSATIONS),
      unblockAction: state.unblockAction
        ? {
          ...state.unblockAction,
          attempts: Number(state.unblockAction.attempts || 0) + 1,
          status: 'compensated',
          lastExecutedAt: nowIso,
          ...(nextCooldownUntil ? { cooldownUntil: nextCooldownUntil } : {}),
        }
        : null,
      receiptIndex: recordReceipt(state.receiptIndex, safeIdemKey, {
        kind: 'compensation',
        compensationId,
        at: nowIso,
      }),
      history: appendBounded(state.history, {
        event: 'compensation_executed',
        compensationId,
        kind: compEntry.kind,
        attemptNumber: nextAttempt,
        adapterType: verifiedAdapter,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);

    // Synchronize #49 handoffRecovery counter & cooldown so missedHandoffs shares the exact same 3-retry cap.
    const nextHandoffRecovery = countsAgainstHandoffCap
      ? {
        ...(isPlainObject(latest.handoffRecovery) ? latest.handoffRecovery : {}),
        count: nextAttempt,
        nextRetryAt: nextCooldownMs,
        ...(nextAttempt >= MAX_HANDOFF_COMPENSATIONS ? { exhaustedAt: nowIso } : {}),
      }
      : latest.handoffRecovery;

    return {
      patch: {
        blockedAsWork: nextState,
        ...(countsAgainstHandoffCap ? { handoffRecovery: nextHandoffRecovery } : {}),
      },
      result: {
        ok: true,
        status: 200,
        executed: true,
        deduplicated: false,
        compensation: compEntry,
        blockedAsWork: nextState,
      },
    };
  });

  if (!preCheck.workOrder) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  if (preCheck.result?.executed && typeof executor === 'function') {
    await executor({ workOrder: preCheck.workOrder, compensation: preCheck.result.compensation });
  }
  return { ...preCheck.result, workOrder: preCheck.workOrder };
}

async function recordExplicitL3Approval({
  store,
  roomId,
  workOrderId,
  approvedHeadSha = '',
  approvedActionKind = '*',
  approvalNote = '',
  ttlMs = 30 * 60 * 1000,
  approvedBy,
  nowMs = Date.now(),
}) {
  const [room, existing] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !existing) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  const lineage = await resolveTrustedBudgetLineage(store, existing, room);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, roomId, workOrderId, {
      reasonCode: lineage.reasonCode, detail: lineage.detail, actorId: approvedBy, nowMs, room,
    });
    return { ok: false, status: 409, code: 'UNTRUSTED_LEDGER', error: lineage.detail, workOrder: held };
  }

  const expectedHead = resolveWorkOrderHeadSha(existing);
  const boundSha = normalizeFullSha(approvedHeadSha || expectedHead);
  if (expectedHead && (!boundSha || boundSha !== expectedHead)) {
    return {
      ok: false,
      status: 409,
      code: 'STALE_APPROVAL_HEAD_SHA',
      error: `approvedHeadSha "${approvedHeadSha}" does not match current bound headSha "${expectedHead}".`,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const safeTtl = clampDurationMs(ttlMs, 30 * 60 * 1000, MIN_DEADLINE_MS, MAX_DEADLINE_MS);
  const approval = {
    approvalId: `l3app_${crypto.randomBytes(6).toString('hex')}`,
    approvedBy: normalizeActorId(approvedBy) || 'owner',
    approvedAt: nowIso,
    expiresAt: new Date(nowMs + safeTtl).toISOString(),
    ...(boundSha ? { approvedHeadSha: boundSha } : {}),
    approvedActionKind: normalizeText(approvedActionKind || '*', 64) || '*',
    ...(approvalNote ? { note: normalizeText(approvalNote, 240) } : {}),
  };

  const mutated = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    const state = ensureBlockedAsWorkState(latest, lineage.root, room);
    const nextState = {
      ...state,
      l3Approval: approval,
      authorizationScope: {
        ...(state.authorizationScope || {}),
        l3Approved: true,
        ...(boundSha ? { approvedHeadSha: boundSha } : {}),
      },
      dependencies: (state.dependencies || []).map((dep) => (
        dep.kind === 'l3_approval' ? { ...dep, status: 'satisfied' } : dep
      )),
      history: appendBounded(state.history, {
        event: 'l3_approval_recorded',
        approvalId: approval.approvalId,
        approvedBy: approval.approvedBy,
        ...(boundSha ? { approvedHeadSha: boundSha } : {}),
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    nextState.ledgerDigest = computeBudgetLedgerDigest(nextState);
    const isWildcardApproval = approval.approvedActionKind === '*';
    return {
      patch: {
        blockedAsWork: nextState,
        ...(isWildcardApproval ? {
          humanApprovedAt: nowIso,
          ...(boundSha ? { approvedHeadSha: boundSha } : {}),
          pendingHumanApproval: false,
        } : {}),
      },
      result: { ok: true, status: 200, approval, blockedAsWork: nextState },
    };
  });
  return { ...mutated.result, workOrder: mutated.workOrder };
}

async function inheritBlockedAsWorkContinuation({
  store,
  sourceRoomId,
  sourceWorkOrderId,
  targetRoomId,
  targetWorkOrderId,
  targetHostId = '',
  member,
  nodeMap = null,
  idempotencyKey = '',
  nowMs = Date.now(),
}) {
  const [sourceRoom, sourceOrder, targetRoom, targetOrder] = await Promise.all([
    store.getSession(sourceRoomId),
    store.getWorkOrder(sourceRoomId, sourceWorkOrderId),
    store.getSession(targetRoomId),
    store.getWorkOrder(targetRoomId, targetWorkOrderId),
  ]);
  if (!sourceRoom || !sourceOrder || !targetRoom || !targetOrder) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Source or target work order not found.' };
  }

  // 1. Source lineage must be completely trusted — never inherit from or reset a corrupted ledger.
  const lineage = await resolveTrustedBudgetLineage(store, sourceOrder, sourceRoom);
  if (!lineage.trusted) {
    const held = await enterUntrustedLedgerHold(store, sourceRoomId, sourceWorkOrderId, {
      reasonCode: lineage.reasonCode, detail: lineage.detail, actorId: member?.memberId || 'hub_autonomy', nowMs, room: sourceRoom,
    });
    return {
      ok: false,
      status: 409,
      code: 'UNTRUSTED_LEDGER',
      error: `Cannot inherit untrusted ledger (${lineage.reasonCode}); held in pending_ledger_audit without opening fresh budget.`,
      workOrder: held,
      blockedAsWork: held?.blockedAsWork || null,
    };
  }

  // Prevent self/ancestor cyclic handoffs, inactive targets, corrupted targets, or conflicting lineages.
  if (sameOrder(targetOrder, sourceOrder) || lineage.chain.some((ancestor) => sameOrder(ancestor, targetOrder))) {
    return {
      ok: false,
      status: 409,
      code: 'CONTINUATION_CYCLE_FORBIDDEN',
      error: 'Cannot hand off a work order to itself or one of its ancestors.',
    };
  }
  if (targetOrder.stoppedAt || targetOrder.status === 'stopped' || targetOrder.supersededBy) {
    return {
      ok: false,
      status: 409,
      code: 'TARGET_WORK_ORDER_INACTIVE',
      error: 'Target work order is stopped or superseded.',
    };
  }
  const targetIntegrity = verifyBlockedAsWorkIntegrity(targetOrder, targetRoom);
  if (!targetIntegrity.trusted) {
    return {
      ok: false,
      status: 409,
      code: 'UNTRUSTED_LEDGER',
      error: `Target work order ledger is untrusted (${targetIntegrity.reasonCode}).`,
    };
  }
  const hasConflictingTargetLineage = (candidate) => {
    if (candidate.continuationOf && !sameOrder(candidate.continuationOf, sourceOrder)) return true;
    if (candidate.pivotRoot && !sameOrder(candidate.pivotRoot, lineage.rootRef)) {
      // Production createWorkOrder initializes standalone orders with self-pointing pivotRoot.
      const isFreshStandaloneSelfRoot = sameOrder(candidate.pivotRoot, candidate)
        && !candidate.continuationOf
        && Number(candidate.verificationAttempts || 0) === 0
        && !Number(candidate.boundedPivot?.count || 0)
        && !(Array.isArray(candidate.blockedAsWork?.criticLedger) && candidate.blockedAsWork.criticLedger.length > 0);
      if (!isFreshStandaloneSelfRoot) return true;
    }
    return false;
  };
  if (hasConflictingTargetLineage(targetOrder)) {
    return {
      ok: false,
      status: 409,
      code: 'CONTINUATION_CONFLICTING_LINEAGE',
      error: 'Target work order already belongs to a different continuation lineage.',
    };
  }

  // 2. Verify ACL & host authorization via canonical workOrderContinuation gate.
  const effectiveNodeMap = nodeMap || new Map(
    (typeof store.listAgentNodes === 'function' ? await store.listAgentNodes() : [])
      .filter((n) => n?.agentId)
      .map((n) => [n.agentId, n]),
  );
  const resolvedTargetHostId = sanitizeId(targetHostId || (targetOrder.targetHostIds || [])[0] || Object.keys(targetOrder.nodes || {})[0] || '');
  const targetNode = effectiveNodeMap.get(resolvedTargetHostId);
  if (!resolvedTargetHostId || targetNode?.enabled === false) {
    return { ok: false, status: 403, code: 'TARGET_HOST_UNAUTHORIZED', error: 'Target host is unavailable or disabled.' };
  }
  const targetSessionSpec = {
    kind: 'direct',
    hostId: resolvedTargetHostId,
    workspaceId: targetOrder.configSnapshot?.nodes?.[resolvedTargetHostId]?.workspaceId
      || targetOrder.nodes?.[resolvedTargetHostId]?.workspaceId || '',
    workspacePath: targetOrder.configSnapshot?.nodes?.[resolvedTargetHostId]?.workspacePath
      || targetOrder.nodes?.[resolvedTargetHostId]?.workspacePath || '',
  };
  const aclAllowed = await canAccessContinuation(
    store,
    member,
    { roomId: sourceRoomId, workOrderId: sourceWorkOrderId },
    lineage.rootRef,
    targetSessionSpec,
    effectiveNodeMap,
    { roomId: targetRoomId, workOrderId: targetWorkOrderId },
  );
  if (!aclAllowed) {
    return { ok: false, status: 403, code: 'CONTINUATION_ACL_DENIED', error: 'Actor or original creator lacks ACL access for continuation handoff.' };
  }

  // 3. Verify strict Goal / Repo / DoD / ExecutionMode / Version inheritance invariants.
  const targetRepo = resolveWorkOrderRepo(targetOrder, targetRoom);
  if (lineage.repo && targetRepo !== lineage.repo) {
    return { ok: false, status: 409, code: 'CONTINUATION_REPO_MISMATCH', error: `Target repository "${targetRepo}" does not match original "${lineage.repo}".` };
  }
  const targetCriteriaDigest = computeCriteriaDigest(targetOrder.acceptanceCriteria);
  if (lineage.criteriaDigest && targetCriteriaDigest !== lineage.criteriaDigest) {
    return { ok: false, status: 409, code: 'CONTINUATION_DOD_MISMATCH', error: 'Target work order DoD does not match original work order acceptanceCriteria.' };
  }
  const sourceMode = resolveWorkOrderExecutionMode(lineage.root);
  const targetMode = resolveWorkOrderExecutionMode(targetOrder);
  if (isExecutionModeEscalation(targetMode, sourceMode)) {
    return { ok: false, status: 409, code: 'CONTINUATION_MODE_ESCALATION', error: `Target executionMode "${targetMode}" escalates above original "${sourceMode}".` };
  }
  const sourceHeadSha = resolveWorkOrderHeadSha(sourceOrder);
  const targetHeadSha = resolveWorkOrderHeadSha(targetOrder);
  if (sourceHeadSha && targetHeadSha && targetHeadSha !== sourceHeadSha) {
    return { ok: false, status: 409, code: 'CONTINUATION_SHA_MISMATCH', error: `Target boundHeadSha "${targetHeadSha}" does not match source "${sourceHeadSha}".` };
  }

  const targetAdapter = await resolveHostAdapterType(store, resolvedTargetHostId, targetNode) || 'hub';
  const sourceState = ensureBlockedAsWorkState(sourceOrder, lineage.root, sourceRoom);
  const rootState = ensureBlockedAsWorkState(lineage.root, lineage.root, sourceRoom);
  const nowIso = new Date(nowMs).toISOString();
  const safeIdemKey = normalizeSafeId(idempotencyKey || '') || `handoff_${sourceWorkOrderId}_${targetWorkOrderId}`;
  const inheritedRejections = Math.max(
    lineage.cumulativeRejections,
    Number(targetOrder.verificationAttempts || 0),
    Number(targetOrder.blockedAsWork?.cumulativeRejections || 0),
  );
  const inheritedPivot = lineage.boundedPivot.count > 0
    ? lineage.boundedPivot
    : normalizeBoundedPivot(targetOrder.boundedPivot);
  const inheritedHandoffCount = Math.max(
    readEffectiveHandoffCompensationCount(lineage.root, rootState),
    readEffectiveHandoffCompensationCount(sourceOrder, sourceState),
  );
  const inheritedCooldown = readEffectiveHandoffCooldown(sourceOrder, sourceState, nowMs).cooldownUntil
    || readEffectiveHandoffCooldown(lineage.root, rootState, nowMs).cooldownUntil;

  const mutated = await store.mutateWorkOrder(targetRoomId, targetWorkOrderId, (latest) => {
    const existingTargetState = isPlainObject(latest.blockedAsWork) ? latest.blockedAsWork : null;
    if (existingTargetState?.receiptIndex?.[safeIdemKey]) {
      return { abort: true, result: { ok: true, status: 200, deduplicated: true, blockedAsWork: existingTargetState } };
    }
    if (latest.stoppedAt || latest.status === 'stopped' || latest.supersededBy) {
      return { abort: true, result: { ok: false, status: 409, code: 'TARGET_WORK_ORDER_INACTIVE', error: 'Target work order became stopped or superseded.' } };
    }
    const liveIntegrity = verifyBlockedAsWorkIntegrity(latest, targetRoom);
    if (!liveIntegrity.trusted) {
      return { abort: true, result: { ok: false, status: 409, code: 'UNTRUSTED_LEDGER', error: `Target work order ledger is untrusted (${liveIntegrity.reasonCode}).` } };
    }
    if (hasConflictingTargetLineage(latest)) {
      return { abort: true, result: { ok: false, status: 409, code: 'CONTINUATION_CONFLICTING_LINEAGE', error: 'Target work order concurrently joined a different lineage.' } };
    }
    const inheritedL3Risk = String(lineage.root.riskTier || '').toUpperCase() === 'L3'
      || String(sourceOrder.riskTier || '').toUpperCase() === 'L3'
      || String(latest.riskTier || '').toUpperCase() === 'L3';
    const inheritedPendingL3 = hasActiveHumanDecisionGate(sourceOrder, sourceState, lineage.root);
    const inheritedEscalationMeta = sourceOrder.escalationMeta || lineage.root.escalationMeta || null;
    const inheritedState = {
      schemaVersion: BLOCKED_AS_WORK_SCHEMA_VERSION,
      state: inheritedPendingL3
        ? 'awaiting_human_decision'
        : (sourceState.state === 'clear' ? 'auto_claimed' : sourceState.state),
      blockerType: inheritedPendingL3
        ? 'l3_human_decision'
        : (sourceState.blockerType || 'ordinary_blocked'),
      owner: inheritedPendingL3
        ? (sourceState.owner || defaultOwnerForWorkOrder(latest, targetRoom, 'human_owner'))
        : (sourceState.owner || defaultOwnerForWorkOrder(latest, targetRoom, 'super_master_lead_triage')),
      deadlineAt: sourceState.deadlineAt || new Date(nowMs + DEFAULT_TAKEOVER_DEADLINE_MS).toISOString(),
      nextCheckAt: sourceState.nextCheckAt || new Date(nowMs + DEFAULT_RECHECK_INTERVAL_MS).toISOString(),
      goalBinding: {
        rootRoomId: lineage.rootRef.roomId,
        rootWorkOrderId: lineage.rootRef.workOrderId,
        roomId: targetRoomId,
        workOrderId: targetWorkOrderId,
        repo: lineage.repo,
        criteriaDigest: lineage.criteriaDigest,
        executionMode: targetMode,
        ...(sourceHeadSha ? { boundHeadSha: sourceHeadSha } : {}),
      },
      dependencies: structuredClone(sourceState.dependencies || []),
      authorizationScope: {
        executionMode: targetMode,
        repo: lineage.repo,
        allowedHostIds: Array.isArray(latest.targetHostIds) && latest.targetHostIds.length > 0
          ? [...latest.targetHostIds]
          : [resolvedTargetHostId],
        readonlyOnly: targetMode === 'readonly' || sourceState.authorizationScope?.readonlyOnly === true,
        allowedActions: inheritedPendingL3
          ? ['await_explicit_l3_approval']
          : (Array.isArray(sourceState.authorizationScope?.allowedActions)
            ? [...sourceState.authorizationScope.allowedActions]
            : ['lead_triage_recovery', 'bounded_rework']),
        l3Approved: false,
      },
      unblockAction: inheritedPendingL3
        ? {
          kind: 'await_explicit_l3_approval',
          readonly: true,
          requiresL3Approval: true,
          summary: 'Inherited active human decision boundary; await explicit Owner L3 approval.',
          maxAttempts: 1,
          attempts: 0,
          status: 'pending_approval',
        }
        : (sourceState.unblockAction ? structuredClone(sourceState.unblockAction) : null),
      readonlyEvidenceTask: null,
      internalConflicts: structuredClone(sourceState.internalConflicts || { observedCount: 0, takeoverCount: 0, records: [] }),
      // Preserve original firstHandling immutably; record the handoff separately in actualCompensations.
      firstHandling: sourceState.firstHandling ? structuredClone(sourceState.firstHandling) : null,
      actualCompensations: appendBounded(sourceState.actualCompensations || [], {
        compensationId: `comp_${crypto.randomBytes(6).toString('hex')}`,
        idempotencyKey: safeIdemKey,
        episodeId: sourceState.firstHandling?.episodeId || `ep_handoff_${sourceWorkOrderId}`,
        kind: 'continuation_handoff_inherited',
        status: 'succeeded',
        actor: member?.memberId || 'hub_owner',
        hostId: resolvedTargetHostId,
        adapterType: targetAdapter,
        generationKey: resolveWorkOrderGeneration(latest).generationKey,
        deliveryKey: resolveWorkOrderGeneration(latest).deliveryKey,
        attemptNumber: inheritedHandoffCount,
        executedAt: nowIso,
        ...(inheritedCooldown ? { cooldownUntil: inheritedCooldown } : {}),
        summary: `Inherited goal, repo, ACL, DoD, headSha, and cumulative budget from ${sourceRoomId}/${sourceWorkOrderId} onto ${targetAdapter}.`,
      }, MAX_COMPENSATIONS),
      handoffCompensationCount: inheritedHandoffCount,
      cooldownUntil: inheritedCooldown,
      cumulativeRejections: inheritedRejections,
      designRejectionCounts: structuredClone(rootState.designRejectionCounts || sourceState.designRejectionCounts || {}),
      boundedPivot: inheritedPivot,
      pivotDecision: rootState.pivotDecision ? structuredClone(rootState.pivotDecision) : null,
      chainAnchorDigest: rootState.chainAnchorDigest || 'genesis',
      criticLedgerTotalCount: Number(rootState.criticLedgerTotalCount || 0),
      criticLedger: structuredClone(rootState.criticLedger || []),
      rejectedCriticEvidence: structuredClone(rootState.rejectedCriticEvidence || []),
      receiptIndex: recordReceipt(rootState.receiptIndex || {}, safeIdemKey, {
        kind: 'continuation_handoff',
        fromRoomId: sourceRoomId,
        fromWorkOrderId: sourceWorkOrderId,
        at: nowIso,
      }),
      l3Approval: null,
      sideEffectsSuspended: false,
      history: appendBounded(sourceState.history || [], {
        event: 'continuation_inherited',
        from: `${sourceRoomId}/${sourceWorkOrderId}`,
        root: `${lineage.rootRef.roomId}/${lineage.rootRef.workOrderId}`,
        targetAdapter,
        cumulativeRejections: inheritedRejections,
        boundedPivotCount: inheritedPivot.count,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    inheritedState.ledgerDigest = computeBudgetLedgerDigest(inheritedState);

    return {
      patch: {
        continuationOf: { roomId: sourceRoomId, workOrderId: sourceWorkOrderId },
        pivotRoot: lineage.rootRef,
        verificationAttempts: inheritedRejections,
        boundedPivot: inheritedPivot,
        ...(inheritedL3Risk ? { riskTier: 'L3' } : {}),
        ...(inheritedPendingL3 ? {
          pendingHumanApproval: true,
          escalationTier: HUMAN_TIER,
          ...(inheritedEscalationMeta ? { escalationMeta: structuredClone(inheritedEscalationMeta) } : {}),
        } : {}),
        ...(sourceHeadSha && !latest.headSha ? { headSha: sourceHeadSha } : {}),
        blockedAsWork: inheritedState,
      },
      result: { ok: true, status: 200, deduplicated: false, blockedAsWork: inheritedState },
    };
  });

  if (!mutated.workOrder) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Target work order not found.' };
  return { ...mutated.result, workOrder: mutated.workOrder };
}

async function evaluateBlockedAsWork({ store, roomId, workOrderId, nowMs = Date.now() }) {
  const [room, workOrder] = await Promise.all([
    store.getSession(roomId),
    store.getWorkOrder(roomId, workOrderId),
  ]);
  if (!room || !workOrder) {
    return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
  }
  const lineage = await resolveTrustedBudgetLineage(store, workOrder, room);
  const state = ensureBlockedAsWorkState(workOrder, lineage.trusted ? lineage.root : workOrder, room);
  const cooldown = readEffectiveHandoffCooldown(workOrder, state, nowMs);
  const deadlineMs = Date.parse(state.deadlineAt || '');
  return {
    ok: true,
    status: 200,
    evaluation: {
      schemaVersion: BLOCKED_AS_WORK_SCHEMA_VERSION,
      roomId,
      workOrderId,
      state: lineage.trusted ? state.state : 'pending_ledger_audit',
      blockerType: lineage.trusted ? state.blockerType : 'untrusted_ledger_hold',
      owner: state.owner || defaultOwnerForWorkOrder(workOrder, room, 'human_owner'),
      deadlineAt: state.deadlineAt || '',
      nextCheckAt: state.nextCheckAt || '',
      isOverdue: Number.isFinite(deadlineMs) && deadlineMs <= nowMs,
      sideEffectsSuspended: !lineage.trusted || state.sideEffectsSuspended === true,
      dependencies: state.dependencies || [],
      authorizationScope: state.authorizationScope || null,
      unblockAction: state.unblockAction || null,
      readonlyEvidenceTask: state.readonlyEvidenceTask || null,
      internalConflicts: state.internalConflicts || { observedCount: 0, takeoverCount: 0, records: [] },
      firstHandling: state.firstHandling || null,
      actualCompensations: state.actualCompensations || [],
      budget: {
        verificationAttempts: lineage.trusted ? lineage.cumulativeRejections : Number(state.cumulativeRejections || 0),
        maxVerificationRejections: MAX_VERIFICATION_REJECTIONS,
        designRejectionCounts: state.designRejectionCounts || {},
        boundedPivot: lineage.trusted ? lineage.boundedPivot : normalizeBoundedPivot(state.boundedPivot),
        maxBoundedPivots: MAX_BOUNDED_PIVOTS,
        pivotDecision: state.pivotDecision || null,
        handoffCompensationCount: readEffectiveHandoffCompensationCount(workOrder, state),
        maxHandoffCompensations: MAX_HANDOFF_COMPENSATIONS,
        cooldownActive: cooldown.active,
        cooldownUntil: cooldown.cooldownUntil,
      },
      criticLedger: state.criticLedger || [],
      rejectedCriticEvidence: state.rejectedCriticEvidence || [],
      lineage: lineage.trusted
        ? {
          trusted: true,
          rootRef: lineage.rootRef,
          isContinuation: lineage.isContinuation,
          repo: lineage.repo,
          criteriaDigest: lineage.criteriaDigest,
          boundHeadSha: resolveWorkOrderHeadSha(workOrder),
        }
        : {
          trusted: false,
          reasonCode: lineage.reasonCode,
          detail: lineage.detail,
        },
    },
  };
}

// ---------------------------------------------------------------------------
// Authenticated Azure Functions HTTP Handlers
// ---------------------------------------------------------------------------

function readRouteParams(req) {
  const roomId = String(req?.params?.roomId || '').trim();
  const workOrderId = String(req?.params?.workOrderId || '').trim();
  if (!validStrictId(roomId) || !validStrictId(workOrderId)) return null;
  return { roomId, workOrderId };
}

function authenticateOwner(req, env) {
  const member = authenticateMemberRequest(req, env);
  if (!member) return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' };
  if (member.role !== ROLES.OWNER) return { ok: false, status: 403, code: 'OWNER_REQUIRED', error: 'Hub Owner role is required.' };
  return { ok: true, source: 'owner', actorId: member.memberId, member };
}

async function authenticateOwnerOrBoundHost(req, store, env, { roomId, workOrderId, allowVerifierHeader = false } = {}) {
  const hostToken = getHeader(req, 'x-hub-host-token');
  if (hostToken) {
    const hostAuth = await authenticateHostRequestAsync(req, store, env);
    const storedNode = hostAuth && typeof store.getAgentNode === 'function'
      ? (hostAuth.agentNode || await store.getAgentNode(hostAuth.hostId))
      : null;
    if (!hostAuth || storedNode?.enabled === false) {
      return { ok: false, status: 403, code: 'HOST_AUTH_REQUIRED', error: 'Authenticated enabled host credentials required.' };
    }
    const [room, order] = await Promise.all([
      store.getSession(roomId),
      store.getWorkOrder(roomId, workOrderId),
    ]);
    if (!room || !order) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order not found.' };
    const member = findMemberById(order.createdBy?.memberId || room.memberId || '', env);
    if (!member || !canMemberAccessSession(member, room) || !canMemberAccessAgentNode(member, hostAuth.hostId, storedNode)) {
      return { ok: false, status: 403, code: 'AUTHORITY_REVOKED', error: 'Host is not authorized for this work order.' };
    }
    const boundHosts = new Set([
      ...(order.targetHostIds || []),
      ...Object.keys(order.nodes || {}),
      order.targetHostId,
      order.verifierHostId,
      order.blockedAsWork?.readonlyEvidenceTask?.assignedHostId,
    ].filter(Boolean));
    if (!boundHosts.has(hostAuth.hostId)) {
      return { ok: false, status: 403, code: 'HOST_NOT_BOUND', error: `Host "${hostAuth.hostId}" is not bound to this work order.` };
    }
    return {
      ok: true,
      source: 'host_token',
      actorId: hostAuth.hostId,
      hostId: hostAuth.hostId,
      member,
      agentNode: storedNode,
    };
  }

  if (allowVerifierHeader) {
    const verifierSecret = String(env?.HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN || '').trim();
    const provided = getHeader(req, 'x-hub-verifier-token').trim();
    if (verifierSecret && provided && verifySecret(provided, verifierSecret)) {
      const room = await store.getSession(roomId);
      const member = room?.memberId ? findMemberById(room.memberId, env) : null;
      if (!room || !member) return { ok: false, status: 404, code: 'WORK_ORDER_NOT_FOUND', error: 'Work order room not found.' };
      return { ok: true, source: 'verifier_token', actorId: 'independent_verifier', member };
    }
  }

  return authenticateOwner(req, env);
}

async function handleGetBlockedAsWork(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const res = await evaluateBlockedAsWork({ store, ...params, nowMs: now() });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, { ok: true, evaluation: res.evaluation });
}

async function handleBlockedTakeover(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await claimBlockedWorkOrder({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    blockerType: body.blockerType,
    reason: body.reason,
    detectedAt: body.detectedAt,
    owner: body.owner,
    deadlineMs: body.deadlineMs,
    nextCheckMs: body.nextCheckMs,
    dependencies: body.dependencies,
    blockerCategory: body.blockerCategory,
    checkedControlPlanes: body.checkedControlPlanes,
    whyNotSelfHealable: body.whyNotSelfHealable,
    missingArtifacts: body.missingArtifacts,
    internalConflict: body.internalConflict,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    idempotencyKey: body.idempotencyKey,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        state: res.blockedAsWork.state,
        blockerType: res.blockedAsWork.blockerType,
        owner: res.blockedAsWork.owner,
        deadlineAt: res.blockedAsWork.deadlineAt,
        nextCheckAt: res.blockedAsWork.nextCheckAt,
        ...(res.readonlyEvidenceTask ? { readonlyEvidenceTaskId: res.readonlyEvidenceTask.taskId } : {}),
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    ...(res.downgradedFromHuman ? { downgradedFromHuman: true } : {}),
    blockedAsWork: res.blockedAsWork,
    ...(res.readonlyEvidenceTask ? { readonlyEvidenceTask: res.readonlyEvidenceTask } : {}),
  });
}

async function handleCompleteEvidenceTask(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await completeReadonlyEvidenceTask({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    taskId: String(body.taskId || '').trim(),
    evidenceRefs: body.evidenceRefs,
    redactedPreview: body.redactedPreview,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    idempotencyKey: body.idempotencyKey,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        taskId: res.readonlyEvidenceTask.taskId,
        status: res.readonlyEvidenceTask.status,
        consumesReworkBudget: false,
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    readonlyEvidenceTask: res.readonlyEvidenceTask,
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleRecordCriticVerdict(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, { ...params, allowVerifierHeader: true });
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await recordCriticVerdictToLedger({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    body,
    actor: auth,
    env,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error, { counted: false });
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      deduplicated: res.deduplicated === true,
      ack: {
        counted: res.counted === true,
        verdict: res.effectiveVerdict || res.verdict,
        verificationAttempts: res.verificationAttempts,
        boundedPivotClaimed: res.boundedPivotClaimed === true,
        pivotReasonCode: res.pivotDecision?.reasonCode || '',
      },
    });
  }
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    counted: res.counted === true,
    verdict: res.effectiveVerdict || res.verdict,
    circuitBreakerTripped: res.circuitBreakerTripped === true,
    boundedPivotClaimed: res.boundedPivotClaimed === true,
    verificationAttempts: res.verificationAttempts,
    boundedPivot: res.boundedPivot,
    pivotDecision: res.pivotDecision || null,
    ...(res.readonlyEvidenceTask ? { readonlyEvidenceTask: res.readonlyEvidenceTask } : {}),
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleExecuteCompensation(req, { store, env = process.env, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const auth = await authenticateOwnerOrBoundHost(req, store, env, params);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  const res = await executeBlockedCompensation({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    kind: body.kind,
    idempotencyKey: body.idempotencyKey,
    summary: body.summary,
    requiresL3Approval: body.requiresL3Approval === true,
    actionExecutionMode: body.actionExecutionMode,
    hostId: auth.source === 'host_token' ? auth.hostId : body.hostId,
    adapterType: body.adapterType,
    evidenceRefs: body.evidenceRefs,
    actorId: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error, { executed: false });
  if (auth.source === 'host_token') {
    return reply(200, {
      ok: true,
      executed: res.executed === true,
      deduplicated: res.deduplicated === true,
      ...(res.suppressedBy ? { suppressedBy: res.suppressedBy } : {}),
      ...(res.cooldownUntil ? { cooldownUntil: res.cooldownUntil } : {}),
    });
  }
  return reply(200, {
    ok: true,
    executed: res.executed === true,
    deduplicated: res.deduplicated === true,
    ...(res.suppressedBy ? { suppressedBy: res.suppressedBy } : {}),
    ...(res.cooldownUntil ? { cooldownUntil: res.cooldownUntil } : {}),
    ...(res.compensation ? { compensation: res.compensation } : {}),
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleHandoffContinuation(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');
  const targetRoomId = String(body.targetRoomId || params.roomId).trim();
  const targetWorkOrderId = String(body.targetWorkOrderId || '').trim();
  if (!validStrictId(targetRoomId) || !validStrictId(targetWorkOrderId)) {
    return errorReply(400, 'INVALID_TARGET_WORK_ORDER', 'Valid targetRoomId and targetWorkOrderId are required.');
  }

  store ||= getStore(env);
  const res = await inheritBlockedAsWorkContinuation({
    store,
    sourceRoomId: params.roomId,
    sourceWorkOrderId: params.workOrderId,
    targetRoomId,
    targetWorkOrderId,
    targetHostId: body.targetHostId,
    member: auth.member,
    idempotencyKey: body.idempotencyKey,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, {
    ok: true,
    deduplicated: res.deduplicated === true,
    blockedAsWork: res.blockedAsWork,
  });
}

async function handleRecordL3Approval(req, { store, env = process.env, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');

  store ||= getStore(env);
  const res = await recordExplicitL3Approval({
    store,
    roomId: params.roomId,
    workOrderId: params.workOrderId,
    approvedHeadSha: body.approvedHeadSha,
    approvedActionKind: body.approvedActionKind,
    approvalNote: body.note,
    ttlMs: body.ttlMs,
    approvedBy: auth.actorId,
    nowMs: now(),
  });
  if (!res.ok) return errorReply(res.status, res.code, res.error);
  return reply(200, {
    ok: true,
    approval: res.approval,
    blockedAsWork: res.blockedAsWork,
  });
}

module.exports = {
  BLOCKED_AS_WORK_SCHEMA_VERSION,
  BLOCKER_TYPES,
  BLOCKED_STATES,
  HOST_ADAPTER_TYPES,
  GENUINE_L3_BOUNDARIES,
  LOSSLESS_BOUNDARY_INVARIANTS,
  MAX_VERIFICATION_REJECTIONS,
  MAX_BOUNDED_PIVOTS,
  HANDOFF_COOLDOWN_MS,
  MAX_HANDOFF_COMPENSATIONS,
  DEFAULT_TAKEOVER_DEADLINE_MS,
  DEFAULT_RECHECK_INTERVAL_MS,
  DEFAULT_EVIDENCE_TASK_TTL_MS,
  canonicalJson,
  canonicalHash,
  computeCriticEntryDigest,
  computeBudgetLedgerDigest,
  ensureBlockedAsWorkState,
  verifyBlockedAsWorkIntegrity,
  resolveTrustedBudgetLineage,
  resolveWorkOrderGeneration,
  hasActiveHumanDecisionGate,
  hasActiveL3Boundary,
  isContinuationPivotCandidate,
  buildUntrustedLedgerHoldPatch,
  enterUntrustedLedgerHold,
  buildSyncFromHandleVerifyPatch,
  syncContinuationRootFromHandleVerify,
  buildReworkFailureTakeoverPatch,
  claimBlockedWorkOrder,
  completeReadonlyEvidenceTask,
  recordCriticVerdictToLedger,
  executeBlockedCompensation,
  recordExplicitL3Approval,
  inheritBlockedAsWorkContinuation,
  evaluateBlockedAsWork,
  handleGetBlockedAsWork,
  handleBlockedTakeover,
  handleCompleteEvidenceTask,
  handleRecordCriticVerdict,
  handleExecuteCompensation,
  handleHandoffContinuation,
  handleRecordL3Approval,
};
