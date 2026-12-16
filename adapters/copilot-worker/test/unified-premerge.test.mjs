import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIFIED_PREMERGE_CONTRACT_VERSION,
  validateMergePrRequest,
  evaluatePrMergeReadiness,
  executeHostPrMerge,
} from '../../shared/premerge.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const MERGE_SHA = '3333333333333333333333333333333333333333';

function basePayload(overrides = {}) {
  return {
    requestId: 'merge_wo_1_111111111111',
    roomId: 'sm_1',
    workOrderId: 'wo_1',
    repo: 'cloga/web-agent-hub',
    prNumber: 145,
    prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
    expectedHeadSha: SHA_A,
    expectedBaseRef: 'main',
    expectedBaseSha: SHA_B,
    riskTier: 'L2',
    requiredChecks: ['API + Adapter Unit Tests'],
    ...overrides,
  };
}

test('copilot-worker shared premerge: validates request and enforces L3 approvedHeadSha binding', () => {
  assert.equal(validateMergePrRequest(basePayload()).ok, true);
  assert.equal(validateMergePrRequest(basePayload({ expectedHeadSha: '1234567' })).code, 'INVALID_MERGE_REQUEST');
  assert.equal(validateMergePrRequest(basePayload({ expectedBaseSha: undefined })).code, 'INVALID_MERGE_REQUEST');
  assert.equal(validateMergePrRequest(basePayload({ riskTier: 'L3' })).code, 'L3_APPROVAL_REQUIRED');
  assert.equal(validateMergePrRequest(basePayload({ riskTier: 'L3', approvedHeadSha: SHA_B })).code, 'STALE_HEAD');
  assert.equal(validateMergePrRequest(basePayload({ riskTier: 'L3', approvedHeadSha: SHA_A })).ok, true);
});

test('copilot-worker shared premerge: evaluatePrMergeReadiness fails closed on head race, CI states, and policy blocks', () => {
  const greenPr = {
    state: 'OPEN',
    isDraft: false,
    headRefOid: SHA_A,
    baseRefName: 'main',
    baseRefOid: SHA_B,
    mergeStateStatus: 'CLEAN',
    url: 'https://github.com/cloga/web-agent-hub/pull/145',
    statusCheckRollup: [
      { name: 'API + Adapter Unit Tests', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ],
  };
  assert.equal(evaluatePrMergeReadiness(greenPr, { expectedHeadSha: SHA_A, requiredChecks: ['API + Adapter Unit Tests'] }).ok, true);
  assert.equal(evaluatePrMergeReadiness({ ...greenPr, headRefOid: SHA_B }, { expectedHeadSha: SHA_A }).code, 'STALE_HEAD');
  assert.equal(evaluatePrMergeReadiness({ ...greenPr, statusCheckRollup: [] }, { expectedHeadSha: SHA_A }).code, 'CI_MISSING');
  assert.equal(evaluatePrMergeReadiness({
    ...greenPr,
    statusCheckRollup: [{ name: 'API + Adapter Unit Tests', status: 'IN_PROGRESS', conclusion: '' }],
  }, { expectedHeadSha: SHA_A }).code, 'CI_PENDING');
  assert.equal(evaluatePrMergeReadiness({
    ...greenPr,
    statusCheckRollup: [{ name: 'API + Adapter Unit Tests', status: 'COMPLETED', conclusion: '' }],
  }, { expectedHeadSha: SHA_A }).code, 'CI_FAILED');
  assert.equal(evaluatePrMergeReadiness({ ...greenPr, mergeStateStatus: 'BLOCKED' }, { expectedHeadSha: SHA_A }).code, 'POLICY_BLOCKED');
  assert.equal(evaluatePrMergeReadiness(greenPr, { expectedHeadSha: SHA_A, requiredChecks: ['Missing Check'] }).code, 'CI_REQUIRED_MISSING');
});

test('copilot-worker shared premerge: executeHostPrMerge runs squash --match-head-commit without --admin and confirms merge', async () => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    if (args[1] === 'view' && calls.length === 1) {
      return {
        code: 0,
        stdout: JSON.stringify({
          number: 145,
          url: 'https://github.com/cloga/web-agent-hub/pull/145',
          state: 'OPEN',
          isDraft: false,
          headRefOid: SHA_A,
          baseRefName: 'main',
          baseRefOid: SHA_B,
          mergeStateStatus: 'CLEAN',
          statusCheckRollup: [{ name: 'API + Adapter Unit Tests', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        }),
      };
    }
    if (args[1] === 'merge') {
      assert.ok(args.includes('--squash'));
      assert.ok(args.includes('--match-head-commit'));
      assert.ok(args.includes(SHA_A));
      assert.equal(args.includes('--admin'), false);
      return { code: 0, stdout: 'Merged' };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        state: 'MERGED',
        mergeCommit: { oid: MERGE_SHA },
        headRefOid: SHA_A,
        baseRefName: 'main',
        url: 'https://github.com/cloga/web-agent-hub/pull/145',
      }),
    };
  };

  const res = await executeHostPrMerge(basePayload({ allowTier1BranchSync: true }), { runGh });
  assert.equal(res.ok, true);
  assert.equal(res.merged, true);
  assert.equal(res.mergeCommitSha, MERGE_SHA);
  assert.equal(calls.length, 3);
});

test('BEHIND updates only the bound head and returns a receipt instead of merging', async () => {
  const calls = [];
  const payload = basePayload({ allowTier1BranchSync: true });
  const pr = {
    state: 'OPEN', isDraft: false, headRefOid: SHA_A, baseRefName: 'main', baseRefOid: SHA_B, mergeStateStatus: 'BEHIND',
  };
  const runGh = async (args) => {
    calls.push(args);
    if (args[0] === 'api') return { code: 0, stdout: 'HTTP/2 202 Accepted\r\n\r\n{"message":"Updating pull request branch."}' };
    return { code: 0, stdout: JSON.stringify({ ...pr, headRefOid: calls.length > 3 ? MERGE_SHA : SHA_A }) };
  };
  const result = await executeHostPrMerge(payload, { runGh, waitForBranchUpdate: async () => {} });
  assert.equal(result.code, 'BRANCH_UPDATED_CLEAN');
  assert.equal(result.merged, false);
  assert.equal(result.headSha, MERGE_SHA);
  assert.equal(result.previousHeadSha, SHA_A);
  assert.deepEqual(calls.map(([cmd, op]) => [cmd, op]), [['pr', 'view'], ['api', '--method'], ['pr', 'view'], ['pr', 'view']]);
  assert.ok(calls[1].includes(`expected_head_sha=${SHA_A}`));
  assert.ok(calls[1].includes(`repos/${payload.repo}/pulls/${payload.prNumber}/update-branch`));
});

test('copilot-worker bridge: advertises unified pre-merge in heartbeat and handles work_order.merge_pr idempotently', async () => {
  const posted = [];
  const published = [];
  let mergeExecCount = 0;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'copilot-host-1',
    hostToken: 'tok_test',
    displayName: 'Copilot Test',
    adapterType: 'copilot-cli',
    runner: { runTurn: async () => ({}) },
    fetchImpl: async (url, init) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    executeHostPrMergeImpl: async (payload) => {
      mergeExecCount += 1;
      return {
        ok: true,
        merged: true,
        requestId: payload.requestId,
        expectedHeadSha: payload.expectedHeadSha,
        headSha: payload.expectedHeadSha,
        mergeCommitSha: MERGE_SHA,
        verifiedAt: '2026-12-14T12:00:00.000Z',
      };
    },
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, payload });
  };

  await bridge.sendHeartbeat();
  const hb = posted.find((p) => p.url.endsWith('/api/hosts/heartbeat'));
  assert.equal(hb.body.capabilities.unifiedPremerge, true);
  assert.equal(hb.body.capabilities.unifiedPremergeContractVersion, UNIFIED_PREMERGE_CONTRACT_VERSION);

  // Non-hub envelope is ignored (fail-closed)
  await bridge.handleEnvelope({ type: 'work_order.merge_pr', sessionId: 'sm_1', payload: basePayload() }, { fromHub: false });
  assert.equal(mergeExecCount, 0);

  // Trusted hub envelope executes once and posts merge-result
  await bridge.handleEnvelope({ type: 'work_order.merge_pr', sessionId: 'sm_1', payload: basePayload() }, { fromHub: true });
  assert.equal(mergeExecCount, 1);
  const mergePost = posted.find((p) => p.url.endsWith('/api/sessions/sm_1/work-orders/wo_1/merge-result'));
  assert.ok(mergePost);
  assert.equal(mergePost.body.mergeCommitSha, MERGE_SHA);
  assert.equal(published.some((e) => e.type === 'work_order.merge_pr_result' && e.payload.merged === true), true);

  // Duplicate requestId is deduplicated
  await bridge.handleEnvelope({ type: 'work_order.merge_pr', sessionId: 'sm_1', payload: basePayload() }, { fromHub: true });
  assert.equal(mergeExecCount, 1);
});
