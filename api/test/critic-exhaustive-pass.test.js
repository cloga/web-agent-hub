'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createHash } = require('node:crypto');

const originalLoad = Module._load;
Module._load = function loadWithAzureStub(request) {
  if (request === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
let storeModule, verifier, sessions;
try {
  storeModule = require('../src/lib/store');
  verifier = require('../src/lib/superMasterVerifier');
  sessions = require('../src/functions/sessions');
  require('../src/functions/sessionQueue');
} finally {
  Module._load = originalLoad;
}

const {
  EXHAUSTIVE_PASS_CATEGORIES,
  normalizeRepoRelativePath,
  normalizeFindingCategory,
  extractStructuredBlockingFindings,
  countRepeatCategoryBlocks,
} = require('../src/lib/criticAcceptance');
const { summarizeWorkOrder, compactWorkOrderForStatus } = require('../src/lib/workOrders');

const SHA_R1 = '1111111111111111111111111111111111111111';
const SHA_R2 = '2222222222222222222222222222222222222222';
const SHA_R3 = '3333333333333333333333333333333333333333';

function makeRequest({ headers = {}, params = {}, body = {} } = {}) {
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    headers: { get: (name) => normalized.get(String(name).toLowerCase()) || '' },
    params,
    async json() { return body; },
  };
}

test('normalizeRepoRelativePath and normalizeFindingCategory reject traversal, URLs, and malformed paths', () => {
  assert.equal(normalizeRepoRelativePath('./api\\src\\lib\\workOrders.js:42:7'), 'api/src/lib/workOrders.js');
  assert.equal(normalizeRepoRelativePath('`api/src/lib/store.js:120`'), 'api/src/lib/store.js');
  for (const invalid of [
    '',
    '../secret.js',
    'api/../../secret.js',
    '/etc/passwd',
    `${String.fromCharCode(67)}:/example/file.js`,
    'https://github.com/cloga/web-agent-hub/blob/main/api/index.js',
    'file:///etc/passwd',
    'api/src/\0bad.js',
    `api/${'a'.repeat(270)}.js`,
  ]) {
    assert.equal(normalizeRepoRelativePath(invalid), '', `expected empty for ${invalid}`);
  }
  assert.equal(normalizeFindingCategory(' Security / ACL '), 'security_acl');
  assert.equal(normalizeFindingCategory('---Store-Parity---'), 'store_parity');
  assert.equal(normalizeFindingCategory('Boundary!@#'), 'boundary');
});

test('extractStructuredBlockingFindings normalizes structured findings and falls back to evidence text', () => {
  const structured = extractStructuredBlockingFindings({
    findings: [
      { severity: 'P2', category: 'boundary', file: './api/src/lib/workOrders.js:99', message: 'Off-by-one slice' },
      { severity: 'P2', category: 'security-acl', path: 'api/src/lib/auth.js', message: 'Missing member check' },
      { severity: 'P2', category: 'style', file: 'api/src/lib/workOrders.js', message: 'Rename local variable' },
      { severity: 'P1', category: 'store_parity', files: ['../bad.js', 'api/src/lib/store.js:12'], message: 'List summary dropped field' },
    ],
  });
  assert.equal(structured.length, 3);
  assert.deepEqual(structured[0], {
    severity: 'P1',
    category: 'boundary',
    file: 'api/src/lib/workOrders.js',
    files: ['api/src/lib/workOrders.js'],
    message: 'Off-by-one slice',
  });
  assert.equal(structured[1].severity, 'P0');
  assert.equal(structured[1].category, 'security_acl');
  assert.deepEqual(structured[2].files, ['api/src/lib/store.js']);

  const parsed = extractStructuredBlockingFindings({
    evidence: [
      'VERDICT: BLOCK',
      '- [P1][boundary] api/src/lib/workOrders.js:42 missing UTF-8 byte boundary guard (see https://example.com/docs/a.js)',
      '- P0: category=concurrency api/src/lib/store.js:188 race on lease update',
      '- [P2] minor naming nit in api/src/lib/workOrders.js:5',
    ].join('\n'),
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].severity, 'P1');
  assert.equal(parsed[0].category, 'boundary');
  assert.deepEqual(parsed[0].files, ['api/src/lib/workOrders.js']);
  assert.equal(parsed[1].severity, 'P0');
  assert.equal(parsed[1].category, 'concurrency');
  assert.deepEqual(parsed[1].files, ['api/src/lib/store.js']);
});

test('countRepeatCategoryBlocks counts repeated blocking categories across rounds', () => {
  const prior = [
    { severity: 'P1', category: 'boundary', file: 'api/src/lib/a.js' },
    { severity: 'P1', category: 'store_parity', file: 'api/src/lib/store.js' },
  ];
  const repeated = countRepeatCategoryBlocks(prior, [
    { severity: 'P1', category: 'Boundary', file: 'api/src/lib/a.js' },
    { severity: 'P1', category: 'boundary', file: 'api/src/lib/b.js' },
    { severity: 'P1', category: 'error_handling', file: 'api/src/lib/c.js' },
  ]);
  assert.deepEqual(repeated, { count: 2, categories: ['boundary'] });

  const clean = countRepeatCategoryBlocks(prior, [
    { severity: 'P1', category: 'test_coverage', file: 'api/test/a.test.js' },
  ]);
  assert.deepEqual(clean, { count: 0, categories: [] });
});

test('buildCategorySweepReworkEvidence formats categories, files, bounded pivot, and caps length', () => {
  const text = verifier.buildCategorySweepReworkEvidence({
    evidence: '[P1][boundary] api/src/lib/workOrders.js:42 missing guard',
    blockingFindings: [
      { severity: 'P1', category: 'boundary', file: 'api/src/lib/workOrders.js' },
      { severity: 'P1', category: 'store_parity', files: ['api/src/lib/store.js', '../escape.js'] },
    ],
    boundedPivot: true,
    internalDesignReview: { alternative: 'Switch to blob-backed index' },
  });
  assert.match(text, /\[Bounded Pivot 1\/1\] Replace the internal design: Switch to blob-backed index/);
  assert.match(text, /\[按缺陷类别横扫返工契约\]/);
  assert.match(text, /boundary, store_parity/);
  assert.match(text, /api\/src\/lib\/workOrders\.js, api\/src\/lib\/store\.js/);
  assert.doesNotMatch(text, /escape\.js/);

  const capped = verifier.buildCategorySweepReworkEvidence({ evidence: 'x'.repeat(5000) });
  assert.ok(capped.length <= 3000);
});

test('updateReviewMetrics separates active scope dispatch from completed rounds and deduplicates replays', () => {
  const dispatchedR1 = verifier.updateReviewMetrics(null, {
    runId: 'run_1',
    reviewScopeMode: 'full',
    recordRound: false,
  });
  assert.equal(dispatchedR1.reviewRounds, 0);
  assert.equal(dispatchedR1.reviewScopeMode, 'full');
  assert.equal(dispatchedR1.lastRunId, undefined);

  const completedR1 = verifier.updateReviewMetrics(dispatchedR1, {
    runId: 'run_1',
    reviewScopeMode: 'full',
    recordRound: true,
    recordRepeat: true,
    repeatCategoryBlockCount: 0,
    repeatCategories: [],
  });
  assert.deepEqual(completedR1, {
    reviewRounds: 1,
    reviewScopeMode: 'full',
    fallbackReason: '',
    fullReviewCount: 1,
    focusedRereviewCount: 0,
    repeatCategoryBlockCount: 0,
    lastRoundRepeatCategories: [],
    lastRunId: 'run_1',
  });

  // Duplicate completion for the same runId must not double-count rounds or repeats.
  const replayedR1 = verifier.updateReviewMetrics(completedR1, {
    runId: 'run_1',
    reviewScopeMode: 'full',
    recordRound: true,
    recordRepeat: true,
    repeatCategoryBlockCount: 2,
    repeatCategories: ['boundary'],
  });
  assert.deepEqual(replayedR1, completedR1);

  const dispatchedR2 = verifier.updateReviewMetrics(completedR1, {
    runId: 'run_2',
    reviewScopeMode: 'repair_patch',
    fallbackReason: 'ancestry_unverifiable',
    recordRound: false,
  });
  assert.equal(dispatchedR2.reviewRounds, 1);
  assert.equal(dispatchedR2.reviewScopeMode, 'repair_patch');
  assert.equal(dispatchedR2.fallbackReason, 'ancestry_unverifiable');
  assert.equal(dispatchedR2.lastRunId, 'run_1');

  const completedR2 = verifier.updateReviewMetrics(dispatchedR2, {
    runId: 'run_2',
    reviewScopeMode: 'repair_patch',
    fallbackReason: 'ancestry_unverifiable',
    recordRound: true,
    recordRepeat: true,
    repeatCategoryBlockCount: 1,
    repeatCategories: ['boundary'],
  });
  assert.deepEqual(completedR2, {
    reviewRounds: 2,
    reviewScopeMode: 'repair_patch',
    fallbackReason: 'ancestry_unverifiable',
    fullReviewCount: 1,
    focusedRereviewCount: 1,
    repeatCategoryBlockCount: 1,
    lastRoundRepeatCategories: ['boundary'],
    lastRunId: 'run_2',
  });

  // Subsequent passing round resets lastRoundRepeatCategories while retaining cumulative count.
  const completedR3 = verifier.updateReviewMetrics(completedR2, {
    runId: 'run_3',
    reviewScopeMode: 'incremental',
    recordRound: true,
    recordRepeat: false,
  });
  assert.deepEqual(completedR3.lastRoundRepeatCategories, []);
  assert.equal(completedR3.repeatCategoryBlockCount, 1);
  assert.equal(completedR3.focusedRereviewCount, 2);

  // Idempotency when recordRepeat=true, recordRound=false with a runId.
  const repeatOnce = verifier.updateReviewMetrics(null, {
    runId: 'run_repeat_only',
    reviewScopeMode: 'full',
    recordRound: false,
    recordRepeat: true,
    repeatCategoryBlockCount: 2,
    repeatCategories: ['boundary'],
  });
  const repeatTwice = verifier.updateReviewMetrics(repeatOnce, {
    runId: 'run_repeat_only',
    reviewScopeMode: 'full',
    recordRound: false,
    recordRepeat: true,
    repeatCategoryBlockCount: 2,
    repeatCategories: ['boundary'],
  });
  assert.equal(repeatOnce.repeatCategoryBlockCount, 2);
  assert.deepEqual(repeatTwice, repeatOnce);
});

test('E2E Exhaustive Pass, missing-input non-inflation, category-sweep rework, and repeat-category metrics preserve #190 scope freeze', async (t) => {
  const previousEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'exhaustive-pass-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', displayName: 'Owner', allowedHosts: ['*'] },
  ]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new storeModule.MemoryStore();
  storeModule.resetStoreForTest(store);
  t.after(() => {
    storeModule.resetStoreForTest(null);
    process.env = previousEnv;
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202, async text() { return ''; } }));

  const token = 'exhaustive-pass-host-token';
  const tokenHash = `sha256:${createHash('sha256').update(token).digest('hex')}`;
  for (const hostId of ['sm-host', 'worker', 'reviewer']) {
    await store.saveAgentNode({ agentId: hostId, displayName: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({ hostId, displayName: hostId, adapterType: 'copilot-cli' });
  }
  const smSession = await store.createSession({
    sessionId: 'sm_ep', hostId: 'sm-host', memberId: 'owner', isSuperMaster: true, title: 'SM',
  });
  const execSession = await store.createSession({
    sessionId: 'exec_ep', hostId: 'worker', memberId: 'owner', title: 'Exec',
  });
  const workOrder = await store.createWorkOrder(smSession.sessionId, {
    workOrderId: 'wo_ep_1',
    title: 'Exhaustive pass E2E',
    prompt: 'Implement feature cleanly.',
    acceptanceCriteria: ['All boundary cases tested'],
    status: 'completed',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: smSession.sessionId,
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', displayName: 'worker', status: 'completed', execSessionId: execSession.sessionId } },
    resultPreview: `Committed ${SHA_R1}; 12/12 tests passed.`,
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    verificationStatus: 'pending_verification',
    appends: [],
  });
  const hosts = ['sm-host', 'worker', 'reviewer'].map((hostId) => ({
    hostId, displayName: hostId, adapterType: 'copilot-cli', online: true, activeTurnsCount: 0,
  }));
  const dispatched = [];
  const runStart = async (order, extra = {}) => verifier.startIsolatedVerification({
    store, roomId: smSession.sessionId, workOrder: order, smSession, hosts,
    policy: { parallelVerification: true, verificationMode: 'strict' },
    member: { memberId: 'owner', role: 'owner' },
    dispatch: async (_store, hostId, envelope) => { dispatched.push({ hostId, envelope }); },
    send: async () => ({ sent: true }),
    ...extra,
  });
  const callVerify = async (started, body) => sessions.handleVerifyWorkOrder(makeRequest({
    headers: { authorization: `Bearer ${token}`, 'x-hub-host-id': started.verifierSession.hostId },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      superMasterSessionId: started.verifierSession.sessionId,
      sourceMessageId: started.triggerMessageId,
      ...body,
    },
  }));

  // 1) Round 1 dispatch includes Exhaustive Pass categories in <verification_task>
  const run1a = await runStart(workOrder);
  assert.ok(run1a?.verifierSession);
  const prompt1a = dispatched[0].envelope.payload.prompt;
  assert.match(prompt1a, /Round 1: Review the full delivery diff.*Exhaustive Pass/s);
  assert.ok(prompt1a.includes(EXHAUSTIVE_PASS_CATEGORIES.join('/')));
  assert.equal((await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId)).reviewMetrics.reviewRounds, 0);

  // 2) Missing-input rejection (#190) does NOT wrap rework evidence with category-sweep or inflate reviewRounds
  const missingEvidence = `${verifier.MISSING_REVIEW_INPUTS_MARKER} Please attach the git diff for ${SHA_R1}.`;
  const missingRes = await callVerify(run1a, { verdict: 'rejected', evidence: missingEvidence });
  assert.equal(missingRes.status, 200);
  const afterMissing = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterMissing.verificationAttempts, 0);
  assert.equal(afterMissing.verificationHistory.length, 0);
  assert.equal(afterMissing.reviewMetrics.reviewRounds, 0);
  assert.equal(afterMissing.verificationReworkEvidence, missingEvidence);
  assert.doesNotMatch(afterMissing.verificationReworkEvidence, /按缺陷类别横扫返工契约/);

  // 3) Same-SHA supplementation resumes Round 1, then Critic returns a reviewed BLOCK with structured findings
  const completeRework = async (resultPreview) => (await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, (latest) => {
    const appends = Array.isArray(latest.appends) ? latest.appends.map((a) => ({ ...a })) : [];
    const open = [...appends].reverse().find((a) => a && ['queued', 'running'].includes(a.status));
    if (open) {
      open.status = 'completed';
      open.resultPreview = resultPreview;
    } else {
      appends.push({
        appendId: `app_fix_${appends.length + 1}`,
        status: 'completed',
        targetHostId: 'worker',
        resultPreview,
      });
    }
    return {
      patch: {
        status: 'completed',
        verificationStatus: 'pending_verification',
        verificationReworkPending: false,
        triageState: '',
        escalationTier: '',
        appends,
      },
    };
  })).workOrder;

  const ready1b = await completeRework(`Attached diff for ${SHA_R1}; 12/12 tests passed.`);
  const run1b = await runStart(ready1b);
  assert.match(dispatched[1].envelope.payload.prompt, /Round 1: Review the full delivery diff.*Exhaustive Pass/s);

  const block1Res = await callVerify(run1b, {
    verdict: 'rejected',
    evidence: `VERDICT: BLOCK\n[P1][boundary] api/src/lib/workOrders.js:42 missing byte guard at ${SHA_R1}`,
    findings: [
      { severity: 'P1', category: 'boundary', file: 'api/src/lib/workOrders.js:42', message: 'Missing byte guard' },
    ],
  });
  assert.equal(block1Res.status, 200);
  const afterBlock1 = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterBlock1.reviewMetrics.reviewRounds, 1);
  assert.equal(afterBlock1.reviewMetrics.fullReviewCount, 1);
  assert.equal(afterBlock1.reviewMetrics.focusedRereviewCount, 0);
  assert.equal(afterBlock1.reviewMetrics.repeatCategoryBlockCount, 0);
  assert.match(afterBlock1.verificationReworkEvidence, /\[按缺陷类别横扫返工契约\]/);
  assert.match(afterBlock1.verificationReworkEvidence, /boundary/);
  assert.match(afterBlock1.verificationReworkEvidence, /api\/src\/lib\/workOrders\.js/);
  assert.equal(afterBlock1.verificationHistory[0].blockingFindings.length, 1);
  assert.deepEqual(summarizeWorkOrder(afterBlock1).reviewMetrics, afterBlock1.reviewMetrics);
  assert.deepEqual(compactWorkOrderForStatus(afterBlock1).reviewMetrics, afterBlock1.reviewMetrics);

  // 4) Round 2 (verified ancestor -> incremental scope freeze) carries priorBlockingFindings and detects repeat-category BLOCK
  const ready2 = await completeRework(`Fixed guard at ${SHA_R2}; 14/14 tests passed.`);
  const run2 = await runStart(ready2, { isAncestor: (prior, cur) => prior === SHA_R1 && cur === SHA_R2 });
  const prompt2 = dispatched[2].envelope.payload.prompt;
  assert.match(prompt2, /Round 2\+: Scope freeze\./);
  assert.ok(prompt2.includes(`${SHA_R1}..${SHA_R2}`));
  assert.match(prompt2, /priorBlockingFindings/);

  const block2Res = await callVerify(run2, {
    verdict: 'rejected',
    evidence: `VERDICT: BLOCK\n[P1][boundary] api/src/lib/workOrders.js:88 sibling truncation still off-by-one at ${SHA_R2}`,
    findings: [
      { severity: 'P1', category: 'boundary', file: 'api/src/lib/workOrders.js:88', message: 'Sibling truncation off-by-one' },
    ],
  });
  assert.equal(block2Res.status, 200);
  const afterBlock2 = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterBlock2.reviewMetrics.reviewRounds, 2);
  assert.equal(afterBlock2.reviewMetrics.reviewScopeMode, 'incremental');
  assert.equal(afterBlock2.reviewMetrics.fullReviewCount, 1);
  assert.equal(afterBlock2.reviewMetrics.focusedRereviewCount, 1);
  assert.equal(afterBlock2.reviewMetrics.repeatCategoryBlockCount, 1);
  assert.deepEqual(afterBlock2.reviewMetrics.lastRoundRepeatCategories, ['boundary']);
  assert.equal(afterBlock2.verificationHistory.at(-1).repeatCategoryBlockCount, 1);
  assert.deepEqual(afterBlock2.verificationHistory.at(-1).repeatCategories, ['boundary']);

  // 5) Round 3 (unverifiable ancestry -> repair_patch scope freeze, NOT full fallback!) verifies cleanly
  const ready3 = await completeRework(`Swept all boundary helpers at ${SHA_R3}; 16/16 tests passed.`);
  const run3 = await runStart(ready3);
  const prompt3 = dispatched[3].envelope.payload.prompt;
  assert.match(prompt3, /Round 2\+: Scope freeze\./);
  assert.match(prompt3, /ancestry_unverifiable/);

  const passRes = await callVerify(run3, {
    verdict: 'verified',
    evidence: `VERDICT: PASS\nVerified root-cause closure for all boundary findings at ${SHA_R3}; 16/16 tests passed.`,
  });
  assert.equal(passRes.status, 200);
  const afterPass = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterPass.verificationStatus, 'verified');
  assert.equal(afterPass.reviewMetrics.reviewRounds, 3);
  assert.equal(afterPass.reviewMetrics.reviewScopeMode, 'repair_patch');
  assert.equal(afterPass.reviewMetrics.fallbackReason, 'ancestry_unverifiable');
  assert.equal(afterPass.reviewMetrics.fullReviewCount, 1);
  assert.equal(afterPass.reviewMetrics.focusedRereviewCount, 2);
  assert.equal(afterPass.reviewMetrics.repeatCategoryBlockCount, 1);
  assert.deepEqual(afterPass.reviewMetrics.lastRoundRepeatCategories, []);
});

test('circuit-breaker rejections, preparing-race verdicts, non-isolated callers, and history truncation keep review baseline and metrics accurate', async (t) => {
  const previousEnv = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'critic-regression-test-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', displayName: 'Owner', allowedHosts: ['*'], passcode: 'fixture-pass' },
  ]);
  process.env.WEB_PUBSUB_CONNECTION_STRING = 'Endpoint=https://pubsub.example.test;AccessKey=test-key';
  const store = new storeModule.MemoryStore();
  storeModule.resetStoreForTest(store);
  t.after(() => {
    storeModule.resetStoreForTest(null);
    process.env = previousEnv;
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 202, async text() { return ''; } }));

  // 1) resolveIncrementalReviewBaseline honors reviewMetrics.reviewRounds past .slice(-4) truncation
  const truncatedBaseline = verifier.resolveIncrementalReviewBaseline({
    reviewMetrics: { reviewRounds: 5 },
    verificationHistory: [
      { verdict: 'verified', isolatedVerifier: true, stage1ShortCircuit: false },
    ],
  }, SHA_R1);
  assert.deepEqual(truncatedBaseline, { mode: 'full', reviewRound: 6 });

  const token = 'critic-regression-host-token';
  const tokenHash = `sha256:${createHash('sha256').update(token).digest('hex')}`;
  for (const hostId of ['sm-host', 'worker', 'reviewer']) {
    await store.saveAgentNode({ agentId: hostId, displayName: hostId, adapterType: 'copilot-cli', allowedMembers: ['owner'], tokenHash });
    await store.upsertHost({ hostId, displayName: hostId, adapterType: 'copilot-cli' });
  }
  const smSession = await store.createSession({
    sessionId: 'sm_reg', hostId: 'sm-host', memberId: 'owner', isSuperMaster: true, title: 'SM',
  });
  const execSession = await store.createSession({
    sessionId: 'exec_reg', hostId: 'worker', memberId: 'owner', title: 'Exec',
  });
  const hosts = ['sm-host', 'worker', 'reviewer'].map((hostId) => ({
    hostId, displayName: hostId, adapterType: 'copilot-cli', online: true, activeTurnsCount: 0,
  }));
  const workOrder = await store.createWorkOrder(smSession.sessionId, {
    workOrderId: 'wo_reg_1',
    title: 'Circuit breaker & preparing race regression',
    prompt: 'Implement safely.',
    acceptanceCriteria: ['No regressions'],
    status: 'completed',
    ownerKind: 'super_master',
    dispatchedBySuperMasterSessionId: smSession.sessionId,
    targetHostIds: ['worker'],
    nodes: { worker: { hostId: 'worker', displayName: 'worker', status: 'completed', execSessionId: execSession.sessionId } },
    resultPreview: `Committed ${SHA_R1}; 10/10 tests passed.`,
    configSnapshot: { projectRepo: { repo: 'cloga/web-agent-hub' } },
    verificationStatus: 'pending_verification',
    appends: [],
  });
  const callVerify = async (verifierSessionId, hostId, triggerMessageId, body) => sessions.handleVerifyWorkOrder(makeRequest({
    headers: { authorization: `Bearer ${token}`, 'x-hub-host-id': hostId },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      superMasterSessionId: verifierSessionId,
      sourceMessageId: triggerMessageId,
      ...body,
    },
  }));
  const advanceDelivery = async (resultPreview) => (await store.mutateWorkOrder(smSession.sessionId, workOrder.workOrderId, (latest) => {
    const appends = Array.isArray(latest.appends) ? latest.appends.map((a) => ({ ...a })) : [];
    const open = [...appends].reverse().find((a) => a && ['queued', 'running'].includes(a.status));
    if (open) {
      open.status = 'completed';
      open.resultPreview = resultPreview;
    } else {
      appends.push({ appendId: `app_${appends.length + 1}`, status: 'completed', targetHostId: 'worker', resultPreview });
    }
    return {
      patch: {
        status: 'completed',
        verificationStatus: 'pending_verification',
        verificationReworkPending: false,
        triageState: '',
        escalationTier: '',
        appends,
      },
    };
  })).workOrder;

  // Round 1: boundary BLOCK
  const run1 = await verifier.startIsolatedVerification({
    store, roomId: smSession.sessionId, workOrder, smSession, hosts,
    policy: { parallelVerification: true, verificationMode: 'strict' },
    member: { memberId: 'owner', role: 'owner' },
    dispatch: async () => {},
    send: async () => ({ sent: true }),
  });
  const r1Res = await callVerify(run1.verifierSession.sessionId, run1.verifierSession.hostId, run1.triggerMessageId, {
    verdict: 'rejected',
    evidence: `VERDICT: BLOCK\n[P1][boundary] api/src/lib/a.js:10 missing check at ${SHA_R1}`,
    findings: [{ severity: 'P1', category: 'boundary', file: 'api/src/lib/a.js:10', message: 'Missing check' }],
  });
  assert.equal(r1Res.status, 200);

  // Round 2: verdict arrives DURING dispatch (while verificationStatus === 'preparing') and hits circuit breaker (needs_lead_triage)
  const ready2 = await advanceDelivery(`Fixed boundary at ${SHA_R2}; 11/11 tests passed.`);
  let raceRes = null;
  await verifier.startIsolatedVerification({
    store, roomId: smSession.sessionId, workOrder: ready2, smSession, hosts,
    policy: { parallelVerification: true, verificationMode: 'strict' },
    member: { memberId: 'owner', role: 'owner' },
    isAncestor: (a, b) => a === SHA_R1 && b === SHA_R2,
    dispatch: async (_store, hostId, envelope) => {
      raceRes = await callVerify(envelope.sessionId, hostId, envelope.payload.sourceMessageId, {
        verdict: 'rejected',
        evidence: `VERDICT: BLOCK\n[P1][concurrency] api/src/lib/b.js:22 lease race at ${SHA_R2}`,
        findings: [{ severity: 'P1', category: 'concurrency', file: 'api/src/lib/b.js:22', message: 'Lease race' }],
      });
    },
    send: async () => ({ sent: true }),
  });
  assert.equal(raceRes.status, 200);
  const afterR2 = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterR2.verificationStatus, 'needs_lead_triage');
  assert.equal(afterR2.verificationHistory.at(-1).rawVerdict, 'rejected');
  // Scope was persisted in claim BEFORE dispatch, so Round 2 counted as incremental (focusedRereviewCount=1, fullReviewCount=1)
  assert.equal(afterR2.reviewMetrics.reviewRounds, 2);
  assert.equal(afterR2.reviewMetrics.reviewScopeMode, 'incremental');
  assert.equal(afterR2.reviewMetrics.fullReviewCount, 1);
  assert.equal(afterR2.reviewMetrics.focusedRereviewCount, 1);

  // Round 3: must resolve baseline against circuit-broken Round 2 (SHA_R2 / concurrency), NOT stale Round 1 (SHA_R1 / boundary)!
  const ready3 = await advanceDelivery(`Fixed lease race at ${SHA_R3}; 12/12 tests passed.`);
  const packet3 = verifier.buildVerificationPacket({
    workOrder: ready3,
    hostSnapshot: [{ hostId: 'worker', online: true }],
    isAncestor: (a, b) => a === SHA_R2 && b === SHA_R3,
  });
  assert.deepEqual(packet3.reviewScope, { mode: 'incremental', diffRange: `${SHA_R2}..${SHA_R3}` });
  assert.equal(packet3.priorCriticRejection.reviewedSha, SHA_R2);
  assert.equal(packet3.priorBlockingFindings[0].category, 'concurrency');
  assert.equal(packet3.rejectionHistory.at(-1).rawVerdict, 'rejected');

  const run3 = await verifier.startIsolatedVerification({
    store, roomId: smSession.sessionId, workOrder: ready3, smSession, hosts,
    policy: { parallelVerification: true, verificationMode: 'strict' },
    member: { memberId: 'owner', role: 'owner' },
    isAncestor: (a, b) => a === SHA_R2 && b === SHA_R3,
    dispatch: async () => {},
    send: async () => ({ sent: true }),
  });
  const r3Res = await callVerify(run3.verifierSession.sessionId, run3.verifierSession.hostId, run3.triggerMessageId, {
    verdict: 'rejected',
    evidence: `VERDICT: BLOCK\n[P1][concurrency] api/src/lib/b.js:48 sibling lock race at ${SHA_R3}`,
    findings: [{ severity: 'P1', category: 'concurrency', file: 'api/src/lib/b.js:48', message: 'Sibling lock race' }],
  });
  assert.equal(r3Res.status, 200);
  const afterR3 = await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId);
  assert.equal(afterR3.reviewMetrics.repeatCategoryBlockCount, 1);
  assert.deepEqual(afterR3.reviewMetrics.lastRoundRepeatCategories, ['concurrency']);

  // Non-isolated caller (owner cookie auth) rejection must NOT mutate reviewMetrics.
  const auth = require('../src/lib/auth');
  const cookie = auth.buildSessionCookie(auth.signSessionToken('owner'), { secure: false }).split(';')[0];
  const beforeNonIso = (await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId)).reviewMetrics;
  const nonIsoRes = await sessions.handleVerifyWorkOrder(makeRequest({
    headers: { cookie },
    params: { sessionId: smSession.sessionId, workOrderId: workOrder.workOrderId },
    body: {
      verdict: 'rejected',
      evidence: `Manual owner rejection [P1][concurrency] api/src/lib/b.js:48 at ${SHA_R3}`,
      findings: [{ severity: 'P1', category: 'concurrency', file: 'api/src/lib/b.js:48', message: 'Manual check' }],
    },
  }));
  assert.equal(nonIsoRes.status, 200);
  const afterNonIso = (await store.getWorkOrder(smSession.sessionId, workOrder.workOrderId)).reviewMetrics;
  assert.deepEqual(afterNonIso, beforeNonIso);
});
