'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { computeCriteriaDigest } = require('../src/lib/criticAcceptance');
const { PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { VERIFIER_ROLE } = require('../src/lib/superMasterVerifier');
const {
  HANDOFF_COOLDOWN_MS,
  MAX_HANDOFF_COMPENSATIONS,
  LOSSLESS_BOUNDARY_INVARIANTS,
  verifyBlockedAsWorkIntegrity,
  resolveTrustedBudgetLineage,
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
} = require('../src/lib/blockedAsWork');

const REPO = 'example/web-agent-hub';
const CRITERIA = Object.freeze([
  'Auto-claim blocked targets with owner, deadline, scope, and bounded unblock action',
  'Connect authorized independent Critic verdicts to persistent rework and single Bounded Pivot budget',
]);
const CRITERIA_DIGEST = computeCriteriaDigest(CRITERIA);
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);
const SHA_OLD = '9'.repeat(40);
const DESIGN_A = 'single-table-row-v1';
const DESIGN_B = 'alternate-cache-v2';

const BASE_MS = Date.UTC(2026, 11, 15, 10, 0, 0);

const VALID_DESIGN_EVIDENCE = [
  'VERDICT: BLOCK',
  'reviewFinding: internal_design_bottleneck',
  `internalDesign: ${DESIGN_A}`,
  'alternativeArchitecture: Partition large state into bounded per-episode chunks with optimistic ETag CAS.',
  `losslessBoundary: ${LOSSLESS_BOUNDARY_INVARIANTS.join(', ')}`,
].join('\n');

const EVIDENCE_REFS_1 = [
  { kind: 'commit', ref: SHA_1 },
  { kind: 'ci_check', ref: 'api-unit', digest: 'a'.repeat(16) },
];
const EVIDENCE_REFS_2 = [
  { kind: 'commit', ref: SHA_2 },
  { kind: 'diff', ref: `${SHA_1}..${SHA_2}`, digest: 'b'.repeat(16) },
];
const EVIDENCE_REFS_3 = [
  { kind: 'commit', ref: SHA_3 },
  { kind: 'test_log', ref: 'blocked-as-work.test.js', digest: 'c'.repeat(16) },
];

const { applyTableActions, indexedTable } = require('./helpers/indexed-table');

function createMockTableClient({ supportsCas = true } = {}) {
  const rows = new Map();
  let version = 0;
  let casConflicts = 0;
  const makeError = (statusCode) => Object.assign(new Error(`MockTable ${statusCode}`), { statusCode });
  const keyOf = (pk, rk) => `${pk}\u0000${rk}`;

  const table = {
    async getEntity(pk, rk) {
      const row = rows.get(keyOf(pk, rk));
      if (!row) throw makeError(404);
      return structuredClone(row);
    },
    async upsertEntity(entity) {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    },
    async deleteEntity(pk, rk, opts) {
      const key = keyOf(pk, rk);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (opts?.etag && current.etag !== opts.etag) throw makeError(412);
      rows.delete(key);
    },
    listEntities({ queryOptions } = {}) {
      const filter = String(queryOptions?.filter || '');
      const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
      const scan = async function* () {
        for (const row of rows.values()) {
          if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
          yield structuredClone(row);
        }
      };
      return Object.assign(scan(), {
        async *byPage({ maxPageSize }) {
          let page = [];
          for await (const row of scan()) {
            page.push(row);
            if (page.length === maxPageSize) {
              yield page;
              page = [];
            }
          }
          if (page.length) yield page;
        },
      });
    },
  };

  if (supportsCas) {
    table.submitTransaction = async (actions) => {
      try {
        applyTableActions(rows, actions, keyOf,
          (entry) => rows.set(keyOf(entry.partitionKey, entry.rowKey), { ...structuredClone(entry), etag: String(++version) }));
      } catch (error) {
        if (error.statusCode === 412) casConflicts++;
        throw error;
      }
    };
    table.createEntity = async (entity) => {
      const key = keyOf(entity.partitionKey, entity.rowKey);
      if (rows.has(key)) throw makeError(409);
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    };
    table.updateEntity = async (entity, _mode, { etag } = {}) => {
      // Yield a microtask so concurrent callers genuinely exercise ETag 412 retries.
      await Promise.resolve();
      const key = keyOf(entity.partitionKey, entity.rowKey);
      const current = rows.get(key);
      if (!current) throw makeError(404);
      if (etag && current.etag !== etag) {
        casConflicts += 1;
        throw makeError(412);
      }
      rows.set(key, { ...structuredClone(entity), etag: String(++version) });
    };
  }
  return { table, rows, getCasConflicts: () => casConflicts };
}

function createMockBlobContainer() {
  const blobs = new Map();
  return {
    blobs,
    getBlockBlobClient(key) {
      return {
        async uploadData(buf) {
          blobs.set(key, Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(String(buf), 'utf8'));
        },
        async downloadToBuffer() {
          if (!blobs.has(key)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return Buffer.from(blobs.get(key));
        },
        async deleteIfExists() {
          blobs.delete(key);
        },
      };
    },
  };
}

function createAzureStore({ backing = null } = {}) {
  const state = backing || {
    authTable: createMockTableClient(),
    hostsTable: createMockTableClient(),
    sessionsTable: createMockTableClient(),
    messagesTable: indexedTable(),
    blobContainer: createMockBlobContainer(),
  };
  const store = Object.create(AzureStorageStore.prototype);
  store._ensureInit = async () => {};
  store.authTable = state.authTable.table;
  store.hostsTable = state.hostsTable.table;
  store.sessionsTable = state.sessionsTable.table;
  store.messagesTable = state.messagesTable.table;
  store.blobContainer = state.blobContainer;
  store._backing = state;
  return store;
}

function makeEnv() {
  return {
    HUB_SESSION_SECRET: 'test-blocked-as-work-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify([
      { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      { memberId: 'reader', role: 'family', allowedHosts: ['copilot-host'] },
    ]),
    HUB_HOST_TOKENS_JSON: JSON.stringify({
      'dsh-host': 'dsh-secret-token',
      'copilot-host': 'copilot-secret-token',
      'unbound-host': 'unbound-secret-token',
    }),
    HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN: 'independent-critic-secret',
  };
}

function ownerHeaders(env) {
  const cookie = buildSessionCookie(signSessionToken('owner', env), { secure: false }).split(';')[0];
  return { cookie };
}

function readerHeaders(env) {
  const cookie = buildSessionCookie(signSessionToken('reader', env), { secure: false }).split(';')[0];
  return { cookie };
}

function hostHeaders(hostId, env) {
  const tokens = JSON.parse(env.HUB_HOST_TOKENS_JSON);
  return { 'x-hub-host-id': hostId, 'x-hub-host-token': tokens[hostId] };
}

function makeReq(roomId, workOrderId, { headers = {}, body = {} } = {}) {
  return {
    headers: new Headers(headers),
    params: { roomId, workOrderId },
    json: async () => body,
  };
}

async function seedFixture(store, env, {
  roomId = 'room-baw',
  workOrderId = 'wo-130',
  headSha = SHA_1,
  executionMode = 'autopilot',
  status = 'blocked',
  verificationStatus = 'verifying',
  verificationRunId = 'vrun-1',
  verifierHostId = 'dsh-host',
  targetHostIds = ['dsh-host'],
  riskTier = 'L2',
  pendingHumanApproval = false,
  nowMs = BASE_MS,
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const tokens = JSON.parse(env.HUB_HOST_TOKENS_JSON);
  const hostSpecs = [
    { hostId: 'dsh-host', adapterType: 'dsh' },
    { hostId: 'copilot-host', adapterType: 'copilot-cli' },
    { hostId: 'unbound-host', adapterType: 'copilot-cli' },
  ];
  for (const spec of hostSpecs) {
    const tokenHash = `sha256:${createHash('sha256').update(tokens[spec.hostId]).digest('hex')}`;
    await store.saveAgentNode({
      agentId: spec.hostId,
      displayName: spec.hostId,
      adapterType: spec.adapterType,
      enabled: true,
      allowedMembers: ['owner'],
      tokenHash,
    });
    await store.upsertHost({
      hostId: spec.hostId,
      displayName: spec.hostId,
      adapterType: spec.adapterType,
      online: true,
      lastSeenAt: nowIso,
      workspaceTree: [{ workspaceId: 'ws-main', path: 'C:\\work\\web-agent-hub', git: { repo: REPO } }],
      capabilities: { readonly: true, github: true, superMaster: true },
    });
  }

  const room = await store.createSession({
    sessionId: roomId,
    hostId: 'dsh-host',
    memberId: 'owner',
    isSuperMaster: true,
    title: 'Blocked-as-Work Room',
    projectRepo: { repo: REPO },
  });

  const nodes = {};
  for (const hid of targetHostIds) {
    nodes[hid] = {
      hostId: hid,
      workspaceId: 'ws-main',
      workspacePath: 'C:\\work\\web-agent-hub',
      execSessionId: `exec-${workOrderId}-${hid}`,
      status,
    };
  }

  const workOrder = await store.createWorkOrder(roomId, {
    workOrderId,
    roomId,
    title: 'Blocked-as-Work Target',
    prompt: 'Implement deterministic blocked takeover and Critic budget state machine.',
    acceptanceCriteria: [...CRITERIA],
    status,
    headSha,
    riskTier,
    pendingHumanApproval,
    targetHostIds,
    nodes,
    batchAttempt: 1,
    appends: [],
    verificationStatus,
    verificationRunId,
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(),
    verifierHostId,
    verificationAttempts: 0,
    createdBy: { memberId: 'owner' },
    projectRepo: { repo: REPO },
    configSnapshot: {
      executionMode,
      projectRepo: { repo: REPO },
      nodes: Object.fromEntries(targetHostIds.map((hid) => [hid, { workspaceId: 'ws-main', workspacePath: 'C:\\work\\web-agent-hub' }])),
    },
  });

  const verifierSession = await store.createSession({
    sessionId: `vs_${workOrderId}_${verificationRunId}`,
    hostId: verifierHostId,
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: VERIFIER_ROLE,
    targetWorkOrderRoomId: roomId,
    targetWorkOrderId: workOrderId,
    verificationRunId,
    title: 'Isolated Critic Verifier',
  });

  return { room, workOrder, verifierSession };
}

async function advanceDeliveryForRework(store, roomId, workOrderId, {
  nextSha,
  nextRunId,
  verifierHostId,
  nowMs,
}) {
  const appendId = `app_${nextRunId}`;
  const updated = await store.mutateWorkOrder(roomId, workOrderId, (latest) => ({
    patch: {
      status: 'completed',
      headSha: nextSha,
      verificationStatus: 'verifying',
      verificationRunId: nextRunId,
      verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(),
      verifierHostId,
      appends: [
        ...(latest.appends || []),
        {
          appendId,
          targetHostId: (latest.targetHostIds || [])[0] || verifierHostId,
          status: 'completed',
          resultPreview: `Delivered rework at ${nextSha}`,
        },
      ],
    },
  }));
  const verifierSession = await store.createSession({
    sessionId: `vs_${workOrderId}_${nextRunId}`,
    hostId: verifierHostId,
    memberId: 'owner',
    isSuperMaster: true,
    sessionRole: VERIFIER_ROLE,
    targetWorkOrderRoomId: roomId,
    targetWorkOrderId: workOrderId,
    verificationRunId: nextRunId,
    title: `Isolated Critic ${nextRunId}`,
  });
  return { workOrder: updated.workOrder, verifierSession };
}

// ---------------------------------------------------------------------------
// Test 1: Cross-Blocker Auto-Takeover, Read-Only Missing Evidence,
// Internal Conflict Anti-Escalation, and Genuine L3 Boundary Guard
// ---------------------------------------------------------------------------

test('Red->Green #1: Ordinary takeover without user messages, single read-only missing-evidence task, internal conflict anti-escalation, and strict L3 gate', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  await seedFixture(store, env, { nowMs });

  // 1a. Ordinary blocked: automatically claimed with owner, deadline, dependencies, scope, bounded unblock action — zero user messages.
  const claimRes = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: {
      blockerType: 'ordinary_blocked',
      reason: 'Workspace dependency lock needs bounded autonomous cleanup',
      detectedAt: new Date(nowMs - 60_000).toISOString(),
      dependencies: [{ kind: 'host', ref: 'dsh-host', status: 'blocked', detail: 'stale lockfile' }],
      adapterType: 'dsh',
      idempotencyKey: 'claim-ordinary-1',
    },
  }), { store, env, now });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.jsonBody.deduplicated, false);
  // Host caller gets minimal scoped ack (no owner-only audit leak).
  assert.equal(claimRes.jsonBody.ack.state, 'auto_claimed');
  assert.equal(claimRes.jsonBody.blockedAsWork, undefined);

  // Verify full owner evaluation shows owner, deadline, nextCheckAt, scope, firstHandling separate from actualCompensations.
  const eval1 = await handleGetBlockedAsWork(makeReq('room-baw', 'wo-130', { headers: ownerHeaders(env) }), { store, env, now });
  assert.equal(eval1.status, 200);
  const ev = eval1.jsonBody.evaluation;
  assert.equal(ev.state, 'auto_claimed');
  assert.equal(ev.blockerType, 'ordinary_blocked');
  assert.ok(ev.owner);
  assert.ok(Date.parse(ev.deadlineAt) > nowMs);
  assert.ok(Date.parse(ev.nextCheckAt) > nowMs && Date.parse(ev.nextCheckAt) <= Date.parse(ev.deadlineAt));
  assert.equal(ev.dependencies.length, 1);
  assert.equal(ev.authorizationScope.repo, REPO);
  assert.equal(ev.unblockAction.kind, 'bounded_autonomous_unblock');
  assert.equal(ev.firstHandling.adapterType, 'dsh');
  assert.equal(ev.firstHandling.handlingLatencyMs, 60_000);
  assert.equal(ev.firstHandling.resolved, false);
  assert.equal(ev.actualCompensations.length, 0, 'First handling and actual compensations must be recorded separately');

  // Duplicate ordinary claim within active deadline deduplicates cleanly.
  const dupClaim = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { blockerType: 'ordinary_blocked', reason: 'Duplicate periodic sweep trigger' },
  }), { store, env, now });
  assert.equal(dupClaim.status, 200);
  assert.equal(dupClaim.jsonBody.deduplicated, true);

  // 1b. Missing evidence: creates exactly ONE time-bounded read-only evidence task, consumes ZERO rework budget.
  const missingMaskingP0 = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'missing_evidence',
      reason: 'Trace is missing, and 2 tests failed with CI failed on api-unit.',
      missingArtifacts: ['diff'],
    },
  }), { store, env, now });
  assert.equal(missingMaskingP0.status, 409);
  assert.equal(missingMaskingP0.jsonBody.code, 'MISSING_EVIDENCE_MASKS_BLOCKING_DEFECT');

  const missing1 = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'missing_evidence',
      reason: 'Preview truncated at 2400 chars; need tail CI verification output and exact-head diff.',
      missingArtifacts: ['diff', 'ci_checks'],
      hostId: 'dsh-host',
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(missing1.status, 200);
  assert.equal(missing1.jsonBody.deduplicated, false);
  const evTask = missing1.jsonBody.readonlyEvidenceTask;
  assert.equal(evTask.readonly, true);
  assert.equal(evTask.executionMode, 'readonly');
  assert.equal(evTask.consumesReworkBudget, false);
  assert.equal(evTask.status, 'open');
  assert.ok(Date.parse(evTask.deadlineAt) > nowMs);

  // Second trigger while task is open deduplicates to the exact same task.
  const missing2 = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { blockerType: 'missing_evidence', missingArtifacts: ['diff'] },
  }), { store, env, now });
  assert.equal(missing2.status, 200);
  assert.equal(missing2.jsonBody.deduplicated, true);
  assert.equal(missing2.jsonBody.readonlyEvidenceTask.taskId, evTask.taskId);

  // Completing the read-only evidence task records a separate actualCompensation and still consumes ZERO rework budget.
  const completedTask = await handleCompleteEvidenceTask(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: {
      taskId: evTask.taskId,
      adapterType: 'dsh',
      evidenceRefs: EVIDENCE_REFS_1,
      redactedPreview: 'x'.repeat(3000), // capped at 2400 chars
    },
  }), { store, env, now });
  assert.equal(completedTask.status, 200);
  assert.equal(completedTask.jsonBody.ack.consumesReworkBudget, false);
  const afterEvOrder = await store.getWorkOrder('room-baw', 'wo-130');
  assert.equal(afterEvOrder.verificationAttempts, 0, 'Missing evidence completion must never burn rework budget');
  assert.equal(afterEvOrder.blockedAsWork.readonlyEvidenceTask.previewLength, 2400);
  assert.equal(afterEvOrder.blockedAsWork.actualCompensations.length, 1);
  assert.equal(afterEvOrder.blockedAsWork.actualCompensations[0].kind, 'readonly_evidence_collected');

  // 1c. Reproducing internal append conflicts (2 rounds, no actual append) MUST NOT mis-escalate to human decision.
  for (let round = 1; round <= 2; round += 1) {
    const conflictRes = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
      headers: ownerHeaders(env),
      body: {
        // Even if caller mistakenly asks for l3_human_decision, recoverable internal conflict downgrades cleanly!
        blockerType: 'l3_human_decision',
        blockerCategory: 'autonomy_budget_exhausted',
        reason: `Round ${round} internal append CAS conflict without actual append`,
        internalConflict: { kind: 'append_conflict', conflictKey: 'gen-1-append-lock', noActualAppend: true, recoverable: true },
      },
    }), { store, env, now });
    assert.equal(conflictRes.status, 200);
    assert.equal(conflictRes.jsonBody.downgradedFromHuman, true);
    assert.equal(conflictRes.jsonBody.blockedAsWork.state, 'internal_conflict_recovering');
    assert.equal(conflictRes.jsonBody.blockedAsWork.blockerType, 'internal_conflict');
  }
  const afterConflictOrder = await store.getWorkOrder('room-baw', 'wo-130');
  assert.equal(afterConflictOrder.escalationTier, '', 'Internal conflict must never escalate to needs_human_decision');
  assert.equal(afterConflictOrder.pendingHumanApproval, false);
  assert.equal(afterConflictOrder.verificationAlertPending, false);
  assert.equal(afterConflictOrder.blockedAsWork.internalConflicts.observedCount, 2);
  assert.equal(afterConflictOrder.blockedAsWork.internalConflicts.takeoverCount, 1, 'At most one active takeover across repeated internal conflicts');

  // 1d. Genuine L3 boundary: rejects non-L3 escalation, retains owner + nextCheckAt, and blocks out-of-scope actions without explicit approval.
  const fakeL3 = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision',
      blockerCategory: 'ordinary_failure',
      reason: 'Just a flaky local test',
    },
  }), { store, env, now });
  assert.equal(fakeL3.status, 409);
  assert.equal(fakeL3.jsonBody.code, 'L3_BOUNDARY_NOT_MET');

  const realL3 = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision',
      blockerCategory: 'new_secret_or_credential',
      checkedControlPlanes: ['work-order-ledger', 'host-control-plane'],
      whyNotSelfHealable: 'Requires Owner to provision a brand new production signing credential outside current host scope.',
    },
  }), { store, env, now });
  assert.equal(realL3.status, 200);
  assert.equal(realL3.jsonBody.blockedAsWork.state, 'awaiting_human_decision');
  assert.equal(realL3.jsonBody.blockedAsWork.owner, 'owner:owner', 'Decision wait must retain explicit owner');
  assert.ok(Date.parse(realL3.jsonBody.blockedAsWork.nextCheckAt) > nowMs, 'Decision wait must retain nextCheckAt');

  // Attempting to execute action without explicit L3 approval MUST FAIL CLOSED with zero side effects.
  let sideEffectRan = false;
  const blockedComp = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'l3_approved_action_executed',
    idempotencyKey: 'l3-action-attempt-1',
    requiresL3Approval: true,
    actorId: 'hub_autonomy',
    executor: () => { sideEffectRan = true; },
    nowMs,
  });
  assert.equal(blockedComp.ok, false);
  assert.equal(blockedComp.status, 403);
  assert.equal(blockedComp.code, 'L3_APPROVAL_REQUIRED');
  assert.equal(sideEffectRan, false, 'Out-of-bounds action must never run without explicit L3 approval');

  // Non-owner and host tokens cannot record L3 approval.
  const hostApproval = await handleRecordL3Approval(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { approvedHeadSha: SHA_1, approvedActionKind: 'l3_approved_action_executed' },
  }), { store, env, now });
  assert.equal(hostApproval.status, 401);
  const readerApproval = await handleRecordL3Approval(makeReq('room-baw', 'wo-130', {
    headers: readerHeaders(env),
    body: { approvedHeadSha: SHA_1, approvedActionKind: 'l3_approved_action_executed' },
  }), { store, env, now });
  assert.equal(readerApproval.status, 403);

  // Stale SHA approval rejected.
  const staleApproval = await handleRecordL3Approval(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { approvedHeadSha: SHA_OLD, approvedActionKind: 'l3_approved_action_executed' },
  }), { store, env, now });
  assert.equal(staleApproval.status, 409);
  assert.equal(staleApproval.jsonBody.code, 'STALE_APPROVAL_HEAD_SHA');

  // Valid Owner L3 approval bound to exact SHA_1 unlocks the action.
  const validApproval = await handleRecordL3Approval(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { approvedHeadSha: SHA_1, approvedActionKind: 'l3_approved_action_executed', note: 'Approved by Owner' },
  }), { store, env, now });
  assert.equal(validApproval.status, 200);

  const allowedComp = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'l3_approved_action_executed',
    idempotencyKey: 'l3-action-attempt-2',
    requiresL3Approval: true,
    actorId: 'owner',
    executor: () => { sideEffectRan = true; },
    nowMs,
  });
  assert.equal(allowedComp.ok, true);
  assert.equal(allowedComp.executed, true);
  assert.equal(sideEffectRan, true);

  // Once headSha drifts to SHA_2, prior SHA_1 approval no longer authorizes L3 action.
  await store.mutateWorkOrder('room-baw', 'wo-130', () => ({ patch: { headSha: SHA_2 } }));
  const driftedComp = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'l3_approved_action_executed',
    idempotencyKey: 'l3-action-attempt-3',
    requiresL3Approval: true,
    actorId: 'owner',
    nowMs,
  });
  assert.equal(driftedComp.ok, false);
  assert.equal(driftedComp.code, 'L3_APPROVAL_REQUIRED');
});

// ---------------------------------------------------------------------------
// Test 2: Ordered Two Same-Design Independent Rejections -> Unique Bounded Pivot -> 3rd Zero New Budget
// ---------------------------------------------------------------------------

test('Red->Green #2: Two ordered matching independent Critic rejections atomically claim single Bounded Pivot; 3rd gets zero new budget', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  const { verifierSession: vs1 } = await seedFixture(store, env, {
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-1',
    verifierHostId: 'dsh-host',
    targetHostIds: ['dsh-host', 'copilot-host'],
    nowMs,
  });

  // Rejection #1 on DESIGN_A (DSH isolated verifier)
  const r1 = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: {
      evidenceId: 'ev-r1',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-1' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vs1.sessionId,
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(r1.status, 200);
  assert.equal(r1.jsonBody.ack.counted, true);
  assert.equal(r1.jsonBody.ack.verificationAttempts, 1);
  assert.equal(r1.jsonBody.ack.boundedPivotClaimed, false);
  assert.equal(r1.jsonBody.ack.pivotReasonCode, 'FIRST_REJECTION_REWORK_REQUIRED');

  // Rework #1 -> SHA_2, run_2, now verified by Copilot isolated verifier (dual-adapter convergence into same ledger!)
  nowMs += 120_000;
  const { verifierSession: vs2 } = await advanceDeliveryForRework(store, 'room-baw', 'wo-130', {
    nextSha: SHA_2,
    nextRunId: 'vrun-2',
    verifierHostId: 'copilot-host',
    nowMs,
  });

  // Rejection #2 on SAME DESIGN_A (Copilot isolated verifier) -> atomically claims unique Bounded Pivot (1/1)!
  const r2 = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('copilot-host', env),
    body: {
      evidenceId: 'ev-r2',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-2' },
      evidenceRefs: EVIDENCE_REFS_2,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vs2.sessionId,
      adapterType: 'copilot-cli',
    },
  }), { store, env, now });
  assert.equal(r2.status, 200);
  assert.equal(r2.jsonBody.ack.counted, true);
  assert.equal(r2.jsonBody.ack.verificationAttempts, 2);
  assert.equal(r2.jsonBody.ack.boundedPivotClaimed, true);
  assert.equal(r2.jsonBody.ack.pivotReasonCode, 'BOUNDED_PIVOT_CLAIMED');

  // Exact replay of Rejection #2 with same evidenceId is idempotent and never claims a second pivot or increments count.
  const r2Dup = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('copilot-host', env),
    body: {
      evidenceId: 'ev-r2',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-2' },
      evidenceRefs: EVIDENCE_REFS_2,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vs2.sessionId,
      adapterType: 'copilot-cli',
    },
  }), { store, env, now });
  assert.equal(r2Dup.status, 200);
  assert.equal(r2Dup.jsonBody.deduplicated, true);
  assert.equal(r2Dup.jsonBody.ack.verificationAttempts, 2);

  // Rework #2 (pivot) -> SHA_3, run_3
  nowMs += 120_000;
  const { verifierSession: vs3 } = await advanceDeliveryForRework(store, 'room-baw', 'wo-130', {
    nextSha: SHA_3,
    nextRunId: 'vrun-3',
    verifierHostId: 'dsh-host',
    nowMs,
  });

  // Rejection #3 -> ZERO new pivot budget; circuit breaker trips and durably records PIVOT_BUDGET_EXHAUSTED + nextAction!
  const r3 = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-r3',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_3,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:2', verificationRunId: 'vrun-3' },
      evidenceRefs: EVIDENCE_REFS_3,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vs3.sessionId,
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(r3.status, 200);
  assert.equal(r3.jsonBody.counted, true);
  assert.equal(r3.jsonBody.verificationAttempts, 3);
  assert.equal(r3.jsonBody.boundedPivotClaimed, false);
  assert.equal(r3.jsonBody.boundedPivot.count, 1);
  assert.equal(r3.jsonBody.circuitBreakerTripped, true);
  assert.equal(r3.jsonBody.pivotDecision.status, 'exhausted');
  assert.equal(r3.jsonBody.pivotDecision.reasonCode, 'PIVOT_BUDGET_EXHAUSTED');
  assert.equal(r3.jsonBody.pivotDecision.nextAction.kind, 'escalate_to_lead_triage');

  // Verify single shared ledger holds both DSH and Copilot entries with intact SHA-256 chain.
  const finalWo = await store.getWorkOrder('room-baw', 'wo-130');
  assert.equal(verifyBlockedAsWorkIntegrity(finalWo).trusted, true);
  assert.deepEqual(finalWo.blockedAsWork.criticLedger.map((e) => e.actor.adapterType), ['dsh', 'copilot-cli', 'dsh']);
  assert.deepEqual(finalWo.blockedAsWork.criticLedger.map((e) => e.rejectionOrdinal), [1, 2, 3]);
});

// ---------------------------------------------------------------------------
// Test 3: Exhaustive Adversarial Matrix — Pending, Missing, Late, Duplicate,
// Forged, Wrong Generation, Stale SHA, Revoked Authority, Changed Repo/DoD,
// and Denied-Pivot Persisted Reasons
// ---------------------------------------------------------------------------

test('Red->Green #3: Adversarial Critic submissions never count or claim pivot; denied pivot persists bounded reason & nextAction', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  const { verifierSession } = await seedFixture(store, env, {
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-adv',
    verifierHostId: 'dsh-host',
    targetHostIds: ['dsh-host', 'copilot-host'],
    nowMs,
  });

  const basePayload = () => ({
    evidenceId: `ev-${Math.random().toString(16).slice(2, 10)}`,
    verdict: 'rejected',
    designId: DESIGN_A,
    reviewedSha: SHA_1,
    criteriaDigest: CRITERIA_DIGEST,
    repo: REPO,
    generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-adv' },
    evidenceRefs: EVIDENCE_REFS_1,
    evidence: VALID_DESIGN_EVIDENCE,
    verifierSessionId: verifierSession.sessionId,
    adapterType: 'dsh',
  });

  // 3a. Non-terminal verdict ('in_progress') -> 409 VERDICT_NOT_TERMINAL
  const pendingRes = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), verdict: 'in_progress' },
  }), { store, env, now });
  assert.equal(pendingRes.status, 409);
  assert.equal(pendingRes.jsonBody.code, 'VERDICT_NOT_TERMINAL');

  // 3b. Forged boundedPivot injection -> 400 FORGED_PIVOT_CLAIM
  const forgedPivot = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), boundedPivot: { count: 0 } },
  }), { store, env, now });
  assert.equal(forgedPivot.status, 400);
  assert.equal(forgedPivot.jsonBody.code, 'FORGED_PIVOT_CLAIM');

  // 3c. Forged non-independent verifier (missing or wrong verifierSessionId) -> 403 FORGED_OR_NON_INDEPENDENT_CRITIC
  const forgedVerifier = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), verifierSessionId: 'not-a-verifier' },
  }), { store, env, now });
  assert.equal(forgedVerifier.status, 403);
  assert.equal(forgedVerifier.jsonBody.code, 'FORGED_OR_NON_INDEPENDENT_CRITIC');

  // 3d. Adapter type spoofing -> 403 ADAPTER_TYPE_MISMATCH
  const spoofAdapter = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), adapterType: 'copilot-cli' },
  }), { store, env, now });
  assert.equal(spoofAdapter.status, 403);
  assert.equal(spoofAdapter.jsonBody.code, 'ADAPTER_TYPE_MISMATCH');

  // 3e. Prose-only verdict without evidenceRefs -> 400 EVIDENCE_REFS_REQUIRED
  const proseOnly = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), evidenceRefs: [] },
  }), { store, env, now });
  assert.equal(proseOnly.status, 400);
  assert.equal(proseOnly.jsonBody.code, 'EVIDENCE_REFS_REQUIRED');

  // 3f. Wrong generation (batchAttempt / deliveryKey / verificationRunId) -> 409
  const wrongGen = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), generation: { batchAttempt: 2, deliveryKey: '2:0', verificationRunId: 'vrun-adv' } },
  }), { store, env, now });
  assert.equal(wrongGen.status, 409);
  assert.equal(wrongGen.jsonBody.code, 'GENERATION_MISMATCH');

  const wrongRun = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-stale' } },
  }), { store, env, now });
  assert.equal(wrongRun.status, 409);
  assert.equal(wrongRun.jsonBody.code, 'LATE_OR_WRONG_GENERATION');

  // 3g. Stale / old SHA -> 409 STALE_REVIEWED_SHA
  const oldSha = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), reviewedSha: SHA_OLD },
  }), { store, env, now });
  assert.equal(oldSha.status, 409);
  assert.equal(oldSha.jsonBody.code, 'STALE_REVIEWED_SHA');

  // 3h. Changed repo or DoD -> 409 REPO_BINDING_MISMATCH / DOD_BINDING_MISMATCH
  const wrongRepo = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), repo: 'other/repo' },
  }), { store, env, now });
  assert.equal(wrongRepo.status, 409);
  assert.equal(wrongRepo.jsonBody.code, 'REPO_BINDING_MISMATCH');

  const wrongDod = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { ...basePayload(), criteriaDigest: computeCriteriaDigest(['Different DoD']) },
  }), { store, env, now });
  assert.equal(wrongDod.status, 409);
  assert.equal(wrongDod.jsonBody.code, 'DOD_BINDING_MISMATCH');

  // 3i. Missing evidence -> counted: false, opens single read-only task, zero budget consumed!
  const missingEv = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      ...basePayload(),
      verdict: 'rejected',
      evidenceComplete: false,
      missingEvidence: ['diff'],
      evidence: '[CRITIC_MISSING_REQUIRED_INPUTS] Exact-head diff was missing.',
    },
  }), { store, env, now });
  assert.equal(missingEv.status, 200);
  assert.equal(missingEv.jsonBody.counted, false);
  assert.equal(missingEv.jsonBody.verificationAttempts, 0);
  assert.equal(missingEv.jsonBody.readonlyEvidenceTask.readonly, true);

  // 3j. Late receipt after lease expiry -> 409 LATE_CRITIC_VERDICT
  const lateRes = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: basePayload(),
  }), { store, env, now: () => BASE_MS + 25 * 60_000 });
  assert.equal(lateRes.status, 409);
  assert.equal(lateRes.jsonBody.code, 'LATE_CRITIC_VERDICT');

  // 3k. Revoked host authority (disabled agentNode) -> 403 AUTHORITY_REVOKED (even when Owner submits!)
  const node = await store.getAgentNode('dsh-host');
  await store.saveAgentNode({ ...node, enabled: false });
  const revokedRes = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: basePayload(),
  }), { store, env, now });
  assert.equal(revokedRes.status, 403);
  assert.equal(revokedRes.jsonBody.code, 'AUTHORITY_REVOKED');
  await store.saveAgentNode({ ...node, enabled: true });

  // Verify ALL adversarial attempts above kept verificationAttempts === 0 and boundedPivot.count === 0!
  const afterAdv = await store.getWorkOrder('room-baw', 'wo-130');
  assert.equal(afterAdv.verificationAttempts, 0);
  assert.equal(afterAdv.boundedPivot?.count || 0, 0);

  // 3l. Denied pivot cases persist bounded reasonCode & nextAction:
  // Record valid Rejection #1 on DESIGN_A
  const valid1 = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { ...basePayload(), evidenceId: 'ev-valid-1' },
  }), { store, env, now });
  assert.equal(valid1.status, 200);
  assert.equal(valid1.jsonBody.verificationAttempts, 1);

  // Replayed evidenceId with altered payload -> 409 REPLAYED_EVIDENCE_ID
  const alteredReplay = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { ...basePayload(), evidenceId: 'ev-valid-1', designId: DESIGN_B },
  }), { store, env, now });
  assert.equal(alteredReplay.status, 409);
  assert.equal(alteredReplay.jsonBody.code, 'REPLAYED_EVIDENCE_ID');

  // Different evidenceId on same already-settled run -> 409 LATE_CRITIC_VERDICT (run closed)
  const secondOnRun = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: { ...basePayload(), evidenceId: 'ev-valid-1-dup-run' },
  }), { store, env, now });
  assert.equal(secondOnRun.status, 409);

  // Rejection #2 on DIFFERENT designId (DESIGN_B) -> denied pivot with DESIGN_ID_MISMATCH + persisted nextAction!
  nowMs += 60_000;
  const { verifierSession: vs2 } = await advanceDeliveryForRework(store, 'room-baw', 'wo-130', {
    nextSha: SHA_2,
    nextRunId: 'vrun-adv-2',
    verifierHostId: 'dsh-host',
    nowMs,
  });
  const diffDesign = await handleRecordCriticVerdict(makeReq('room-baw', 'wo-130', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-diff-design',
      verdict: 'rejected',
      designId: DESIGN_B,
      reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-adv-2' },
      evidenceRefs: EVIDENCE_REFS_2,
      evidence: VALID_DESIGN_EVIDENCE.replace(DESIGN_A, DESIGN_B),
      verifierSessionId: vs2.sessionId,
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(diffDesign.status, 200);
  assert.equal(diffDesign.jsonBody.boundedPivotClaimed, false);
  assert.equal(diffDesign.jsonBody.boundedPivot.count, 0);
  assert.equal(diffDesign.jsonBody.pivotDecision.reasonCode, 'DESIGN_ID_MISMATCH');
  assert.ok(diffDesign.jsonBody.pivotDecision.nextAction.owner);
  assert.ok(diffDesign.jsonBody.pivotDecision.nextAction.deadlineAt);

  // Also verify missing lossless invariant -> LOSSLESS_ALTERNATIVE_UNAVAILABLE
  const { verifierSession: vsLossy1 } = await seedFixture(store, env, {
    roomId: 'room-lossy',
    workOrderId: 'wo-lossy',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-l1',
    verifierHostId: 'dsh-host',
    nowMs,
  });
  await handleRecordCriticVerdict(makeReq('room-lossy', 'wo-lossy', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-lossy-1',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-l1' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: 'VERDICT: BLOCK\n[P1][boundary] Row capacity limit exceeded.',
      verifierSessionId: vsLossy1.sessionId,
    },
  }), { store, env, now });
  nowMs += 60_000;
  const { verifierSession: vsLossy2 } = await advanceDeliveryForRework(store, 'room-lossy', 'wo-lossy', {
    nextSha: SHA_2,
    nextRunId: 'vrun-l2',
    verifierHostId: 'dsh-host',
    nowMs,
  });
  const lossy2 = await handleRecordCriticVerdict(makeReq('room-lossy', 'wo-lossy', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-lossy-2',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-l2' },
      evidenceRefs: EVIDENCE_REFS_2,
      // Missing 'no_new_cost' lossless invariant!
      internalDesignReview: {
        finding: 'internal_design_bottleneck',
        design: DESIGN_A,
        alternative: 'Spin up a paid external Redis cluster for cache storage.',
        boundary: LOSSLESS_BOUNDARY_INVARIANTS.filter((x) => x !== 'no_new_cost'),
      },
      evidence: 'VERDICT: BLOCK\n[P1][boundary] Still hitting row limit.',
      verifierSessionId: vsLossy2.sessionId,
    },
  }), { store, env, now });
  assert.equal(lossy2.status, 200);
  assert.equal(lossy2.jsonBody.boundedPivotClaimed, false);
  assert.equal(lossy2.jsonBody.pivotDecision.reasonCode, 'LOSSLESS_ALTERNATIVE_UNAVAILABLE');
  assert.equal(lossy2.jsonBody.pivotDecision.nextAction.kind, 'escalate_to_lead_triage');
});

// ---------------------------------------------------------------------------
// Test 4: Strict Continuation Inheritance, Cross-Continuation Concurrent Pivot Race,
// and Untrusted Ledger Hold (No Fresh Budget, No Side-Effect Replay)
// ---------------------------------------------------------------------------

test('Red->Green #4: Continuation inheritance, concurrent pivot race across continuations, and untrusted ledger pending-audit hold', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  const { verifierSession: vsRoot } = await seedFixture(store, env, {
    roomId: 'room-cont',
    workOrderId: 'wo-root',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-root-1',
    verifierHostId: 'dsh-host',
    targetHostIds: ['dsh-host'],
    nowMs,
  });

  // Claim initial takeover & record Rejection #1 on root (DSH)
  await claimBlockedWorkOrder({
    store,
    roomId: 'room-cont',
    workOrderId: 'wo-root',
    blockerType: 'internal_design_bottleneck',
    reason: 'Initial bottleneck observed on DSH host',
    hostId: 'dsh-host',
    adapterType: 'dsh',
    nowMs,
  });
  const rootRej1 = await handleRecordCriticVerdict(makeReq('room-cont', 'wo-root', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-root-1',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-root-1' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vsRoot.sessionId,
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(rootRej1.status, 200);
  assert.equal(rootRej1.jsonBody.verificationAttempts, 1);

  // Create two continuation children on Copilot host (wo-child-a, wo-child-b)
  nowMs += 60_000;
  const createChild = async (childId, overrides = {}) => {
    const child = await store.createWorkOrder('room-cont', {
      workOrderId: childId,
      roomId: 'room-cont',
      title: `Continuation ${childId}`,
      prompt: 'Continue original goal',
      acceptanceCriteria: [...CRITERIA],
      status: 'completed',
      headSha: SHA_1,
      targetHostIds: ['copilot-host'],
      nodes: {
        'copilot-host': { hostId: 'copilot-host', workspaceId: 'ws-main', workspacePath: 'C:\\work\\web-agent-hub', status: 'completed' },
      },
      batchAttempt: 1,
      appends: [],
      verificationStatus: 'verifying',
      verificationRunId: `vrun-${childId}`,
      verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(),
      verifierHostId: 'copilot-host',
      createdBy: { memberId: 'owner' },
      projectRepo: { repo: REPO },
      configSnapshot: {
        executionMode: 'autopilot',
        projectRepo: { repo: REPO },
        nodes: { 'copilot-host': { workspaceId: 'ws-main', workspacePath: 'C:\\work\\web-agent-hub' } },
      },
      ...overrides,
    });
    const vs = await store.createSession({
      sessionId: `vs_${childId}`,
      hostId: 'copilot-host',
      memberId: 'owner',
      isSuperMaster: true,
      sessionRole: VERIFIER_ROLE,
      targetWorkOrderRoomId: 'room-cont',
      targetWorkOrderId: childId,
      verificationRunId: `vrun-${childId}`,
      title: `Verifier ${childId}`,
    });
    return { child, vs };
  };

  // Refused continuations: repo mismatch, DoD mismatch, SHA mismatch, executionMode escalation.
  await createChild('wo-bad-repo', { projectRepo: { repo: 'other/repo' }, configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: 'other/repo' }, nodes: { 'copilot-host': { workspaceId: 'ws-main' } } } });
  const badRepoRes = await handleHandoffContinuation(makeReq('room-cont', 'wo-root', {
    headers: ownerHeaders(env),
    body: { targetWorkOrderId: 'wo-bad-repo', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(badRepoRes.status, 409);
  assert.equal(badRepoRes.jsonBody.code, 'CONTINUATION_REPO_MISMATCH');

  await createChild('wo-bad-dod', { acceptanceCriteria: ['Weakened DoD'] });
  const badDodRes = await handleHandoffContinuation(makeReq('room-cont', 'wo-root', {
    headers: ownerHeaders(env),
    body: { targetWorkOrderId: 'wo-bad-dod', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(badDodRes.status, 409);
  assert.equal(badDodRes.jsonBody.code, 'CONTINUATION_DOD_MISMATCH');

  await createChild('wo-bad-sha', { headSha: SHA_OLD });
  const badShaRes = await handleHandoffContinuation(makeReq('room-cont', 'wo-root', {
    headers: ownerHeaders(env),
    body: { targetWorkOrderId: 'wo-bad-sha', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(badShaRes.status, 409);
  assert.equal(badShaRes.jsonBody.code, 'CONTINUATION_SHA_MISMATCH');

  // Valid handoff to childA and childB (DSH -> Copilot cross-adapter continuation!)
  const extendedCriteria = [...CRITERIA, 'Add a regression test for the rework.'];
  const extendedCriteriaDigest = computeCriteriaDigest(extendedCriteria);
  const { vs: vsA } = await createChild('wo-child-a', { acceptanceCriteria: extendedCriteria });
  const { vs: vsB } = await createChild('wo-child-b');
  for (const childId of ['wo-child-a', 'wo-child-b']) {
    const handoff = await handleHandoffContinuation(makeReq('room-cont', 'wo-root', {
      headers: ownerHeaders(env),
      body: { targetWorkOrderId: childId, targetHostId: 'copilot-host' },
    }), { store, env, now });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.jsonBody.blockedAsWork.cumulativeRejections, 1);
    assert.equal(handoff.jsonBody.blockedAsWork.goalBinding.criteriaDigest, childId === 'wo-child-a' ? extendedCriteriaDigest : CRITERIA_DIGEST);
    assert.equal(handoff.jsonBody.blockedAsWork.firstHandling.adapterType, 'dsh', 'Original firstHandling must remain immutable');
    assert.equal(handoff.jsonBody.blockedAsWork.actualCompensations.at(-1).kind, 'continuation_handoff_inherited');
    assert.equal(handoff.jsonBody.blockedAsWork.actualCompensations.at(-1).adapterType, 'copilot-cli');
  }

  // Concurrent Rejection #2 race across wo-child-a & wo-child-b pointing to the same wo-root!
  const [raceA, raceB] = await Promise.all([
    handleRecordCriticVerdict(makeReq('room-cont', 'wo-child-a', {
      headers: ownerHeaders(env),
      body: {
        evidenceId: 'ev-race-a',
        verdict: 'rejected',
        designId: DESIGN_A,
        reviewedSha: SHA_1,
        criteriaDigest: extendedCriteriaDigest,
        repo: REPO,
        generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-wo-child-a' },
        evidenceRefs: EVIDENCE_REFS_1,
        evidence: VALID_DESIGN_EVIDENCE,
        verifierSessionId: vsA.sessionId,
      },
    }), { store, env, now }),
    handleRecordCriticVerdict(makeReq('room-cont', 'wo-child-b', {
      headers: ownerHeaders(env),
      body: {
        evidenceId: 'ev-race-b',
        verdict: 'rejected',
        designId: DESIGN_A,
        reviewedSha: SHA_1,
        criteriaDigest: CRITERIA_DIGEST,
        repo: REPO,
        generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-wo-child-b' },
        evidenceRefs: EVIDENCE_REFS_1,
        evidence: VALID_DESIGN_EVIDENCE,
        verifierSessionId: vsB.sessionId,
      },
    }), { store, env, now }),
  ]);

  assert.equal(raceA.status, 200);
  assert.equal(raceB.status, 200);
  const winners = [raceA, raceB].filter((r) => r.jsonBody.boundedPivotClaimed === true);
  const losers = [raceA, raceB].filter((r) => r.jsonBody.boundedPivotClaimed === false);
  assert.equal(winners.length, 1, 'Concurrent continuations must claim at most ONE Bounded Pivot');
  assert.equal(losers.length, 1);
  assert.equal(losers[0].jsonBody.pivotDecision.reasonCode, 'PIVOT_BUDGET_EXHAUSTED');

  const rootAfterRace = await store.getWorkOrder('room-cont', 'wo-root');
  assert.equal(rootAfterRace.boundedPivot.count, 1);
  assert.equal(rootAfterRace.verificationAttempts, 3);
  assert.equal(rootAfterRace.blockedAsWork.goalBinding.criteriaDigest, CRITERIA_DIGEST);

  // Untrusted ledger cases: missing root & tampered digest -> owned pending_ledger_audit hold, zero fresh budget, zero side-effect replay!
  const { vs: vsOrphan } = await createChild('wo-orphan', {
    continuationOf: { roomId: 'room-cont', workOrderId: 'wo-deleted-root' },
    pivotRoot: { roomId: 'room-cont', workOrderId: 'wo-deleted-root' },
  });
  const orphanVerdict = await handleRecordCriticVerdict(makeReq('room-cont', 'wo-orphan', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-orphan',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-wo-orphan' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vsOrphan.sessionId,
    },
  }), { store, env, now });
  assert.equal(orphanVerdict.status, 409);
  assert.equal(orphanVerdict.jsonBody.code, 'UNTRUSTED_LEDGER');
  const orphanWo = await store.getWorkOrder('room-cont', 'wo-orphan');
  assert.equal(orphanWo.blockedAsWork.state, 'pending_ledger_audit');
  assert.equal(orphanWo.blockedAsWork.blockerType, 'untrusted_ledger_hold');
  assert.ok(orphanWo.blockedAsWork.owner);
  assert.ok(orphanWo.blockedAsWork.nextCheckAt);
  assert.equal(orphanWo.blockedAsWork.sideEffectsSuspended, true);
  assert.equal(orphanWo.boundedPivot?.count || 0, 0);

  // Side effects must stay suspended on untrusted ledger!
  let replayedSideEffect = false;
  const orphanComp = await executeBlockedCompensation({
    store,
    roomId: 'room-cont',
    workOrderId: 'wo-orphan',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'orphan-comp-1',
    executor: () => { replayedSideEffect = true; },
    nowMs,
  });
  assert.equal(orphanComp.ok, false);
  assert.equal(orphanComp.code, 'UNTRUSTED_LEDGER_SIDE_EFFECTS_SUSPENDED');
  assert.equal(replayedSideEffect, false);

  // Tampered ledger digest detection: illegally resetting verificationAttempts on wo-root to 0!
  await store.mutateWorkOrder('room-cont', 'wo-root', () => ({ patch: { verificationAttempts: 0 } }));
  const tamperCheck = await resolveTrustedBudgetLineage(store, await store.getWorkOrder('room-cont', 'wo-root'));
  assert.equal(tamperCheck.trusted, false);
  assert.equal(tamperCheck.reasonCode, 'LEDGER_ATTEMPTS_REGRESSED');
});

// ---------------------------------------------------------------------------
// Test 5: Preserving #49 Dedup, 30-Minute Cooldown, 3-Retry Cap,
// First Handling vs Actual Compensation Separation, and Host Auth Boundaries
// ---------------------------------------------------------------------------

test('Red->Green #5: Preserves #49 dedup, 30-min cooldown, 3-retry budget, and DSH+Copilot separate handling vs compensation', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  await seedFixture(store, env, {
    targetHostIds: ['dsh-host', 'copilot-host'],
    nowMs,
  });

  // Unbound host cannot claim or compensate.
  const unboundRes = await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('unbound-host', env),
    body: { blockerType: 'ordinary_blocked', reason: 'Unauthorized host attempt' },
  }), { store, env, now });
  assert.equal(unboundRes.status, 403);
  assert.equal(unboundRes.jsonBody.code, 'HOST_NOT_BOUND');

  // First handling on DSH host
  await handleBlockedTakeover(makeReq('room-baw', 'wo-130', {
    headers: hostHeaders('dsh-host', env),
    body: { blockerType: 'ordinary_blocked', reason: 'Handoff stalled', adapterType: 'dsh' },
  }), { store, env, now });

  // Compensation #1 executed by Copilot host
  let execCount = 0;
  const c1 = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-1',
    hostId: 'copilot-host',
    adapterType: 'copilot-cli',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c1.ok, true);
  assert.equal(c1.executed, true);
  assert.equal(execCount, 1);

  // Same idempotencyKey -> dedup!
  const c1Dup = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-1',
    hostId: 'copilot-host',
    adapterType: 'copilot-cli',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c1Dup.ok, true);
  assert.equal(c1Dup.executed, false);
  assert.equal(c1Dup.suppressedBy, 'idempotency_key');
  assert.equal(execCount, 1);

  // Different idempotencyKey within 30-min cooldown (at +15 min) -> suppressed by #49 cooldown!
  nowMs += 15 * 60_000;
  const c1Cooldown = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-2-early',
    hostId: 'dsh-host',
    adapterType: 'dsh',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c1Cooldown.ok, true);
  assert.equal(c1Cooldown.executed, false);
  assert.equal(c1Cooldown.suppressedBy, 'cooldown_active');
  assert.equal(execCount, 1);

  // After 30-min cooldown expires, attempts 2 and 3 succeed; attempt 4 hits #49 3-retry cap!
  nowMs += 16 * 60_000;
  const c2 = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-2',
    hostId: 'dsh-host',
    adapterType: 'dsh',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c2.executed, true);
  assert.equal(c2.compensation.attemptNumber, 2);

  nowMs += HANDOFF_COOLDOWN_MS + 1000;
  const c3 = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-3',
    hostId: 'copilot-host',
    adapterType: 'copilot-cli',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c3.executed, true);
  assert.equal(c3.compensation.attemptNumber, MAX_HANDOFF_COMPENSATIONS);
  assert.equal(execCount, 3);

  nowMs += HANDOFF_COOLDOWN_MS + 1000;
  const c4 = await executeBlockedCompensation({
    store,
    roomId: 'room-baw',
    workOrderId: 'wo-130',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'comp-4',
    hostId: 'dsh-host',
    adapterType: 'dsh',
    executor: () => { execCount += 1; },
    nowMs,
  });
  assert.equal(c4.ok, false);
  assert.equal(c4.status, 409);
  assert.equal(c4.code, 'HANDOFF_COMPENSATION_EXHAUSTED');
  assert.equal(execCount, 3);

  // Verify firstHandling stayed strictly separate from actualCompensations (DSH first handling + 3 Copilot/DSH compensations).
  const evalFinal = await evaluateBlockedAsWork({ store, roomId: 'room-baw', workOrderId: 'wo-130', nowMs });
  assert.equal(evalFinal.evaluation.firstHandling.adapterType, 'dsh');
  assert.equal(evalFinal.evaluation.firstHandling.initialActionKind, 'register_blocked_takeover');
  assert.equal(evalFinal.evaluation.actualCompensations.length, 3);
  assert.deepEqual(evalFinal.evaluation.actualCompensations.map((c) => c.adapterType), ['copilot-cli', 'dsh', 'copilot-cli']);
});

// ---------------------------------------------------------------------------
// Test 6: Full Store Parity (MemoryStore + AzureStorageStore CAS & Restart)
// ---------------------------------------------------------------------------

for (const storeKind of ['MemoryStore', 'AzureStorageStore(CAS)']) {
  test(`Store Parity [${storeKind}]: end-to-end Blocked-as-Work, concurrent CAS pivot race, restart persistence & payload budget`, async () => {
    const env = makeEnv();
    const store = storeKind === 'MemoryStore' ? new MemoryStore() : createAzureStore();
    let nowMs = BASE_MS;
    const now = () => nowMs;

    const { verifierSession: vs1 } = await seedFixture(store, env, {
      roomId: 'room-parity',
      workOrderId: 'wo-parity',
      status: 'completed',
      verificationStatus: 'verifying',
      verificationRunId: 'vrun-p1',
      verifierHostId: 'dsh-host',
      targetHostIds: ['dsh-host', 'copilot-host'],
      nowMs,
    });

    // 1) Missing evidence -> readonly task -> complete (0 rework consumed)
    const missing = await handleBlockedTakeover(makeReq('room-parity', 'wo-parity', {
      headers: hostHeaders('dsh-host', env),
      body: { blockerType: 'missing_evidence', missingArtifacts: ['diff'], adapterType: 'dsh' },
    }), { store, env, now });
    assert.equal(missing.status, 200);
    const taskId = missing.jsonBody.ack.readonlyEvidenceTaskId;
    assert.ok(taskId);
    const evDone = await handleCompleteEvidenceTask(makeReq('room-parity', 'wo-parity', {
      headers: hostHeaders('copilot-host', env),
      body: { taskId, adapterType: 'copilot-cli', evidenceRefs: EVIDENCE_REFS_1 },
    }), { store, env, now });
    assert.equal(evDone.status, 200);

    // 2) Rejection #1 (DSH)
    const r1 = await handleRecordCriticVerdict(makeReq('room-parity', 'wo-parity', {
      headers: hostHeaders('dsh-host', env),
      body: {
        evidenceId: 'parity-r1',
        verdict: 'rejected',
        designId: DESIGN_A,
        reviewedSha: SHA_1,
        criteriaDigest: CRITERIA_DIGEST,
        repo: REPO,
        generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-p1' },
        evidenceRefs: EVIDENCE_REFS_1,
        evidence: VALID_DESIGN_EVIDENCE,
        verifierSessionId: vs1.sessionId,
        adapterType: 'dsh',
      },
    }), { store, env, now });
    assert.equal(r1.status, 200);
    assert.equal(r1.jsonBody.ack.verificationAttempts, 1);

    // 3) Advance & run concurrent Rejection #2 race on same order (2 distinct evidenceIds racing on vrun-p2)
    nowMs += 60_000;
    const { verifierSession: vs2 } = await advanceDeliveryForRework(store, 'room-parity', 'wo-parity', {
      nextSha: SHA_2,
      nextRunId: 'vrun-p2',
      verifierHostId: 'copilot-host',
      nowMs,
    });
    const [race1, race2] = await Promise.all([
      handleRecordCriticVerdict(makeReq('room-parity', 'wo-parity', {
        headers: hostHeaders('copilot-host', env),
        body: {
          evidenceId: 'parity-r2-a',
          verdict: 'rejected',
          designId: DESIGN_A,
          reviewedSha: SHA_2,
          criteriaDigest: CRITERIA_DIGEST,
          repo: REPO,
          generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-p2' },
          evidenceRefs: EVIDENCE_REFS_2,
          evidence: VALID_DESIGN_EVIDENCE,
          verifierSessionId: vs2.sessionId,
          adapterType: 'copilot-cli',
        },
      }), { store, env, now }),
      handleRecordCriticVerdict(makeReq('room-parity', 'wo-parity', {
        headers: hostHeaders('copilot-host', env),
        body: {
          evidenceId: 'parity-r2-b',
          verdict: 'rejected',
          designId: DESIGN_A,
          reviewedSha: SHA_2,
          criteriaDigest: CRITERIA_DIGEST,
          repo: REPO,
          generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-p2' },
          evidenceRefs: EVIDENCE_REFS_2,
          evidence: VALID_DESIGN_EVIDENCE,
          verifierSessionId: vs2.sessionId,
          adapterType: 'copilot-cli',
        },
      }), { store, env, now }),
    ]);
    const okCount = [race1, race2].filter((r) => r.status === 200).length;
    const conflictCount = [race1, race2].filter((r) => r.status === 409).length;
    assert.equal(okCount, 1, 'Exactly one concurrent same-run Critic verdict must commit');
    assert.equal(conflictCount, 1, 'Second concurrent same-run verdict must be rejected');

    // 4) Simulate restart for AzureStorageStore by mounting a fresh store instance over the exact same Table/Blob backing!
    const readerStore = storeKind === 'MemoryStore' ? store : createAzureStore({ backing: store._backing });
    const reloaded = await readerStore.getWorkOrder('room-parity', 'wo-parity');
    assert.equal(verifyBlockedAsWorkIntegrity(reloaded).trusted, true);
    assert.equal(reloaded.verificationAttempts, 2);
    assert.equal(reloaded.boundedPivot.count, 1);
    assert.equal(reloaded.blockedAsWork.criticLedger.length, 2);
    assert.equal(reloaded.blockedAsWork.firstHandling.adapterType, 'dsh');
    assert.equal(reloaded.blockedAsWork.actualCompensations[0].adapterType, 'copilot-cli');

    // 5) 3rd rejection after simulated restart -> zero new budget!
    nowMs += 60_000;
    const { verifierSession: vs3 } = await advanceDeliveryForRework(readerStore, 'room-parity', 'wo-parity', {
      nextSha: SHA_3,
      nextRunId: 'vrun-p3',
      verifierHostId: 'dsh-host',
      nowMs,
    });
    const r3 = await handleRecordCriticVerdict(makeReq('room-parity', 'wo-parity', {
      headers: ownerHeaders(env),
      body: {
        evidenceId: 'parity-r3',
        verdict: 'rejected',
        designId: DESIGN_A,
        reviewedSha: SHA_3,
        criteriaDigest: CRITERIA_DIGEST,
        repo: REPO,
        generation: { batchAttempt: 1, deliveryKey: '1:2', verificationRunId: 'vrun-p3' },
        evidenceRefs: EVIDENCE_REFS_3,
        evidence: VALID_DESIGN_EVIDENCE,
        verifierSessionId: vs3.sessionId,
      },
    }), { store: readerStore, env, now });
    assert.equal(r3.status, 200);
    assert.equal(r3.jsonBody.boundedPivotClaimed, false);
    assert.equal(r3.jsonBody.boundedPivot.count, 1);
    assert.equal(r3.jsonBody.pivotDecision.reasonCode, 'PIVOT_BUDGET_EXHAUSTED');

    // Verify workOrder payload stays comfortably within the 28,000-char Azure Table budget!
    const persisted = await readerStore.getWorkOrder('room-parity', 'wo-parity');
    assert.ok(JSON.stringify(persisted).length < 24_000, `WorkOrder payload (${JSON.stringify(persisted).length} chars) must stay safely under 28KB Table budget`);
  });
}

// ---------------------------------------------------------------------------
// Test 7: Cyclic Lineage Hold, L3-Restricted Pivot Denial, Pre-existing #49
// Cooldown/Budget Coupling, Verifier Token Auth, Scope Escalation Guard,
// and Real handleVerifyWorkOrder Integration
// ---------------------------------------------------------------------------

test('Red->Green #7: Cyclic lineage hold, L3 pivot denial, #49 handback coupling, readonly scope guard, and handleVerifyWorkOrder integration', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;

  // 7a. Cyclic continuation lineage -> held in owned pending_ledger_audit with zero fresh budget!
  await seedFixture(store, env, { roomId: 'room-cyc', workOrderId: 'wo-cyc-a', nowMs });
  await store.createWorkOrder('room-cyc', {
    workOrderId: 'wo-cyc-b',
    roomId: 'room-cyc',
    title: 'Cyclic B',
    acceptanceCriteria: [...CRITERIA],
    status: 'completed',
    headSha: SHA_1,
    targetHostIds: ['dsh-host'],
    nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    continuationOf: { roomId: 'room-cyc', workOrderId: 'wo-cyc-a' },
    projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  await store.mutateWorkOrder('room-cyc', 'wo-cyc-a', () => ({
    patch: { continuationOf: { roomId: 'room-cyc', workOrderId: 'wo-cyc-b' } },
  }));
  const cycClaim = await claimBlockedWorkOrder({
    store,
    roomId: 'room-cyc',
    workOrderId: 'wo-cyc-a',
    blockerType: 'ordinary_blocked',
    reason: 'Try claiming cyclic lineage',
    nowMs,
  });
  assert.equal(cycClaim.ok, false);
  assert.equal(cycClaim.code, 'UNTRUSTED_LEDGER');
  assert.equal(cycClaim.blockedAsWork.state, 'pending_ledger_audit');
  assert.equal(cycClaim.blockedAsWork.sideEffectsSuspended, true);

  // 7b. L3-restricted work order refuses autonomous Bounded Pivot on 2nd same-design rejection!
  const { verifierSession: vsL3a } = await seedFixture(store, env, {
    roomId: 'room-l3p',
    workOrderId: 'wo-l3p',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-l3-1',
    verifierHostId: 'dsh-host',
    riskTier: 'L3',
    nowMs,
  });
  // Test independent verifier token header auth (rejects wrong token, accepts exact secret).
  const badVerifierToken = await handleRecordCriticVerdict(makeReq('room-l3p', 'wo-l3p', {
    headers: { 'x-hub-verifier-token': 'wrong-secret' },
    body: {
      evidenceId: 'ev-l3-bad-auth',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-l3-1' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vsL3a.sessionId,
    },
  }), { store, env, now });
  assert.equal(badVerifierToken.status, 401);

  const l3r1 = await handleRecordCriticVerdict(makeReq('room-l3p', 'wo-l3p', {
    headers: { 'x-hub-verifier-token': env.HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN },
    body: {
      evidenceId: 'ev-l3-1',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-l3-1' },
      evidenceRefs: EVIDENCE_REFS_1,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vsL3a.sessionId,
    },
  }), { store, env, now });
  assert.equal(l3r1.status, 200);
  nowMs += 60_000;
  const { verifierSession: vsL3b } = await advanceDeliveryForRework(store, 'room-l3p', 'wo-l3p', {
    nextSha: SHA_2,
    nextRunId: 'vrun-l3-2',
    verifierHostId: 'dsh-host',
    nowMs,
  });
  const l3r2 = await handleRecordCriticVerdict(makeReq('room-l3p', 'wo-l3p', {
    headers: { 'x-hub-verifier-token': env.HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN },
    body: {
      evidenceId: 'ev-l3-2',
      verdict: 'rejected',
      designId: DESIGN_A,
      reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST,
      repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-l3-2' },
      evidenceRefs: EVIDENCE_REFS_2,
      evidence: VALID_DESIGN_EVIDENCE,
      verifierSessionId: vsL3b.sessionId,
    },
  }), { store, env, now });
  assert.equal(l3r2.status, 200);
  assert.equal(l3r2.jsonBody.boundedPivotClaimed, false);
  assert.equal(l3r2.jsonBody.boundedPivot.count, 0);
  assert.equal(l3r2.jsonBody.pivotDecision.reasonCode, 'L3_APPROVAL_REQUIRED');
  assert.equal(l3r2.jsonBody.pivotDecision.nextAction.kind, 'await_explicit_l3_approval');

  // 7c. Pre-existing #49 triageParentHandbackAt cooldown & handoffRecovery exhaustion + readonly scope escalation block.
  await seedFixture(store, env, {
    roomId: 'room-49',
    workOrderId: 'wo-49',
    executionMode: 'readonly',
    nowMs,
  });
  await store.mutateWorkOrder('room-49', 'wo-49', () => ({
    patch: {
      triageParentHandbackAt: new Date(nowMs - 10 * 60_000).toISOString(),
      handoffRecovery: { count: 2 },
    },
  }));
  // Readonly scope refuses autopilot escalation AND non-readonly compensation kinds even when actionExecutionMode is omitted.
  const scopeEsc = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'esc-1',
    actionExecutionMode: 'autopilot',
    nowMs,
  });
  assert.equal(scopeEsc.ok, false);
  assert.equal(scopeEsc.code, 'SCOPE_ESCALATION_BLOCKED');

  const readonlyWriteBlocked = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'esc-2-no-mode',
    nowMs,
  });
  assert.equal(readonlyWriteBlocked.ok, false);
  assert.equal(readonlyWriteBlocked.code, 'READONLY_SCOPE_REQUIRED');

  // Within #49's 30-min cooldown from triageParentHandbackAt (10m elapsed -> 20m remaining) -> suppressed!
  const under49Cooldown = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'readonly_triage_wake',
    idempotencyKey: 'c49-1',
    nowMs,
  });
  assert.equal(under49Cooldown.ok, true);
  assert.equal(under49Cooldown.executed, false);
  assert.equal(under49Cooldown.suppressedBy, 'cooldown_active');

  // After #49 cooldown passes, attempt #3 runs (2 -> 3) and syncs handoffRecovery.exhaustedAt; attempt #4 is exhausted!
  nowMs += 25 * 60_000;
  const third49 = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'readonly_triage_wake',
    idempotencyKey: 'c49-3',
    nowMs,
  });
  assert.equal(third49.executed, true);
  assert.equal(third49.compensation.attemptNumber, 3);
  const synced49 = await store.getWorkOrder('room-49', 'wo-49');
  assert.equal(synced49.handoffRecovery.count, 3);
  assert.ok(synced49.handoffRecovery.exhaustedAt);
  nowMs += HANDOFF_COOLDOWN_MS + 1000;
  const fourth49 = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'readonly_triage_wake',
    idempotencyKey: 'c49-4',
    nowMs,
  });
  assert.equal(fourth49.ok, false);
  assert.equal(fourth49.code, 'HANDOFF_COMPENSATION_EXHAUSTED');

  // 7d. Real superMasterVerificationHandlers.handleVerifyWorkOrder integration!
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');
  const { verifierSession: vsInt } = await seedFixture(store, env, {
    roomId: 'room-int',
    workOrderId: 'wo-int',
    status: 'completed',
    verificationStatus: 'verifying',
    verificationRunId: 'vrun-int-1',
    verifierHostId: 'dsh-host',
    nowMs,
  });
  const handlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    sendToUser: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => ({
      hostMap: new Map((await s.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (s) => Boolean(s?.isSuperMaster || s?.kind === 'room'),
    authenticateWorkOrderActor: async () => ({
      ok: true,
      actorType: 'host',
      hostId: 'dsh-host',
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: vsInt,
      delegatedBySuperMaster: true,
    }),
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async () => ({ status: 201, jsonBody: { ok: true } }),
  });

  // Missing inputs through real handleVerifyWorkOrder -> populates blockedAsWork.readonlyEvidenceTask, 0 rework consumed!
  const missingVerify = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-int', workOrderId: 'wo-int' },
    headers: new Headers(),
    json: async () => ({
      verdict: 'rejected',
      evidence: '[CRITIC_MISSING_REQUIRED_INPUTS] Exact-head diff is missing.',
      missingEvidence: ['diff'],
    }),
  });
  assert.equal(missingVerify.status, 200);
  const intWo = await store.getWorkOrder('room-int', 'wo-int');
  assert.equal(intWo.verificationAttempts, 0);
  assert.equal(intWo.blockedAsWork.state, 'awaiting_readonly_evidence');
  assert.equal(intWo.blockedAsWork.readonlyEvidenceTask.readonly, true);
  assert.equal(intWo.blockedAsWork.readonlyEvidenceTask.consumesReworkBudget, false);

  // Tampered blockedAsWork through real handleVerifyWorkOrder -> 409 UNTRUSTED_LEDGER + pending_ledger_audit hold!
  await store.mutateWorkOrder('room-int', 'wo-int', (latest) => ({
    patch: {
      verificationStatus: 'verifying',
      verificationRunId: 'vrun-int-1',
      blockedAsWork: { ...latest.blockedAsWork, ledgerDigest: '0'.repeat(64) },
    },
  }));
  const freshVsInt = await store.updateSession(vsInt.sessionId, { archivedAt: '', hidden: true });
  assert.ok(freshVsInt);
  const tamperedVerify = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-int', workOrderId: 'wo-int' },
    headers: new Headers(),
    json: async () => ({
      verdict: 'rejected',
      evidence: VALID_DESIGN_EVIDENCE,
      eventId: 'evt-tamper-check',
    }),
  });
  assert.equal(tamperedVerify.status, 409);
  assert.equal(tamperedVerify.jsonBody.code, 'UNTRUSTED_LEDGER');
  const heldIntWo = await store.getWorkOrder('room-int', 'wo-int');
  assert.equal(heldIntWo.blockedAsWork.state, 'pending_ledger_audit');
  assert.equal(heldIntWo.blockedAsWork.sideEffectsSuspended, true);
});

// ---------------------------------------------------------------------------
// Test 8: Critic Security & Contract Regression Matrix (All P0/P1/P2 Hardening)
// ---------------------------------------------------------------------------

test('Red->Green #8: Critic hardening — L3 disarm block, 3rd rejection pivot block, L3 root inheritance, non-isolated count guard, compensation bypass guards, lineage sync, anti-tamper & self/ancestor handoff block', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;
  const { buildReworkFailureTakeoverPatch } = require('../src/lib/blockedAsWork');
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');

  // P0-1: Bound host CANNOT disarm an active unapproved L3 human decision gate via internal_conflict takeover!
  await seedFixture(store, env, { roomId: 'room-h1', workOrderId: 'wo-h1', nowMs });
  const l3Open = await handleBlockedTakeover(makeReq('room-h1', 'wo-h1', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision',
      blockerCategory: 'new_secret_or_credential',
      checkedControlPlanes: ['work-order-ledger'],
      whyNotSelfHealable: 'Requires Owner to provision a brand new production credential.',
    },
  }), { store, env, now });
  assert.equal(l3Open.status, 200);
  const hostDisarm = await handleBlockedTakeover(makeReq('room-h1', 'wo-h1', {
    headers: hostHeaders('dsh-host', env),
    body: {
      blockerType: 'internal_conflict',
      internalConflict: { kind: 'append_conflict', recoverable: true },
      adapterType: 'dsh',
    },
  }), { store, env, now });
  assert.equal(hostDisarm.status, 403);
  assert.equal(hostDisarm.jsonBody.code, 'L3_APPROVAL_REQUIRED');
  const postDisarm = await store.getWorkOrder('room-h1', 'wo-h1');
  assert.equal(postDisarm.pendingHumanApproval, true);
  assert.equal(postDisarm.blockedAsWork.state, 'awaiting_human_decision');
  const postDisarmComp = await handleExecuteCompensation(makeReq('room-h1', 'wo-h1', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'handoff_recovery_woken', idempotencyKey: 'h1-sneak', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(postDisarmComp.status, 403);
  assert.equal(postDisarmComp.jsonBody.code, 'L3_APPROVAL_REQUIRED');

  // P0-2: 3rd rejection after A -> B -> A MUST NOT claim a fresh Bounded Pivot!
  const { verifierSession: vsH2a } = await seedFixture(store, env, {
    roomId: 'room-h2', workOrderId: 'wo-h2', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-h2-1', verifierHostId: 'dsh-host', nowMs,
  });
  await handleRecordCriticVerdict(makeReq('room-h2', 'wo-h2', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h2-1', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-h2-1' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsH2a.sessionId,
    },
  }), { store, env, now });
  nowMs += 60_000;
  const { verifierSession: vsH2b } = await advanceDeliveryForRework(store, 'room-h2', 'wo-h2', {
    nextSha: SHA_2, nextRunId: 'vrun-h2-2', verifierHostId: 'dsh-host', nowMs,
  });
  const h2r2 = await handleRecordCriticVerdict(makeReq('room-h2', 'wo-h2', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h2-2', verdict: 'rejected', designId: DESIGN_B, reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-h2-2' },
      evidenceRefs: EVIDENCE_REFS_2, evidence: VALID_DESIGN_EVIDENCE.replace(DESIGN_A, DESIGN_B), verifierSessionId: vsH2b.sessionId,
    },
  }), { store, env, now });
  assert.equal(h2r2.jsonBody.boundedPivotClaimed, false);
  assert.equal(h2r2.jsonBody.pivotDecision.reasonCode, 'DESIGN_ID_MISMATCH');
  nowMs += 60_000;
  const { verifierSession: vsH2c } = await advanceDeliveryForRework(store, 'room-h2', 'wo-h2', {
    nextSha: SHA_3, nextRunId: 'vrun-h2-3', verifierHostId: 'dsh-host', nowMs,
  });
  const h2r3 = await handleRecordCriticVerdict(makeReq('room-h2', 'wo-h2', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h2-3', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_3,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:2', verificationRunId: 'vrun-h2-3' },
      evidenceRefs: EVIDENCE_REFS_3, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsH2c.sessionId,
    },
  }), { store, env, now });
  assert.equal(h2r3.status, 200);
  assert.equal(h2r3.jsonBody.boundedPivotClaimed, false, '3rd rejection after A->B->A must never claim a new Bounded Pivot');
  assert.equal(h2r3.jsonBody.boundedPivot.count, 0);
  assert.equal(h2r3.jsonBody.circuitBreakerTripped, true);
  assert.equal(h2r3.jsonBody.pivotDecision.reasonCode, 'PIVOT_BUDGET_EXHAUSTED');

  // P0-3 & P1-5: L3 root restriction cannot be bypassed by continuation child with riskTier:'L2', AND self/ancestor handoff is forbidden!
  const { verifierSession: vsH3r } = await seedFixture(store, env, {
    roomId: 'room-h3', workOrderId: 'wo-h3-root', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-h3-root', verifierHostId: 'dsh-host', riskTier: 'L3', nowMs,
  });
  await handleRecordCriticVerdict(makeReq('room-h3', 'wo-h3-root', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h3-1', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-h3-root' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsH3r.sessionId,
    },
  }), { store, env, now });
  await store.createWorkOrder('room-h3', {
    workOrderId: 'wo-h3-child', roomId: 'room-h3', title: 'Child L2 default',
    acceptanceCriteria: [...CRITERIA], status: 'completed', headSha: SHA_1, riskTier: 'L2',
    targetHostIds: ['copilot-host'],
    nodes: { 'copilot-host': { hostId: 'copilot-host', workspaceId: 'ws-main', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-h3-child',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'copilot-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'copilot-host': { workspaceId: 'ws-main' } } },
  });
  const vsH3c = await store.createSession({
    sessionId: 'vs_h3_child', hostId: 'copilot-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-h3', targetWorkOrderId: 'wo-h3-child', verificationRunId: 'vrun-h3-child',
  });
  const h3Handoff = await handleHandoffContinuation(makeReq('room-h3', 'wo-h3-root', {
    headers: ownerHeaders(env), body: { targetWorkOrderId: 'wo-h3-child', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(h3Handoff.status, 200);
  assert.equal((await store.getWorkOrder('room-h3', 'wo-h3-child')).riskTier, 'L3', 'L3 riskTier must propagate to continuation child');

  // Ancestor handoff (wo-h3-child -> wo-h3-root) and self-handoff must be rejected with 409 CONTINUATION_CYCLE_FORBIDDEN!
  const ancestorCycle = await handleHandoffContinuation(makeReq('room-h3', 'wo-h3-child', {
    headers: ownerHeaders(env), body: { targetWorkOrderId: 'wo-h3-root', targetHostId: 'dsh-host' },
  }), { store, env, now });
  assert.equal(ancestorCycle.status, 409);
  assert.equal(ancestorCycle.jsonBody.code, 'CONTINUATION_CYCLE_FORBIDDEN');

  const h3r2 = await handleRecordCriticVerdict(makeReq('room-h3', 'wo-h3-child', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h3-2', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-h3-child' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsH3c.sessionId,
    },
  }), { store, env, now });
  assert.equal(h3r2.status, 200);
  assert.equal(h3r2.jsonBody.boundedPivotClaimed, false, 'L3 root must block Bounded Pivot on continuation child');
  assert.equal(h3r2.jsonBody.pivotDecision.reasonCode, 'L3_APPROVAL_REQUIRED');

  // P0-5 & P2-1: Cannot bypass #49 cooldown/cap with kind:'l3_approved_action_executed' without approval or kind:'readonly_evidence_collected', nor run on stopped order!
  await seedFixture(store, env, { roomId: 'room-h5', workOrderId: 'wo-h5', nowMs });
  await store.mutateWorkOrder('room-h5', 'wo-h5', () => ({
    patch: { handoffRecovery: { count: 3, exhaustedAt: new Date(nowMs).toISOString() }, triageParentHandbackAt: new Date(nowMs).toISOString() },
  }));
  const fakeL3Kind = await handleExecuteCompensation(makeReq('room-h5', 'wo-h5', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'l3_approved_action_executed', idempotencyKey: 'bypass-l3-kind', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(fakeL3Kind.status, 403);
  assert.equal(fakeL3Kind.jsonBody.code, 'L3_APPROVAL_REQUIRED');
  const fakeEvKind = await handleExecuteCompensation(makeReq('room-h5', 'wo-h5', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'readonly_evidence_collected', idempotencyKey: 'bypass-ev-kind', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(fakeEvKind.status, 400);
  assert.equal(fakeEvKind.jsonBody.code, 'USE_EVIDENCE_TASK_ENDPOINT');
  await store.mutateWorkOrder('room-h5', 'wo-h5', () => ({ patch: { stoppedAt: new Date(nowMs).toISOString(), status: 'stopped' } }));
  const stoppedComp = await executeBlockedCompensation({
    store, roomId: 'room-h5', workOrderId: 'wo-h5', kind: 'handoff_recovery_woken', idempotencyKey: 'stopped-c', nowMs,
  });
  assert.equal(stoppedComp.status, 409);
  assert.equal(stoppedComp.code, 'WORK_ORDER_INACTIVE');

  // P1-1: claimBlockedWorkOrder on continuation child with lower top-level counters syncs top-level counters without self-corrupting!
  await seedFixture(store, env, { roomId: 'room-h6', workOrderId: 'wo-h6-root', nowMs });
  await store.mutateWorkOrder('room-h6', 'wo-h6-root', () => ({
    patch: { verificationAttempts: 2, boundedPivot: { count: 1, design: DESIGN_A } },
  }));
  await store.createWorkOrder('room-h6', {
    workOrderId: 'wo-h6-child', roomId: 'room-h6', title: 'Stale counters child',
    acceptanceCriteria: [...CRITERIA], status: 'blocked', headSha: SHA_1,
    verificationAttempts: 0, continuationOf: { roomId: 'room-h6', workOrderId: 'wo-h6-root' },
    pivotRoot: { roomId: 'room-h6', workOrderId: 'wo-h6-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'blocked' } },
    projectRepo: { repo: REPO }, configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const childEvClaim = await claimBlockedWorkOrder({
    store, roomId: 'room-h6', workOrderId: 'wo-h6-child', blockerType: 'missing_evidence', missingArtifacts: ['diff'], nowMs,
  });
  assert.equal(childEvClaim.ok, true);
  assert.equal(childEvClaim.workOrder.verificationAttempts, 2);
  assert.equal(childEvClaim.workOrder.boundedPivot.count, 1);
  const childEvComplete = await completeReadonlyEvidenceTask({
    store, roomId: 'room-h6', workOrderId: 'wo-h6-child', taskId: childEvClaim.readonlyEvidenceTask.taskId,
    evidenceRefs: EVIDENCE_REFS_1, nowMs,
  });
  assert.equal(childEvComplete.ok, true, 'Child must remain trusted after claimBlockedWorkOrder sync');

  // P1-3: recordCriticVerdictToLedger rejects unvalidated verdict:'escalated' without genuine L3 boundary!
  const { verifierSession: vsH7 } = await seedFixture(store, env, {
    roomId: 'room-h7', workOrderId: 'wo-h7', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-h7', verifierHostId: 'dsh-host', nowMs,
  });
  const bogusEsc = await handleRecordCriticVerdict(makeReq('room-h7', 'wo-h7', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h7-bogus-esc', verdict: 'escalated', reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-h7' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: 'Internal append conflict, escalating to human!',
      verifierSessionId: vsH7.sessionId,
    },
  }), { store, env, now });
  assert.equal(bogusEsc.status, 409);
  assert.equal(bogusEsc.jsonBody.code, 'L3_BOUNDARY_NOT_MET');

  // P1-4: buildReworkFailureTakeoverPatch NEVER launders tampered ledgers; cleared repo/DoD fails integrity check!
  const tamperTarget = await store.getWorkOrder('room-h7', 'wo-h7');
  const claimH7 = await claimBlockedWorkOrder({ store, roomId: 'room-h7', workOrderId: 'wo-h7', blockerType: 'ordinary_blocked', nowMs });
  const tamperedCopy = structuredClone(claimH7.workOrder);
  tamperedCopy.blockedAsWork.designRejectionCounts = { forged: 99 };
  const reworkPatch = buildReworkFailureTakeoverPatch({ latest: tamperedCopy, conflictStatus: 409, errorCode: 'CONFLICT' });
  assert.equal(reworkPatch.state, 'pending_ledger_audit');
  assert.equal(reworkPatch.sideEffectsSuspended, true);
  assert.equal(verifyBlockedAsWorkIntegrity({ ...tamperedCopy, blockedAsWork: reworkPatch }).trusted, false);

  const clearedRepoDoD = structuredClone(claimH7.workOrder);
  clearedRepoDoD.projectRepo = null;
  clearedRepoDoD.configSnapshot = { executionMode: 'autopilot' };
  clearedRepoDoD.acceptanceCriteria = [];
  assert.equal(verifyBlockedAsWorkIntegrity(clearedRepoDoD).trusted, false);
  assert.equal(tamperTarget.workOrderId, 'wo-h7');

  // P0-4 & P1-2: Non-isolated handleVerifyWorkOrder rejection does NOT poison designRejectionCounts,
  // AND isolated handleVerifyWorkOrder on continuation child validates root lineage & syncs root ledger!
  const { verifierSession: vsH8 } = await seedFixture(store, env, {
    roomId: 'room-h8', workOrderId: 'wo-h8-root', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-h8-root', verifierHostId: 'dsh-host', nowMs,
  });
  let currentActorVerifier = null;
  const h8Handlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    sendToUser: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => ({
      hostMap: new Map((await s.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (s) => Boolean(s?.isSuperMaster || s?.kind === 'room'),
    authenticateWorkOrderActor: async () => ({
      ok: true,
      actorType: currentActorVerifier ? 'host' : 'member',
      hostId: currentActorVerifier ? 'dsh-host' : '',
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: currentActorVerifier,
      delegatedBySuperMaster: true,
    }),
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async () => ({ status: 201, jsonBody: { ok: true } }),
  });

  // Non-isolated rejection through handleVerifyWorkOrder must NOT increment designRejectionCounts[DESIGN_A].
  const nonIsoRej = await h8Handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-h8', workOrderId: 'wo-h8-root' },
    headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, eventId: 'ev-non-iso-1' }),
  });
  assert.equal(nonIsoRej.status, 200);
  const afterNonIso = await store.getWorkOrder('room-h8', 'wo-h8-root');
  assert.equal(afterNonIso.blockedAsWork.designRejectionCounts[DESIGN_A] || 0, 0, 'Non-isolated rejection must not increment designRejectionCounts');

  // Fresh order for cross-path (handleVerifyWorkOrder on child -> syncs root -> recordCriticVerdictToLedger #2 sees rejection #1!).
  await seedFixture(store, env, {
    roomId: 'room-h9', workOrderId: 'wo-h9-root', status: 'completed', verificationStatus: 'pending_delivery',
    verificationRunId: 'vrun-h9-0', verifierHostId: 'dsh-host', nowMs,
  });
  await store.createWorkOrder('room-h9', {
    workOrderId: 'wo-h9-child', roomId: 'room-h9', title: 'Child cross-path',
    acceptanceCriteria: [...CRITERIA], status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-h9', workOrderId: 'wo-h9-root' },
    pivotRoot: { roomId: 'room-h9', workOrderId: 'wo-h9-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-h9-1',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vsH9c1 = await store.createSession({
    sessionId: 'vs_h9_c1', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-h9', targetWorkOrderId: 'wo-h9-child', verificationRunId: 'vrun-h9-1',
  });
  currentActorVerifier = vsH9c1;
  const isoChildRej1 = await h8Handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-h9', workOrderId: 'wo-h9-child' },
    headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, evidenceId: 'ev-h9-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(isoChildRej1.status, 200);
  const h9RootAfter1 = await store.getWorkOrder('room-h9', 'wo-h9-root');
  assert.equal(h9RootAfter1.verificationAttempts, 1, 'handleVerifyWorkOrder on continuation child must sync root verificationAttempts');
  assert.equal(h9RootAfter1.blockedAsWork.designRejectionCounts[DESIGN_A], 1, 'handleVerifyWorkOrder on continuation child must sync root designRejectionCounts');

  // Now Rejection #2 via recordCriticVerdictToLedger sees synced Rejection #1 on root and claims the unique Bounded Pivot!
  nowMs += 60_000;
  const { verifierSession: vsH9c2 } = await advanceDeliveryForRework(store, 'room-h9', 'wo-h9-child', {
    nextSha: SHA_2, nextRunId: 'vrun-h9-2', verifierHostId: 'copilot-host', nowMs,
  });
  const isoChildRej2 = await handleRecordCriticVerdict(makeReq('room-h9', 'wo-h9-child', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-h9-2', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-h9-2' },
      evidenceRefs: EVIDENCE_REFS_2, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsH9c2.sessionId,
    },
  }), { store, env, now });
  assert.equal(isoChildRej2.status, 200);
  assert.equal(isoChildRej2.jsonBody.verificationAttempts, 2);
  assert.equal(isoChildRej2.jsonBody.boundedPivotClaimed, true, 'Root synced from handleVerifyWorkOrder must connect cleanly to recordCriticVerdictToLedger');
  assert.equal(vsH8.sessionId.startsWith('vs_'), true);
});

// ---------------------------------------------------------------------------
// Test 9: Second-Round Critic Concurrency, Scoped L3, Self-Root Handoff &
// Missing-Evidence Scope Hardening Regression Matrix
// ---------------------------------------------------------------------------

test('Red->Green #9: CAS retry idempotency, concurrent continuation sync integrity, scoped L3 / humanDecisionPatch / L3 root compensation guards, untrusted riskTier rejection, child escalation persistence, self-root handoff & missing-evidence readonly lock', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;
  const { humanDecisionPatch, hasHumanBoundary } = require('../src/lib/humanBoundaryGate');
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');

  // 9a. Scoped L3 approval ('readonly_audit_check') CANNOT be disarmed by /takeover to run 'rework_dispatched'!
  await seedFixture(store, env, { roomId: 'room-s9a', workOrderId: 'wo-s9a', nowMs });
  await handleBlockedTakeover(makeReq('room-s9a', 'wo-s9a', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision',
      blockerCategory: 'new_secret_or_credential',
      checkedControlPlanes: ['work-order-ledger'],
      whyNotSelfHealable: 'Requires Owner to provision a production signing secret.',
    },
  }), { store, env, now });
  const scopedApp = await handleRecordL3Approval(makeReq('room-s9a', 'wo-s9a', {
    headers: ownerHeaders(env),
    body: { approvedHeadSha: SHA_1, approvedActionKind: 'readonly_audit_check' },
  }), { store, env, now });
  assert.equal(scopedApp.status, 200);
  // Narrow approval must NOT unlock /takeover to clear the L3 gate!
  const disarmAfterScoped = await handleBlockedTakeover(makeReq('room-s9a', 'wo-s9a', {
    headers: hostHeaders('dsh-host', env),
    body: { blockerType: 'ordinary_blocked', reason: 'Try clearing L3 after narrow approval', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(disarmAfterScoped.status, 403);
  assert.equal(disarmAfterScoped.jsonBody.code, 'L3_APPROVAL_REQUIRED');
  // Unapproved write kind stays blocked, while the explicitly approved kind succeeds!
  const reworkBlocked = await handleExecuteCompensation(makeReq('room-s9a', 'wo-s9a', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'rework_dispatched', idempotencyKey: 's9a-rework', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(reworkBlocked.status, 403);
  assert.equal(reworkBlocked.jsonBody.code, 'L3_APPROVAL_REQUIRED');
  const auditAllowed = await handleExecuteCompensation(makeReq('room-s9a', 'wo-s9a', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'readonly_audit_check', idempotencyKey: 's9a-audit', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(auditAllowed.status, 200);
  assert.equal(auditAllowed.jsonBody.executed, true);

  // 9b. Active humanDecisionPatch (escalationTier='needs_human_decision' without pendingHumanApproval) CANNOT be disarmed by internal_conflict!
  await seedFixture(store, env, { roomId: 'room-s9b', workOrderId: 'wo-s9b', nowMs });
  await store.mutateWorkOrder('room-s9b', 'wo-s9b', () => ({
    patch: humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Needs new paid resource.' }),
  }));
  const disarmHdp = await handleBlockedTakeover(makeReq('room-s9b', 'wo-s9b', {
    headers: hostHeaders('dsh-host', env),
    body: { blockerType: 'internal_conflict', internalConflict: { kind: 'append_conflict', recoverable: true }, adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(disarmHdp.status, 403);
  assert.equal(disarmHdp.jsonBody.code, 'L3_APPROVAL_REQUIRED');
  assert.equal(hasHumanBoundary(await store.getWorkOrder('room-s9b', 'wo-s9b')), true);

  // 9c. Stale open readonlyEvidenceTask superseded by l3_human_decision CANNOT overwrite awaiting_human_decision!
  await seedFixture(store, env, { roomId: 'room-s9c', workOrderId: 'wo-s9c', nowMs });
  const openEv = await claimBlockedWorkOrder({
    store, roomId: 'room-s9c', workOrderId: 'wo-s9c', blockerType: 'missing_evidence', missingArtifacts: ['diff'], nowMs,
  });
  await handleBlockedTakeover(makeReq('room-s9c', 'wo-s9c', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision',
      blockerCategory: 'new_secret_or_credential',
      checkedControlPlanes: ['host'],
      whyNotSelfHealable: 'Needs explicit Owner secret provisioning.',
    },
  }), { store, env, now });
  const staleComplete = await completeReadonlyEvidenceTask({
    store, roomId: 'room-s9c', workOrderId: 'wo-s9c', taskId: openEv.readonlyEvidenceTask.taskId,
    evidenceRefs: EVIDENCE_REFS_1, nowMs,
  });
  assert.equal(staleComplete.ok, false);
  assert.equal(staleComplete.status, 403);
  assert.equal((await store.getWorkOrder('room-s9c', 'wo-s9c')).blockedAsWork.state, 'awaiting_human_decision');

  // 9d. Caller-supplied body.riskTier='L3' on an L2 order MUST NOT bypass evaluateHumanBoundaryGate!
  await seedFixture(store, env, { roomId: 'room-s9d', workOrderId: 'wo-s9d', riskTier: 'L2', pendingHumanApproval: false, nowMs });
  const spoofRisk = await handleBlockedTakeover(makeReq('room-s9d', 'wo-s9d', {
    headers: hostHeaders('dsh-host', env),
    body: { blockerType: 'l3_human_decision', blockerCategory: 'l3_human_approval', riskTier: 'L3', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(spoofRisk.status, 409);
  assert.equal(spoofRisk.jsonBody.code, 'L3_BOUNDARY_NOT_MET');

  // 9e. Continuation child of L3 root (created directly without /handoff) CANNOT bypass executeBlockedCompensation!
  await seedFixture(store, env, { roomId: 'room-s9e', workOrderId: 'wo-s9e-root', riskTier: 'L3', pendingHumanApproval: true, nowMs });
  await store.createWorkOrder('room-s9e', {
    workOrderId: 'wo-s9e-child', roomId: 'room-s9e', title: 'Direct L2 child of L3 root',
    acceptanceCriteria: [...CRITERIA], status: 'blocked', headSha: SHA_1, riskTier: 'L2',
    continuationOf: { roomId: 'room-s9e', workOrderId: 'wo-s9e-root' },
    pivotRoot: { roomId: 'room-s9e', workOrderId: 'wo-s9e-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'blocked' } },
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const l3RootCompBlock = await handleExecuteCompensation(makeReq('room-s9e', 'wo-s9e-child', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'rework_dispatched', idempotencyKey: 's9e-sneak', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(l3RootCompBlock.status, 403);
  assert.equal(l3RootCompBlock.jsonBody.code, 'L3_APPROVAL_REQUIRED');

  // 9f. Genuine verdict:'escalated' on continuation child persists escalationTier/pendingHumanApproval on child AND propagates to root!
  await seedFixture(store, env, { roomId: 'room-s9f', workOrderId: 'wo-s9f-root', status: 'completed', nowMs });
  await store.createWorkOrder('room-s9f', {
    workOrderId: 'wo-s9f-child', roomId: 'room-s9f', title: 'Escalating child',
    acceptanceCriteria: [...CRITERIA], status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-s9f', workOrderId: 'wo-s9f-root' },
    pivotRoot: { roomId: 'room-s9f', workOrderId: 'wo-s9f-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-s9f',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vsS9f = await store.createSession({
    sessionId: 'vs_s9f', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-s9f', targetWorkOrderId: 'wo-s9f-child', verificationRunId: 'vrun-s9f',
  });
  const childEsc = await handleRecordCriticVerdict(makeReq('room-s9f', 'wo-s9f-child', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-s9f-esc', verdict: 'escalated', reviewedSha: SHA_1, criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-s9f' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: 'Requires new paid Azure Redis cluster.',
      blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure-portal'],
      whyNotSelfHealable: 'Requires provisioning a new paid cloud resource outside existing budget.',
      verifierSessionId: vsS9f.sessionId,
    },
  }), { store, env, now });
  assert.equal(childEsc.status, 200);
  const escChild = await store.getWorkOrder('room-s9f', 'wo-s9f-child');
  const escRoot = await store.getWorkOrder('room-s9f', 'wo-s9f-root');
  assert.equal(hasHumanBoundary(escChild), true);
  assert.equal(escChild.pendingHumanApproval, true);
  assert.equal(escChild.escalationTier, 'needs_human_decision');
  assert.equal(escRoot.pendingHumanApproval, true);
  assert.equal(escRoot.blockedAsWork.state, 'awaiting_human_decision');

  await store.mutateWorkOrder('room-s9f', 'wo-s9f-root', () => ({
    patch: { verificationStatus: 'superseded', archivedAt: new Date(nowMs).toISOString() },
  }));
  const secondRun = 'vrun-s9f-replacement';
  const replacementId = 'wo-s9f-replacement';
  await store.createWorkOrder('room-s9f', {
    ...escChild, workOrderId: replacementId, verificationStatus: 'verifying', verificationRunId: secondRun,
    blockedAsWork: undefined, escalationTier: '', pendingHumanApproval: false, verificationAlertPending: false,
  });
  const secondVerifier = await store.createSession({
    sessionId: 'vs_s9f_replacement', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-s9f', targetWorkOrderId: replacementId, verificationRunId: secondRun,
  });
  const secondEscalation = await handleRecordCriticVerdict(makeReq('room-s9f', replacementId, {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-s9f-replacement', verdict: 'escalated', reviewedSha: SHA_1, criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: secondRun },
      evidenceRefs: EVIDENCE_REFS_1, evidence: 'Requires new paid Azure Redis cluster.',
      blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure-portal'],
      whyNotSelfHealable: 'Requires provisioning a new paid cloud resource outside existing budget.',
      verifierSessionId: secondVerifier.sessionId,
    },
  }), { store, env, now });
  assert.equal(secondEscalation.status, 200);
  assert.equal((await store.getWorkOrder('room-s9f', replacementId)).pendingHumanApproval, true);
  const retiredRoot = await store.getWorkOrder('room-s9f', 'wo-s9f-root');
  assert.equal(retiredRoot.verificationStatus, 'superseded');
  assert.equal(retiredRoot.pendingHumanApproval, false);
  assert.equal(retiredRoot.escalationTier, '');
  assert.equal(retiredRoot.blockedAsWork.state, 'resolved');
  assert.equal(retiredRoot.blockedAsWork.criticLedgerTotalCount, escRoot.blockedAsWork.criticLedgerTotalCount + 1);
  assert.deepEqual(retiredRoot.blockedAsWork.criticLedger[0], escRoot.blockedAsWork.criticLedger[0]);
  assert.equal(retiredRoot.blockedAsWork.receiptIndex['ev-s9f-replacement'].effectiveVerdict, 'escalated');
  assert.equal(verifyBlockedAsWorkIntegrity(retiredRoot).trusted, true);

  // 9g. Production standalone target work order with self-pointing pivotRoot succeeds in /handoff!
  await seedFixture(store, env, { roomId: 'room-s9g', workOrderId: 'wo-s9g-src', nowMs });
  await store.createWorkOrder('room-s9g', {
    workOrderId: 'wo-s9g-tgt', roomId: 'room-s9g', title: 'Production standalone target',
    acceptanceCriteria: [...CRITERIA], status: 'blocked', headSha: SHA_1,
    pivotRoot: { roomId: 'room-s9g', workOrderId: 'wo-s9g-tgt' }, // matches sessions.js:5584!
    targetHostIds: ['copilot-host'], nodes: { 'copilot-host': { hostId: 'copilot-host', workspaceId: 'ws-main', status: 'blocked' } },
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'copilot-host': { workspaceId: 'ws-main' } } },
  });
  const selfRootHandoff = await handleHandoffContinuation(makeReq('room-s9g', 'wo-s9g-src', {
    headers: ownerHeaders(env), body: { targetWorkOrderId: 'wo-s9g-tgt', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(selfRootHandoff.status, 200, 'Standalone work order with self-pointing pivotRoot must succeed in /handoff');

  // 9h. handleVerifyWorkOrder: (i) missing-evidence narrows authorizationScope to readonlyOnly blocking rework_dispatched;
  // (ii) child CAS retry does NOT double-count; (iii) concurrent sibling continuation preserves ledger integrity & writes child run_verdict_lock key!
  const { verifierSession: vsS9hRoot } = await seedFixture(store, env, {
    roomId: 'room-s9h', workOrderId: 'wo-s9h-root', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-s9h-root', verifierHostId: 'dsh-host', nowMs,
  });
  await store.createWorkOrder('room-s9h', {
    workOrderId: 'wo-s9h-c1', roomId: 'room-s9h', title: 'Child 1',
    acceptanceCriteria: [...CRITERIA], status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-s9h', workOrderId: 'wo-s9h-root' },
    pivotRoot: { roomId: 'room-s9h', workOrderId: 'wo-s9h-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-s9h-c1',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  await store.createWorkOrder('room-s9h', {
    workOrderId: 'wo-s9h-c2', roomId: 'room-s9h', title: 'Child 2',
    acceptanceCriteria: [...CRITERIA], status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-s9h', workOrderId: 'wo-s9h-root' },
    pivotRoot: { roomId: 'room-s9h', workOrderId: 'wo-s9h-root' },
    targetHostIds: ['copilot-host'], nodes: { 'copilot-host': { hostId: 'copilot-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-s9h-c2',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'copilot-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vsC1 = await store.createSession({
    sessionId: 'vs_s9h_c1', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-s9h', targetWorkOrderId: 'wo-s9h-c1', verificationRunId: 'vrun-s9h-c1',
  });
  const vsC2 = await store.createSession({
    sessionId: 'vs_s9h_c2', hostId: 'copilot-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-s9h', targetWorkOrderId: 'wo-s9h-c2', verificationRunId: 'vrun-s9h-c2',
  });

  // Force a benign CAS conflict on wo-s9h-c1 after root commits once to verify zero double-counting on child retry!
  let injectedRetry = false;
  const origMutate = store.mutateWorkOrder.bind(store);
  store.mutateWorkOrder = async (rid, wid, mutator, opts) => origMutate(rid, wid, async (snap) => {
    const out = await mutator(snap);
    if (!injectedRetry && rid === 'room-s9h' && wid === 'wo-s9h-c1' && out?.patch?.blockedAsWork) {
      injectedRetry = true;
      // Bump version of wo-s9h-c1 externally so MemoryStore retries the child mutator once!
      await origMutate(rid, wid, () => ({ patch: { lastProgressAt: new Date(nowMs).toISOString() } }));
    }
    return out;
  }, opts);

  let activeVs = vsS9hRoot;
  const s9hHandlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    sendToUser: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => ({
      hostMap: new Map((await s.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (s) => Boolean(s?.isSuperMaster || s?.kind === 'room'),
    authenticateWorkOrderActor: async () => ({
      ok: true, actorType: 'host', hostId: activeVs.hostId,
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: activeVs, delegatedBySuperMaster: true,
    }),
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async () => ({ status: 201, jsonBody: { ok: true } }),
  });

  // (i) Missing inputs through handleVerifyWorkOrder must narrow authorizationScope so rework_dispatched fails closed!
  const s9hMissing = await s9hHandlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-s9h', workOrderId: 'wo-s9h-root' },
    headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: '[CRITIC_MISSING_REQUIRED_INPUTS] Need exact-head diff.' }),
  });
  assert.equal(s9hMissing.status, 200);
  const compDuringMissing = await handleExecuteCompensation(makeReq('room-s9h', 'wo-s9h-root', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'rework_dispatched', idempotencyKey: 's9h-missing-write', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(compDuringMissing.status, 403);
  assert.equal(compDuringMissing.jsonBody.code, 'READONLY_SCOPE_REQUIRED');

  // (ii) Child CAS retry during handleVerifyWorkOrder must NOT double-count or trip circuit breaker!
  activeVs = vsC1;
  const c1Res = await s9hHandlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-s9h', workOrderId: 'wo-s9h-c1' },
    headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, evidenceId: 'ev-s9h-c1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(injectedRetry, true, 'CAS retry must have been triggered');
  assert.equal(c1Res.status, 200);
  assert.equal(c1Res.jsonBody.verificationAttempts, 1, 'CAS retry must not double-count rejection #1');
  assert.equal(c1Res.jsonBody.escalatedByCircuitBreaker, false);
  const rootAfterC1 = await store.getWorkOrder('room-s9h', 'wo-s9h-root');
  assert.equal(rootAfterC1.verificationAttempts, 1);
  assert.equal(rootAfterC1.blockedAsWork.criticLedger.length, 1);
  assert.ok(rootAfterC1.blockedAsWork.receiptIndex['run:room-s9h:wo-s9h-c1:g:1:0:vrun-s9h-c1'], 'Root must record child run_verdict_lock key');

  // (iii) Sibling continuation wo-s9h-c2 rejection via recordCriticVerdictToLedger advances cleanly to 2 and preserves integrity on root + both children!
  store.mutateWorkOrder = origMutate;
  const c2Res = await handleRecordCriticVerdict(makeReq('room-s9h', 'wo-s9h-c2', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-s9h-c2', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-s9h-c2' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vsC2.sessionId,
    },
  }), { store, env, now });
  assert.equal(c2Res.status, 200);
  assert.equal(c2Res.jsonBody.verificationAttempts, 2);
  assert.equal(c2Res.jsonBody.boundedPivotClaimed, true);
  assert.equal(verifyBlockedAsWorkIntegrity(await store.getWorkOrder('room-s9h', 'wo-s9h-root')).trusted, true);
  assert.equal(verifyBlockedAsWorkIntegrity(await store.getWorkOrder('room-s9h', 'wo-s9h-c2')).trusted, true);
});

// ---------------------------------------------------------------------------
// Test 10: Round-3 Critic Concurrency, Retry Routing & humanDecisionPatch
// Hardening Regression Matrix
// ---------------------------------------------------------------------------

test('Red->Green #10: Atomic root CAS breaker & pivot race, root tamper TOCTOU zero-mutation, circuit-breaker/non-isolated/unified-L3 CAS retries, and humanDecisionPatch guards', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;
  const { humanDecisionPatch, hasHumanBoundary } = require('../src/lib/humanBoundaryGate');
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');

  const buildHandlers = (s, { getActor, onAppend, onNotifyGroup } = {}) => createSuperMasterVerificationHandlers({
    getStore: () => s,
    sendToGroup: async (payload) => { if (onNotifyGroup) onNotifyGroup(payload); return { sent: true }; },
    sendToUser: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (st) => ({
      hostMap: new Map((await st.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await st.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (sess) => Boolean(sess?.isSuperMaster || sess?.kind === 'room'),
    authenticateWorkOrderActor: async (req) => getActor(req),
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async (req) => { if (onAppend) onAppend(req.params.workOrderId); return { status: 201, jsonBody: { ok: true } }; },
  });

  // 10a. Concurrent 2-rejection race on sibling continuations from root.verificationAttempts === 0 trips breaker on 2nd child!
  await seedFixture(store, env, { roomId: 'room-10a', workOrderId: 'wo-10a-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  const makeChild10 = async (rid, rootId, cid, runId, extra = {}) => {
    await store.createWorkOrder(rid, {
      workOrderId: cid, roomId: rid, title: cid, acceptanceCriteria: [...CRITERIA],
      status: 'completed', headSha: SHA_1,
      continuationOf: { roomId: rid, workOrderId: rootId },
      pivotRoot: { roomId: rid, workOrderId: rootId },
      targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', workspaceId: 'ws-main', status: 'completed' } },
      batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: runId,
      verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
      createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
      configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'dsh-host': { workspaceId: 'ws-main' } } },
      ...extra,
    });
    return runId
      ? store.createSession({
        sessionId: `vs_${cid}_${runId}`, hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
        sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: rid, targetWorkOrderId: cid, verificationRunId: runId,
      })
      : null;
  };
  const vs10a1 = await makeChild10('room-10a', 'wo-10a-root', 'wo-10a-c1', 'vrun-10a-1');
  const vs10a2 = await makeChild10('room-10a', 'wo-10a-root', 'wo-10a-c2', 'vrun-10a-2');
  const reworks10a = [];
  const h10a = buildHandlers(store, {
    getActor: (req) => ({
      ok: true, actorType: 'host', hostId: 'dsh-host',
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: req.params.workOrderId === 'wo-10a-c1' ? vs10a1 : vs10a2,
      delegatedBySuperMaster: true,
    }),
    onAppend: (wid) => reworks10a.push(wid),
  });
  const [res10a1, res10a2] = await Promise.all([
    h10a.handleVerifyWorkOrder({
      params: { sessionId: 'room-10a', workOrderId: 'wo-10a-c1' }, headers: new Headers(),
      json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Defect 1.', evidenceId: 'ev-10a-1', evidenceRefs: EVIDENCE_REFS_1 }),
    }),
    h10a.handleVerifyWorkOrder({
      params: { sessionId: 'room-10a', workOrderId: 'wo-10a-c2' }, headers: new Headers(),
      json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Defect 2.', evidenceId: 'ev-10a-2', evidenceRefs: EVIDENCE_REFS_1 }),
    }),
  ]);
  assert.equal(res10a1.status, 200);
  assert.equal(res10a2.status, 200);
  const breakers10a = [res10a1, res10a2].filter((r) => r.jsonBody.escalatedByCircuitBreaker === true);
  assert.equal(breakers10a.length, 1, 'Second concurrent rejection must trip the 2-rejection circuit breaker');
  assert.equal(reworks10a.length, 1, 'Only rejection #1 may dispatch automatic rework');

  // 10b. Concurrent pivot race (root.attempts=1) & root tamper TOCTOU zero-mutation:
  await seedFixture(store, env, { roomId: 'room-10b', workOrderId: 'wo-10b-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-10b', 'wo-10b-root', () => ({
    patch: {
      verificationAttempts: 1,
      verificationHistory: [{
        verdict: 'rejected', isolatedVerifier: true,
        internalDesignReview: { finding: 'internal_design_bottleneck', design: DESIGN_A, alternative: 'x'.repeat(24), boundary: [...LOSSLESS_BOUNDARY_INVARIANTS] },
      }],
    },
  }));
  const vs10b1 = await makeChild10('room-10b', 'wo-10b-root', 'wo-10b-c1', 'vrun-10b-1');
  const vs10b2 = await makeChild10('room-10b', 'wo-10b-root', 'wo-10b-c2', 'vrun-10b-2');
  const reworks10b = [];
  const h10b = buildHandlers(store, {
    getActor: (req) => ({
      ok: true, actorType: 'host', hostId: 'dsh-host',
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: req.params.workOrderId === 'wo-10b-c1' ? vs10b1 : vs10b2,
      delegatedBySuperMaster: true,
    }),
    onAppend: (wid) => reworks10b.push(wid),
  });
  // Commit c2 first (non-pivot defect -> root attempts=2), then c1 (with DESIGN_EVIDENCE) must NOT claim pivot on 3rd rejection!
  const res10b2 = await h10b.handleVerifyWorkOrder({
    params: { sessionId: 'room-10b', workOrderId: 'wo-10b-c2' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Non-pivot defect.', evidenceId: 'ev-10b-2', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(res10b2.jsonBody.escalatedByCircuitBreaker, true);
  const res10b1 = await h10b.handleVerifyWorkOrder({
    params: { sessionId: 'room-10b', workOrderId: 'wo-10b-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, evidenceId: 'ev-10b-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(res10b1.jsonBody.escalatedByCircuitBreaker, true, '3rd rejection must not claim a Bounded Pivot');
  assert.equal((await store.getWorkOrder('room-10b', 'wo-10b-root')).boundedPivot?.count || 0, 0);
  assert.equal(reworks10b.length, 0);

  // Root tamper TOCTOU: tampering root between lineageCheck and root CAS must fail with 409 UNTRUSTED_LEDGER and leave root.boundedPivot untouched!
  await seedFixture(store, env, { roomId: 'room-10t', workOrderId: 'wo-10t-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await claimBlockedWorkOrder({ store, roomId: 'room-10t', workOrderId: 'wo-10t-root', blockerType: 'ordinary_blocked', nowMs });
  await store.mutateWorkOrder('room-10t', 'wo-10t-root', (latest) => ({
    patch: {
      verificationAttempts: 1,
      verificationHistory: [{
        verdict: 'rejected', isolatedVerifier: true,
        internalDesignReview: { finding: 'internal_design_bottleneck', design: DESIGN_A, alternative: 'x'.repeat(24), boundary: [...LOSSLESS_BOUNDARY_INVARIANTS] },
      }],
      blockedAsWork: { ...latest.blockedAsWork, cumulativeRejections: 1, ledgerDigest: require('../src/lib/blockedAsWork').computeBudgetLedgerDigest({ ...latest.blockedAsWork, cumulativeRejections: 1 }) },
    },
  }));
  const vs10t = await makeChild10('room-10t', 'wo-10t-root', 'wo-10t-c1', 'vrun-10t-1');
  let tamperedOnSync = false;
  const origMut10t = store.mutateWorkOrder.bind(store);
  store.mutateWorkOrder = async (rid, wid, mutator, opts) => {
    if (!tamperedOnSync && rid === 'room-10t' && wid === 'wo-10t-root') {
      tamperedOnSync = true;
      await origMut10t(rid, wid, (r) => ({ patch: { blockedAsWork: { ...r.blockedAsWork, ledgerDigest: '0'.repeat(64) } } }));
    }
    return origMut10t(rid, wid, mutator, opts);
  };
  const h10t = buildHandlers(store, {
    getActor: () => ({
      ok: true, actorType: 'host', hostId: 'dsh-host',
      member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
      verifierSession: vs10t, delegatedBySuperMaster: true,
    }),
  });
  const toctouRes = await h10t.handleVerifyWorkOrder({
    params: { sessionId: 'room-10t', workOrderId: 'wo-10t-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, evidenceId: 'ev-10t-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  store.mutateWorkOrder = origMut10t;
  assert.equal(toctouRes.status, 409);
  assert.equal(toctouRes.jsonBody.code, 'UNTRUSTED_LEDGER');
  assert.equal((await store.getWorkOrder('room-10t', 'wo-10t-root')).boundedPivot?.count || 0, 0, 'Tampered root must not be mutated with boundedPivot');

  // 10c. Child CAS retries preserve: (i) lead-triage routing on breaker, (ii) no false breaker when verificationRunId==='', (iii) escalated verdict + notification on unifiedNeedsL3Approval!
  const retryStore = new MemoryStore();
  await seedFixture(retryStore, env, { roomId: 'room-10c', workOrderId: 'wo-10c-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await retryStore.mutateWorkOrder('room-10c', 'wo-10c-root', () => ({ patch: { verificationAttempts: 1 } }));
  const makeRetryChild = async (cid, runId, extra = {}) => {
    await retryStore.createWorkOrder('room-10c', {
      workOrderId: cid, roomId: 'room-10c', title: cid, acceptanceCriteria: [...CRITERIA],
      status: 'completed', headSha: SHA_1,
      continuationOf: { roomId: 'room-10c', workOrderId: 'wo-10c-root' },
      pivotRoot: { roomId: 'room-10c', workOrderId: 'wo-10c-root' },
      targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', workspaceId: 'ws-main', status: 'completed' } },
      batchAttempt: 1, appends: [], verificationStatus: runId ? 'verifying' : 'pending_verification', verificationRunId: runId,
      verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: runId ? 'dsh-host' : '',
      createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
      configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'dsh-host': { workspaceId: 'ws-main' } } },
      ...extra,
    });
    return runId
      ? retryStore.createSession({
        sessionId: `vs_${cid}`, hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
        sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-10c', targetWorkOrderId: cid, verificationRunId: runId,
      })
      : null;
  };
  const vs10cBreaker = await makeRetryChild('wo-10c-brk', 'vrun-10c-brk');
  const injectedSet = new Set();
  const rawMutate = retryStore.mutateWorkOrder.bind(retryStore);
  retryStore.mutateWorkOrder = async (rid, wid, mutator, opts) => rawMutate(rid, wid, async (snap) => {
    const out = await mutator(snap);
    if (!injectedSet.has(wid) && wid !== 'wo-10c-root' && wid !== 'wo-10c-root2' && out?.patch?.blockedAsWork) {
      injectedSet.add(wid);
      await rawMutate(rid, wid, () => ({ patch: { lastProgressAt: new Date(nowMs).toISOString() } }));
    }
    return out;
  }, opts);

  const notifications10c = [];
  let actor10c = null;
  const h10c = buildHandlers(retryStore, {
    getActor: () => actor10c,
    onNotifyGroup: (payload) => notifications10c.push(payload),
  });

  // (i) Circuit-breaker CAS retry must preserve triageState / triageHistory!
  actor10c = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs10cBreaker, delegatedBySuperMaster: true,
  };
  const brkRes = await h10c.handleVerifyWorkOrder({
    params: { sessionId: 'room-10c', workOrderId: 'wo-10c-brk' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Second failure.', evidenceId: 'ev-10c-brk', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(brkRes.status, 200);
  const brkChild = await retryStore.getWorkOrder('room-10c', 'wo-10c-brk');
  assert.ok(brkChild.triageHistory.length >= 1, 'Circuit-breaker CAS retry must preserve triageHistory');
  assert.ok(brkChild.triageReason, 'Circuit-breaker CAS retry must preserve triageReason');

  // (ii) Non-isolated child CAS retry with verificationRunId === '' must NOT trip circuit breaker on rejection #1!
  await seedFixture(retryStore, env, { roomId: 'room-10c2', workOrderId: 'wo-10c-root2', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await retryStore.createWorkOrder('room-10c2', {
    workOrderId: 'wo-10c-noniso', roomId: 'room-10c2', title: 'Non-isolated child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-10c2', workOrderId: 'wo-10c-root2' },
    pivotRoot: { roomId: 'room-10c2', workOrderId: 'wo-10c-root2' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', workspaceId: 'ws-main', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'pending_verification', verificationRunId: '',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  actor10c = {
    ok: true, actorType: 'member', hostId: '',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: null, delegatedBySuperMaster: true,
  };
  const nonIsoRetryRes = await h10c.handleVerifyWorkOrder({
    params: { sessionId: 'room-10c2', workOrderId: 'wo-10c-noniso' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] First non-isolated defect.', evidenceId: 'ev-10c-noniso', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(nonIsoRetryRes.status, 200);
  assert.equal(nonIsoRetryRes.jsonBody.verdict, 'rejected');
  assert.equal(nonIsoRetryRes.jsonBody.verificationAttempts, 1);
  assert.equal(nonIsoRetryRes.jsonBody.escalatedByCircuitBreaker, false, 'Non-isolated CAS retry must not falsely trip circuit breaker');

  // (iii) unifiedNeedsL3Approval child CAS retry must return verdict:'escalated' and send escalation notification!
  const ul3PrReady = {
    state: 'pr_ready', repo: REPO, prNumber: 99, prUrl: `https://github.com/${REPO}/pull/99`,
    headSha: SHA_1, riskTier: 'L3', requiresHumanApproval: true,
  };
  const vs10cL3 = await makeRetryChild('wo-10c-ul3', 'vrun-10c-ul3', {
    verificationStrategy: 'hub_unified_premerge',
    deliveryEvidence: ul3PrReady,
    verificationPrecheck: {
      passed: true,
      deliveryKey: '1:0',
      headSha: SHA_1,
      prReady: ul3PrReady,
      githubVerification: {
        status: 'passed',
        runId: 12345,
        repo: REPO,
        prNumber: 99,
        headSha: SHA_1,
        checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, headSha: SHA_1, status: 'completed', conclusion: 'success' })),
      },
    },
  });
  actor10c = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs10cL3, delegatedBySuperMaster: true,
  };
  const ul3BeforeCount = notifications10c.length;
  const ul3Res = await h10c.handleVerifyWorkOrder({
    params: { sessionId: 'room-10c', workOrderId: 'wo-10c-ul3' }, headers: new Headers(),
    json: async () => ({ verdict: 'verified', evidence: `VERDICT: PASS\nCommit ${SHA_1}; PR #99 verified cleanly.`, evidenceId: 'ev-10c-ul3', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(ul3Res.status, 200);
  assert.equal(ul3Res.jsonBody.verdict, 'escalated', 'unifiedNeedsL3Approval CAS retry must report escalated');
  assert.ok(notifications10c.length > ul3BeforeCount, 'unifiedNeedsL3Approval CAS retry must still notify escalation');

  // 10d. humanDecisionPatch (escalationTier='needs_human_decision') blocks Bounded Pivot in recordCriticVerdictToLedger AND propagates in /handoff!
  const { verifierSession: vs10d1 } = await seedFixture(store, env, {
    roomId: 'room-10d', workOrderId: 'wo-10d-root', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-10d-1', verifierHostId: 'dsh-host', nowMs,
  });
  await store.mutateWorkOrder('room-10d', 'wo-10d-root', () => ({
    patch: {
      ...humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Paid resource required.' }),
      verificationStatus: 'verifying',
    },
  }));
  await handleRecordCriticVerdict(makeReq('room-10d', 'wo-10d-root', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-10d-1', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-10d-1' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vs10d1.sessionId,
    },
  }), { store, env, now });
  nowMs += 60_000;
  const { verifierSession: vs10d2 } = await advanceDeliveryForRework(store, 'room-10d', 'wo-10d-root', {
    nextSha: SHA_2, nextRunId: 'vrun-10d-2', verifierHostId: 'dsh-host', nowMs,
  });
  const hdpR2 = await handleRecordCriticVerdict(makeReq('room-10d', 'wo-10d-root', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-10d-2', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_2,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:1', verificationRunId: 'vrun-10d-2' },
      evidenceRefs: EVIDENCE_REFS_2, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vs10d2.sessionId,
    },
  }), { store, env, now });
  assert.equal(hdpR2.status, 200);
  assert.equal(hdpR2.jsonBody.boundedPivotClaimed, false, 'Active humanDecisionPatch must block autonomous Bounded Pivot');
  assert.equal(hdpR2.jsonBody.pivotDecision.reasonCode, 'L3_APPROVAL_REQUIRED');

  // Handoff from humanDecisionPatch source propagates hasHumanBoundary & awaiting_human_decision!
  await store.createWorkOrder('room-10d', {
    workOrderId: 'wo-10d-tgt', roomId: 'room-10d', title: 'Handoff target', acceptanceCriteria: [...CRITERIA],
    status: 'blocked', headSha: SHA_2, pivotRoot: { roomId: 'room-10d', workOrderId: 'wo-10d-tgt' },
    targetHostIds: ['copilot-host'], nodes: { 'copilot-host': { hostId: 'copilot-host', workspaceId: 'ws-main', status: 'blocked' } },
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'copilot-host': { workspaceId: 'ws-main' } } },
  });
  const hdpHandoff = await handleHandoffContinuation(makeReq('room-10d', 'wo-10d-root', {
    headers: ownerHeaders(env), body: { targetWorkOrderId: 'wo-10d-tgt', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(hdpHandoff.status, 200);
  const hdpTgt = await store.getWorkOrder('room-10d', 'wo-10d-tgt');
  assert.equal(hasHumanBoundary(hdpTgt), true);
  assert.equal(hdpTgt.blockedAsWork.state, 'awaiting_human_decision');
});

// ---------------------------------------------------------------------------
// Test 11: Round-4 Critic Hardening — No Fake L3 Poison on Circuit Breaker,
// Scoped evidenceId Anti-Flip, humanDecisionPatch Circuit Breaker No-Strand,
// and Unified Premerge L3 Gate on humanDecisionPatch
// ---------------------------------------------------------------------------

test('Red->Green #11: No fake L3 poison on continuation circuit breaker/downgrade, scoped evidenceId anti-flip, humanDecisionPatch breaker routing, and unified premerge L3 gate', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;
  const { humanDecisionPatch, hasHumanBoundary } = require('../src/lib/humanBoundaryGate');
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');

  const sendToUserCalls = [];
  let activeActor = null;
  const handlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    sendToUser: async (p) => { sendToUserCalls.push(p); return { sent: true }; },
    loadNodeAndHostMaps: async (s) => ({
      hostMap: new Map((await s.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (sess) => Boolean(sess?.isSuperMaster || sess?.kind === 'room'),
    authenticateWorkOrderActor: async () => activeActor,
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async () => ({ status: 201, jsonBody: { ok: true } }),
  });

  const createContChild = async (rid, rootId, cid, runId, extra = {}) => {
    await store.createWorkOrder(rid, {
      workOrderId: cid, roomId: rid, title: cid, acceptanceCriteria: [...CRITERIA],
      status: 'completed', headSha: SHA_1,
      continuationOf: { roomId: rid, workOrderId: rootId },
      pivotRoot: { roomId: rid, workOrderId: rootId },
      targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', workspaceId: 'ws-main', status: 'completed' } },
      batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: runId,
      verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
      createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
      configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'dsh-host': { workspaceId: 'ws-main' } } },
      ...extra,
    });
    return store.createSession({
      sessionId: `vs_${cid}_${runId}`, hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
      sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: rid, targetWorkOrderId: cid, verificationRunId: runId,
    });
  };

  // 11a. Non-L3 continuation circuit breaker & downgraded premature escalation MUST NOT poison root/child with fake L3!
  await seedFixture(store, env, { roomId: 'room-11a', workOrderId: 'wo-11a-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-11a', 'wo-11a-root', () => ({ patch: { verificationAttempts: 1 } }));
  const vs11a1 = await createContChild('room-11a', 'wo-11a-root', 'wo-11a-c1', 'vrun-11a-1');
  activeActor = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs11a1, delegatedBySuperMaster: true,
  };
  const brk11a = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-11a', workOrderId: 'wo-11a-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Breaker rejection.', evidenceId: 'ev-11a-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(brk11a.status, 200);
  const root11a = await store.getWorkOrder('room-11a', 'wo-11a-root');
  const child11a = await store.getWorkOrder('room-11a', 'wo-11a-c1');
  assert.notEqual(root11a.blockedAsWork.state, 'awaiting_human_decision', 'Lead-triage circuit breaker must not poison root with fake L3');
  assert.notEqual(child11a.blockedAsWork.state, 'awaiting_human_decision');
  assert.equal(child11a.blockedAsWork.unblockAction?.requiresL3Approval === true, false);
  // Subsequent /compensate, /takeover, and /handoff all succeed without fake L3 blocks!
  const comp11a = await handleExecuteCompensation(makeReq('room-11a', 'wo-11a-c1', {
    headers: hostHeaders('dsh-host', env),
    body: { kind: 'handoff_recovery_woken', idempotencyKey: 'comp-11a-1', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(comp11a.status, 200);
  assert.equal(comp11a.jsonBody.executed, true);
  const take11a = await handleBlockedTakeover(makeReq('room-11a', 'wo-11a-c1', {
    headers: hostHeaders('dsh-host', env),
    body: { blockerType: 'ordinary_blocked', reason: 'Continue triage recovery', adapterType: 'dsh' },
  }), { store, env, now });
  assert.equal(take11a.status, 200);
  await store.createWorkOrder('room-11a', {
    workOrderId: 'wo-11a-c2', roomId: 'room-11a', title: 'Recovery child', acceptanceCriteria: [...CRITERIA],
    status: 'blocked', headSha: SHA_1, pivotRoot: { roomId: 'room-11a', workOrderId: 'wo-11a-c2' },
    targetHostIds: ['copilot-host'], nodes: { 'copilot-host': { hostId: 'copilot-host', workspaceId: 'ws-main', status: 'blocked' } },
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO }, nodes: { 'copilot-host': { workspaceId: 'ws-main' } } },
  });
  const ho11a = await handleHandoffContinuation(makeReq('room-11a', 'wo-11a-c1', {
    headers: ownerHeaders(env), body: { targetWorkOrderId: 'wo-11a-c2', targetHostId: 'copilot-host' },
  }), { store, env, now });
  assert.equal(ho11a.status, 200);
  assert.equal(hasHumanBoundary(await store.getWorkOrder('room-11a', 'wo-11a-c2')), false);

  // 11b. Reused evidenceId across sibling continuation children MUST return 409 REPLAYED_EVIDENCE_ID (never flip rejected -> verified)!
  await seedFixture(store, env, { roomId: 'room-11b', workOrderId: 'wo-11b-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  const vs11b1 = await createContChild('room-11b', 'wo-11b-root', 'wo-11b-c1', 'vrun-11b-1');
  const vs11b2 = await createContChild('room-11b', 'wo-11b-root', 'wo-11b-c2', 'vrun-11b-2');
  activeActor = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs11b1, delegatedBySuperMaster: true,
  };
  const pass11b = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-11b', workOrderId: 'wo-11b-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'verified', evidence: `VERDICT: PASS\nCommit ${SHA_1} passed all tests.`, evidenceId: 'ev-shared-id', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(pass11b.status, 200);
  activeActor = { ...activeActor, verifierSession: vs11b2 };
  const rej11b = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-11b', workOrderId: 'wo-11b-c2' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P0][security] Critical auth bypass.', evidenceId: 'ev-shared-id', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(rej11b.status, 409);
  assert.equal(rej11b.jsonBody.code, 'REPLAYED_EVIDENCE_ID');
  assert.equal((await store.getWorkOrder('room-11b', 'wo-11b-c2')).verificationStatus, 'verifying', 'Sibling rejection must never flip to verified');

  // 11c. Continuation child carrying humanDecisionPatch tripping circuit breaker routes cleanly to escalated (never stranded in verifying)!
  await seedFixture(store, env, { roomId: 'room-11c', workOrderId: 'wo-11c-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-11c', 'wo-11c-root', () => ({ patch: { verificationAttempts: 1 } }));
  const vs11c = await createContChild('room-11c', 'wo-11c-root', 'wo-11c-c1', 'vrun-11c-1', {
    ...humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Paid resource.' }),
    verificationStatus: 'verifying',
  });
  activeActor = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs11c, delegatedBySuperMaster: true,
  };
  const hdpBrk = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-11c', workOrderId: 'wo-11c-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Second failure.', evidenceId: 'ev-11c-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(hdpBrk.status, 200);
  assert.equal(hdpBrk.jsonBody.verdict, 'escalated');
  const saved11c = await store.getWorkOrder('room-11c', 'wo-11c-c1');
  assert.equal(saved11c.verificationStatus, 'escalated', 'Child with humanDecisionPatch must never be stranded in verifying');
  assert.equal(saved11c.verificationAttempts, 2);

  // 11d. Unified premerge continuation child whose root carries humanDecisionPatch MUST require L3 approval and NEVER auto-merge!
  await seedFixture(store, env, { roomId: 'room-11d', workOrderId: 'wo-11d-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-11d', 'wo-11d-root', () => ({
    patch: humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Requires paid resource.' }),
  }));
  const prReady11d = {
    state: 'pr_ready', repo: REPO, prNumber: 111, prUrl: `https://github.com/${REPO}/pull/111`,
    headSha: SHA_1, riskTier: 'L2', requiresHumanApproval: false,
  };
  const vs11d = await createContChild('room-11d', 'wo-11d-root', 'wo-11d-c1', 'vrun-11d-1', {
    verificationStrategy: 'hub_unified_premerge',
    deliveryEvidence: prReady11d,
    verificationPrecheck: {
      passed: true, deliveryKey: '1:0', headSha: SHA_1, prReady: prReady11d,
      githubVerification: {
        status: 'passed', runId: 54321, repo: REPO, prNumber: 111, headSha: SHA_1,
        checkRuns: PREMERGE_REQUIRED_CHECKS.map((name) => ({ name, headSha: SHA_1, status: 'completed', conclusion: 'success' })),
      },
    },
  });
  activeActor = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs11d, delegatedBySuperMaster: true,
  };
  const beforeMergeCalls = sendToUserCalls.length;
  const u11d = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-11d', workOrderId: 'wo-11d-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'verified', evidence: `VERDICT: PASS\nCommit ${SHA_1}; PR #111 verified.`, evidenceId: 'ev-11d-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(u11d.status, 200);
  assert.equal(u11d.jsonBody.verdict, 'escalated', 'Unified premerge child under humanDecisionPatch root must escalate for L3 approval');
  assert.equal(sendToUserCalls.length, beforeMergeCalls, 'Must never dispatch auto-merge across an active human decision gate');
  assert.equal((await store.getWorkOrder('room-11d', 'wo-11d-c1')).mergeState.status, 'awaiting_l3_approval');
});

// ---------------------------------------------------------------------------
// Test 12: Round-5 Critic Hardening — Cross-Path run_verdict_lock Anti-Flip,
// planLeadTriage Pre-Check on humanApprovedAt / Existing Human Gate,
// Cross-Room Digest Parity, L3-Approved Verification Resolution & Live Root L3
// ---------------------------------------------------------------------------

test('Red->Green #12: Cross-path run_verdict_lock anti-flip, approved-L3 & human-gate no-strand, cross-room CAS retry digest parity, verified L3 resolution & live root L3 routing', async () => {
  const env = makeEnv();
  const store = new MemoryStore();
  let nowMs = BASE_MS;
  const now = () => nowMs;
  const { humanDecisionPatch } = require('../src/lib/humanBoundaryGate');
  const { createSuperMasterVerificationHandlers } = require('../src/lib/superMasterVerificationHandlers');

  let activeActor = null;
  const handlers = createSuperMasterVerificationHandlers({
    getStore: () => store,
    sendToGroup: async () => ({ sent: true }),
    sendToUser: async () => ({ sent: true }),
    loadNodeAndHostMaps: async (s) => ({
      hostMap: new Map((await s.listHosts()).map((h) => [h.hostId, h])),
      nodeMap: new Map((await s.listAgentNodes()).map((n) => [n.agentId, n])),
    }),
    mergeAgentWithHeartbeat: (node, host) => ({ ...node, ...host }),
    isWorkOrderOwnerSession: (sess) => Boolean(sess?.isSuperMaster || sess?.kind === 'room'),
    authenticateWorkOrderActor: async () => activeActor,
    buildParticipantInfos: () => [],
    canMemberDispatchHost: () => ({ allowed: true }),
    resolveWorkOrderNodeWorkspace: () => ({ ready: true }),
    dispatchAutomaticWorkOrder: async () => ({ status: 201 }),
    dispatchTurnStartReliably: async () => ({ sent: true }),
    appendWorkOrder: async () => ({ status: 201, jsonBody: { ok: true } }),
  });

  // 12a. recordCriticVerdictToLedger rejection CANNOT be flipped to verified by handleVerifyWorkOrder on the same run!
  await seedFixture(store, env, { roomId: 'room-12a', workOrderId: 'wo-12a-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.createWorkOrder('room-12a', {
    workOrderId: 'wo-12a-c1', roomId: 'room-12a', title: 'Cross-path child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-12a', workOrderId: 'wo-12a-root' },
    pivotRoot: { roomId: 'room-12a', workOrderId: 'wo-12a-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12a',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12a = await store.createSession({
    sessionId: 'vs_12a', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12a', targetWorkOrderId: 'wo-12a-c1', verificationRunId: 'vrun-12a',
  });
  const rej12a = await handleRecordCriticVerdict(makeReq('room-12a', 'wo-12a-c1', {
    headers: ownerHeaders(env),
    body: {
      evidenceId: 'ev-12a-1', verdict: 'rejected', designId: DESIGN_A, reviewedSha: SHA_1,
      criteriaDigest: CRITERIA_DIGEST, repo: REPO,
      generation: { batchAttempt: 1, deliveryKey: '1:0', verificationRunId: 'vrun-12a' },
      evidenceRefs: EVIDENCE_REFS_1, evidence: VALID_DESIGN_EVIDENCE, verifierSessionId: vs12a.sessionId,
    },
  }), { store, env, now });
  assert.equal(rej12a.status, 200);
  // Reset verificationStatus to 'verifying' as a non-isolated actor attempting to flip the same run to 'verified':
  await store.mutateWorkOrder('room-12a', 'wo-12a-c1', () => ({ patch: { verificationStatus: 'verifying' } }));
  activeActor = {
    ok: true, actorType: 'member', hostId: '',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: null, delegatedBySuperMaster: true,
  };
  const flip12a = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12a', workOrderId: 'wo-12a-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'verified', evidence: `VERDICT: PASS\nCommit ${SHA_1} trying to flip.`, evidenceId: 'ev-12a-other', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(flip12a.status, 409);
  assert.equal(flip12a.jsonBody.code, 'REPLAYED_EVIDENCE_ID');

  // 12b. (i) Premature escalated on humanDecisionPatch child routes to escalated (no strand); (ii) humanApprovedAt child breaker aborts BEFORE mutating root!
  await seedFixture(store, env, { roomId: 'room-12b', workOrderId: 'wo-12b-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-12b', 'wo-12b-root', () => ({ patch: { verificationAttempts: 1 } }));
  await store.createWorkOrder('room-12b', {
    workOrderId: 'wo-12b-hdp', roomId: 'room-12b', title: 'HDP child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-12b', workOrderId: 'wo-12b-root' },
    pivotRoot: { roomId: 'room-12b', workOrderId: 'wo-12b-root' },
    ...humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Paid resource.' }),
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12b-hdp',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12b1 = await store.createSession({
    sessionId: 'vs_12b1', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12b', targetWorkOrderId: 'wo-12b-hdp', verificationRunId: 'vrun-12b-hdp',
  });
  activeActor = {
    ok: true, actorType: 'host', hostId: 'dsh-host',
    member: { memberId: 'owner', role: 'owner', allowedHosts: ['*'] },
    verifierSession: vs12b1, delegatedBySuperMaster: true,
  };
  const hdpEsc = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12b', workOrderId: 'wo-12b-hdp' }, headers: new Headers(),
    json: async () => ({
      verdict: 'escalated', blockerCategory: 'cost_or_cloud_resource',
      checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Still requires Owner.',
      evidence: 'Requires Owner decision.', evidenceId: 'ev-12b-hdp', evidenceRefs: EVIDENCE_REFS_1,
    }),
  });
  assert.equal(hdpEsc.status, 200);
  assert.equal((await store.getWorkOrder('room-12b', 'wo-12b-hdp')).verificationStatus, 'escalated');

  // humanApprovedAt child on 2nd rejection must abort BEFORE mutating canonical root!
  await seedFixture(store, env, { roomId: 'room-12b2', workOrderId: 'wo-12b2-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-12b2', 'wo-12b2-root', () => ({ patch: { verificationAttempts: 1 } }));
  await store.createWorkOrder('room-12b2', {
    workOrderId: 'wo-12b2-app', roomId: 'room-12b2', title: 'Approved L3 child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1, riskTier: 'L3',
    humanApprovedAt: new Date(nowMs).toISOString(), approvedHeadSha: SHA_1, pendingHumanApproval: false,
    continuationOf: { roomId: 'room-12b2', workOrderId: 'wo-12b2-root' },
    pivotRoot: { roomId: 'room-12b2', workOrderId: 'wo-12b2-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12b2',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12b2 = await store.createSession({
    sessionId: 'vs_12b2', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12b2', targetWorkOrderId: 'wo-12b2-app', verificationRunId: 'vrun-12b2',
  });
  activeActor = { ...activeActor, verifierSession: vs12b2 };
  await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12b2', workOrderId: 'wo-12b2-app' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Defect.', evidenceId: 'ev-12b2', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal((await store.getWorkOrder('room-12b2', 'wo-12b2-root')).verificationAttempts, 1, 'Root must not be mutated when child planLeadTriage aborts');

  // Also verify non-qualifying internalDesignReview (different design) on a triageState=needs_lead_triage child does NOT bypass planLeadTriage pre-check!
  await seedFixture(store, env, { roomId: 'room-12b3', workOrderId: 'wo-12b3-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-12b3', 'wo-12b3-root', () => ({
    patch: {
      verificationAttempts: 1,
      verificationHistory: [{ verdict: 'rejected', isolatedVerifier: true, internalDesignReview: { finding: 'internal_design_bottleneck', design: DESIGN_A, alternative: 'x'.repeat(24), boundary: [...LOSSLESS_BOUNDARY_INVARIANTS] } }],
    },
  }));
  await store.createWorkOrder('room-12b3', {
    workOrderId: 'wo-12b3-child', roomId: 'room-12b3', title: 'Triage active child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1, triageState: 'needs_lead_triage',
    continuationOf: { roomId: 'room-12b3', workOrderId: 'wo-12b3-root' },
    pivotRoot: { roomId: 'room-12b3', workOrderId: 'wo-12b3-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12b3',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12b3 = await store.createSession({
    sessionId: 'vs_12b3', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12b3', targetWorkOrderId: 'wo-12b3-child', verificationRunId: 'vrun-12b3',
  });
  activeActor = { ...activeActor, verifierSession: vs12b3 };
  await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12b3', workOrderId: 'wo-12b3-child' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE.replace(DESIGN_A, DESIGN_B), evidenceId: 'ev-12b3', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal((await store.getWorkOrder('room-12b3', 'wo-12b3-root')).verificationAttempts, 1, 'Non-qualifying design pivot must not bypass planLeadTriage pre-check');

  // 12c. Cross-room continuation (root lacks projectRepo/acceptanceCriteria) CAS retry preserves exact digest parity!
  await store.createSession({ sessionId: 'room-12c-r', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true, title: 'Root Room' });
  await store.createSession({ sessionId: 'room-12c-c', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true, title: 'Child Room', projectRepo: { repo: REPO } });
  await store.createWorkOrder('room-12c-r', {
    workOrderId: 'wo-12c-root', roomId: 'room-12c-r', title: 'Minimal root', acceptanceCriteria: [],
    status: 'completed', headSha: SHA_1, targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    createdBy: { memberId: 'owner' }, configSnapshot: { executionMode: 'autopilot' },
  });
  await store.createWorkOrder('room-12c-c', {
    workOrderId: 'wo-12c-child', roomId: 'room-12c-c', title: 'Cross-room child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-12c-r', workOrderId: 'wo-12c-root' },
    pivotRoot: { roomId: 'room-12c-r', workOrderId: 'wo-12c-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12c',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12c = await store.createSession({
    sessionId: 'vs_12c', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12c-c', targetWorkOrderId: 'wo-12c-child', verificationRunId: 'vrun-12c',
  });
  let retried12c = false;
  const origMut12c = store.mutateWorkOrder.bind(store);
  store.mutateWorkOrder = async (rid, wid, mutator, opts) => origMut12c(rid, wid, async (snap) => {
    const out = await mutator(snap);
    if (!retried12c && wid === 'wo-12c-child' && out?.patch?.blockedAsWork) {
      retried12c = true;
      await origMut12c(rid, wid, () => ({ patch: { lastProgressAt: new Date(nowMs).toISOString() } }));
    }
    return out;
  }, opts);
  activeActor = { ...activeActor, verifierSession: vs12c };
  const c12cRes = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12c-c', workOrderId: 'wo-12c-child' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Cross-room defect.', evidenceId: 'ev-12c-1', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  store.mutateWorkOrder = origMut12c;
  assert.equal(retried12c, true);
  assert.equal(c12cRes.status, 200, 'Cross-room child CAS retry must succeed with identical payloadDigest');

  // 12d. Wildcard Owner L3 approval + verified verdict cleanly resolves blockedAsWork (not stuck in awaiting_human_decision)!
  const liveNowMs = Date.now();
  const liveNow = () => liveNowMs;
  const { verifierSession: vs12d } = await seedFixture(store, env, {
    roomId: 'room-12d', workOrderId: 'wo-12d', status: 'completed', verificationStatus: 'verifying',
    verificationRunId: 'vrun-12d', verifierHostId: 'dsh-host', nowMs: liveNowMs,
  });
  await handleBlockedTakeover(makeReq('room-12d', 'wo-12d', {
    headers: ownerHeaders(env),
    body: {
      blockerType: 'l3_human_decision', blockerCategory: 'new_secret_or_credential',
      checkedControlPlanes: ['vault'], whyNotSelfHealable: 'Requires Owner secret provisioning.',
    },
  }), { store, env, now: liveNow });
  // Trigger a Critic rejection while L3 is active so pivotDecision.nextAction has requiresL3Approval: true!
  activeActor = { ...activeActor, verifierSession: vs12d };
  await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12d', workOrderId: 'wo-12d' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: VALID_DESIGN_EVIDENCE, evidenceId: 'ev-12d-rej', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  const vs12d2 = await store.createSession({
    sessionId: 'vs_12d_2', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12d', targetWorkOrderId: 'wo-12d', verificationRunId: 'vrun-12d-2',
  });
  await store.mutateWorkOrder('room-12d', 'wo-12d', () => ({
    patch: { status: 'completed', verificationStatus: 'verifying', verificationRunId: 'vrun-12d-2' },
  }));
  await handleRecordL3Approval(makeReq('room-12d', 'wo-12d', {
    headers: ownerHeaders(env), body: { approvedHeadSha: SHA_1, approvedActionKind: '*' },
  }), { store, env, now: liveNow });
  activeActor = { ...activeActor, verifierSession: vs12d2 };
  const v12d = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12d', workOrderId: 'wo-12d' }, headers: new Headers(),
    json: async () => ({ verdict: 'verified', evidence: `VERDICT: PASS\nCommit ${SHA_1} verified after Owner L3 approval.`, evidenceId: 'ev-12d', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  assert.equal(v12d.status, 200);
  const wo12d = await store.getWorkOrder('room-12d', 'wo-12d');
  assert.equal(wo12d.blockedAsWork.state, 'resolved', 'Verified L3-approved order must transition blockedAsWork to resolved');
  assert.equal(wo12d.blockedAsWork.unblockAction, null, 'Verified L3-approved order must clear stale L3 unblockAction');
  assert.equal(require('../src/lib/blockedAsWork').hasActiveHumanDecisionGate(wo12d, wo12d.blockedAsWork), false);

  // 12e. Live root L3 escalation between lineageCheck and root CAS propagates via authoritativeHumanL3 to child routing!
  await seedFixture(store, env, { roomId: 'room-12e', workOrderId: 'wo-12e-root', status: 'completed', verificationStatus: 'pending_delivery', nowMs });
  await store.mutateWorkOrder('room-12e', 'wo-12e-root', () => ({ patch: { verificationAttempts: 1 } }));
  await store.createWorkOrder('room-12e', {
    workOrderId: 'wo-12e-c1', roomId: 'room-12e', title: 'Race L3 child', acceptanceCriteria: [...CRITERIA],
    status: 'completed', headSha: SHA_1,
    continuationOf: { roomId: 'room-12e', workOrderId: 'wo-12e-root' },
    pivotRoot: { roomId: 'room-12e', workOrderId: 'wo-12e-root' },
    targetHostIds: ['dsh-host'], nodes: { 'dsh-host': { hostId: 'dsh-host', status: 'completed' } },
    batchAttempt: 1, appends: [], verificationStatus: 'verifying', verificationRunId: 'vrun-12e',
    verificationLeaseUntil: new Date(nowMs + 20 * 60_000).toISOString(), verifierHostId: 'dsh-host',
    createdBy: { memberId: 'owner' }, projectRepo: { repo: REPO },
    configSnapshot: { executionMode: 'autopilot', projectRepo: { repo: REPO } },
  });
  const vs12e = await store.createSession({
    sessionId: 'vs_12e', hostId: 'dsh-host', memberId: 'owner', isSuperMaster: true,
    sessionRole: VERIFIER_ROLE, targetWorkOrderRoomId: 'room-12e', targetWorkOrderId: 'wo-12e-c1', verificationRunId: 'vrun-12e',
  });
  let escalatedRootDuringSync = false;
  const origMut12e = store.mutateWorkOrder.bind(store);
  store.mutateWorkOrder = async (rid, wid, mutator, opts) => {
    if (!escalatedRootDuringSync && wid === 'wo-12e-root') {
      escalatedRootDuringSync = true;
      await origMut12e(rid, wid, () => ({
        patch: {
          ...humanDecisionPatch({ blockerCategory: 'cost_or_cloud_resource', checkedControlPlanes: ['azure'], whyNotSelfHealable: 'Sibling hit L3.' }),
          pendingHumanApproval: true,
        },
      }));
    }
    return origMut12e(rid, wid, mutator, opts);
  };
  activeActor = { ...activeActor, verifierSession: vs12e };
  const e12Res = await handlers.handleVerifyWorkOrder({
    params: { sessionId: 'room-12e', workOrderId: 'wo-12e-c1' }, headers: new Headers(),
    json: async () => ({ verdict: 'rejected', evidence: 'VERDICT: BLOCK\n[P1][boundary] Second failure.', evidenceId: 'ev-12e', evidenceRefs: EVIDENCE_REFS_1 }),
  });
  store.mutateWorkOrder = origMut12e;
  assert.equal(e12Res.status, 200);
  assert.equal(e12Res.jsonBody.verdict, 'escalated', 'Live root L3 escalation during root CAS must route child to escalated');
  const wo12e = await store.getWorkOrder('room-12e', 'wo-12e-c1');
  assert.equal(wo12e.escalationTier, 'needs_human_decision');
  assert.equal(wo12e.pendingHumanApproval, true);
});






