'use strict';

const { sha256Hex } = require('../auth');
const { computeCriteriaDigest } = require('../criticAcceptance');
const { normalizeRepo } = require('../githubAuth');
const { evaluateHumanBoundaryGate, HUMAN_TIER } = require('../humanBoundaryGate');
const { sanitizeId } = require('../protocol');
const { MAX_VERIFICATION_REJECTIONS, canUseBoundedPivot } = require('../superMaster');
const { sameOrder } = require('../workOrderContinuation');
const { deliveryAppends, isExecutionModeEscalation } = require('../workOrders');

const BLOCKED_AS_WORK_SCHEMA_VERSION = 1;
const MAX_BOUNDED_PIVOTS = 1;
const HANDOFF_COOLDOWN_MS = 30 * 60 * 1000; // Preserves #49 30-minute cooldown (2 * 15m)
const MAX_HANDOFF_COMPENSATIONS = 3; // Preserves #49 3-retry budget
const DEFAULT_TAKEOVER_DEADLINE_MS = 15 * 60 * 1000;
const DEFAULT_RECHECK_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_EVIDENCE_TASK_TTL_MS = 10 * 60 * 1000;
const MAX_LINEAGE_DEPTH = 16;
const MAX_DEPENDENCIES = 12;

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

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const DESIGN_ID_RE = /^[\w.-]{1,80}$/;
const SAFE_ACTOR_RE = /^[\w.:@/-]{1,80}$/;
const SAFE_ID_RE = /^[\w.:/-]{4,96}$/;
const SAFE_ARTIFACT_RE = /^[\w.:/-]{1,64}$/;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
  isPlainObject,
  validStrictId,
  normalizeFullSha,
  normalizeDesignId,
  normalizeActorId,
  normalizeSafeId,
  normalizeText,
  normalizeIsoTimestamp,
  resolveWorkOrderRepo,
  resolveWorkOrderExecutionMode,
  resolveWorkOrderHeadSha,
  normalizeDependencies,
  normalizeArtifacts,
  normalizeBoundedPivot,
  detectGenuineL3Boundary,
  readEffectiveHandoffCooldown,
  readEffectiveHandoffCompensationCount,
  isL3ApprovalValid,
};
