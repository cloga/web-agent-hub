import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIFIED_PREMERGE_CONTRACT_VERSION,
  executeHostPrMerge,
} from '../../shared/premerge.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const MERGE_SHA = '4444444444444444444444444444444444444444';

test('dsh-plugin bridge parity: advertises unified pre-merge, rejects a retargeted PR, and posts merge-result', async () => {
  const posted = [];
  const published = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'dsh-host-1',
    hostToken: 'tok_dsh',
    displayName: 'DSH Test',
    adapterType: 'dsh',
    runner: { runTurn: async () => ({}) },
    fetchImpl: async (url, init) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    executeHostPrMergeImpl: async (payload) => executeHostPrMerge(payload, {
      runGh: async (args) => {
        if (args[1] === 'view') {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 145,
              url: 'https://github.com/cloga/web-agent-hub/pull/145',
              state: 'OPEN',
              isDraft: false,
              headRefOid: SHA_A,
              baseRefName: 'release',
              baseRefOid: SHA_B,
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [{ name: 'API + Adapter Unit Tests', status: 'COMPLETED', conclusion: 'SUCCESS' }],
            }),
          };
        }
        assert.fail('Refusing to merge into the retargeted PR base');
      },
    }),
  });
  bridge.publishToSession = (sessionId, type, turnId, payload) => {
    published.push({ sessionId, type, payload });
  };

  await bridge.sendHeartbeat();
  const hb = posted.find((p) => p.url.endsWith('/api/hosts/heartbeat'));
  assert.equal(hb.body.capabilities.unifiedPremerge, true);
  assert.equal(hb.body.capabilities.unifiedPremergeContractVersion, UNIFIED_PREMERGE_CONTRACT_VERSION);

  await bridge.handleEnvelope({
    type: 'work_order.merge_pr',
    sessionId: 'sm_dsh',
    payload: {
      requestId: 'merge_dsh_stale_1',
      roomId: 'sm_dsh',
      workOrderId: 'wo_dsh_1',
      repo: 'cloga/web-agent-hub',
      prNumber: 145,
      prUrl: 'https://github.com/cloga/web-agent-hub/pull/145',
      expectedHeadSha: SHA_A,
      expectedBaseRef: 'main',
      expectedBaseSha: SHA_B,
      riskTier: 'L2',
    },
  }, { fromHub: true });

  const stalePost = posted.find((p) => p.url.endsWith('/api/sessions/sm_dsh/work-orders/wo_dsh_1/merge-result'));
  assert.ok(stalePost);
  assert.equal(stalePost.body.ok, false);
  assert.equal(stalePost.body.merged, false);
  assert.equal(stalePost.body.code, 'STALE_BASE');
  assert.equal(published.some((e) => e.type === 'work_order.merge_pr_result' && e.payload.code === 'STALE_BASE'), true);
});

test('DSH re-posts a cached branch-update receipt without making a second GitHub write', async () => {
  const receipts = [];
  let executions = 0;
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example', hostId: 'dsh-host-1', hostToken: 'tok_dsh', adapterType: 'dsh',
    runner: {},
    fetchImpl: async (url, init) => {
      assert.match(url, /\/merge-result$/);
      receipts.push(JSON.parse(init.body));
      return new Response(null, { status: receipts.length === 1 ? 503 : 200 });
    },
    executeHostPrMergeImpl: async ({ requestId, expectedHeadSha, expectedBaseSha, prNumber }) => {
      executions++;
      return { ok: true, merged: false, branchUpdated: true, code: 'BRANCH_UPDATED_CLEAN', requestId,
        expectedHeadSha, previousHeadSha: expectedHeadSha, headSha: MERGE_SHA, baseSha: expectedBaseSha, prNumber };
    },
  });
  const command = { type: 'work_order.merge_pr', sessionId: 'sm_dsh', payload: {
    roomId: 'sm_dsh', workOrderId: 'wo_dsh_sync', requestId: 'merge_dsh_sync', repo: 'cloga/web-agent-hub',
    prNumber: 145, expectedHeadSha: SHA_A, expectedBaseRef: 'main', expectedBaseSha: SHA_B,
    riskTier: 'L2', allowTier1BranchSync: true,
  } };
  await bridge.handleEnvelope(command, { fromHub: true });
  await bridge.handleEnvelope(command, { fromHub: true });
  assert.equal(executions, 1);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(receipts[1].headSha, MERGE_SHA);
});

test('dsh-plugin shared premerge: fails closed when GitHub does not confirm MERGED state after gh pr merge', async () => {
  let step = 0;
  const res = await executeHostPrMerge({
    requestId: 'merge_unconfirmed_1',
    roomId: 'sm_dsh',
    workOrderId: 'wo_dsh_2',
    repo: 'cloga/web-agent-hub',
    prNumber: 145,
    expectedHeadSha: SHA_A,
    riskTier: 'L1',
  }, {
    runGh: async (args) => {
      step += 1;
      if (step === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 145,
            url: 'https://github.com/cloga/web-agent-hub/pull/145',
            state: 'OPEN',
            isDraft: false,
            headRefOid: SHA_A,
            mergeStateStatus: 'CLEAN',
            statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
          }),
        };
      }
      if (step === 2) {
        assert.equal(args.includes('--admin'), false);
        return { code: 0, stdout: 'ok' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ state: 'OPEN', mergeCommit: null, headRefOid: SHA_A }),
      };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.merged, false);
  assert.equal(res.code, 'MERGE_UNCONFIRMED');
  assert.notEqual(res.mergeCommitSha, MERGE_SHA);
});
