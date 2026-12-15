'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { MemoryStore, AzureStorageStore } = require('../src/lib/store');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { computeCriteriaDigest } = require('../src/lib/criticAcceptance');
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
    messagesTable: createMockTableClient(),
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
  const { vs: vsA } = await createChild('wo-child-a');
  const { vs: vsB } = await createChild('wo-child-b');
  for (const childId of ['wo-child-a', 'wo-child-b']) {
    const handoff = await handleHandoffContinuation(makeReq('room-cont', 'wo-root', {
      headers: ownerHeaders(env),
      body: { targetWorkOrderId: childId, targetHostId: 'copilot-host' },
    }), { store, env, now });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.jsonBody.blockedAsWork.cumulativeRejections, 1);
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
        criteriaDigest: CRITERIA_DIGEST,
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
  // Readonly scope refuses autopilot escalation.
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

  // Within #49's 30-min cooldown from triageParentHandbackAt (10m elapsed -> 20m remaining) -> suppressed!
  const under49Cooldown = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'c49-1',
    nowMs,
  });
  assert.equal(under49Cooldown.ok, true);
  assert.equal(under49Cooldown.executed, false);
  assert.equal(under49Cooldown.suppressedBy, 'cooldown_active');

  // After #49 cooldown passes, attempt #3 runs (2 -> 3), then attempt #4 is exhausted!
  nowMs += 25 * 60_000;
  const third49 = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'handoff_recovery_woken',
    idempotencyKey: 'c49-3',
    nowMs,
  });
  assert.equal(third49.executed, true);
  assert.equal(third49.compensation.attemptNumber, 3);
  nowMs += HANDOFF_COOLDOWN_MS + 1000;
  const fourth49 = await executeBlockedCompensation({
    store,
    roomId: 'room-49',
    workOrderId: 'wo-49',
    kind: 'handoff_recovery_woken',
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

