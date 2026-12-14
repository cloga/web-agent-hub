import assert from 'node:assert/strict';
import test from 'node:test';
import { executePremerge } from '../../shared/workOrderPremerge.mjs';

const repo = 'cloga/web-agent-hub';
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const prUrl = `https://github.com/${repo}/pull/42`;
const jobs = ['api-unit', 'adapters-guardrails', 'browser-ux-probes', 'browser-ux-auth', 'browser-ux-suites'];
const protection = {
  required_status_checks: { strict: true, checks: jobs.map(context => ({ context, app_id: 15368 })) },
  enforce_admins: { enabled: true }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false },
};

function fixture(overrides = {}) {
  const { approvedHeadSha, riskTier = 'L2', branchProtection = protection, mainSha = baseSha, claimed = true } = overrides;
  const writes = [];
  return {
    writes,
    args: {
      identity: { repo, prNumber: 42, prUrl, headSha, baseSha, reviewRunId: 'sm_verify_r1', riskTier, approvedHeadSha },
      read: async (route) => {
        if (route === '/branches/main/protection') return branchProtection;
        if (route === '/branches/main') return { commit: { sha: mainSha } };
        assert.equal(route, '/pulls/42');
        return {
          number: 42, html_url: prUrl, state: 'open', draft: false, merged: false,
          head: { sha: headSha, repo: { full_name: repo } }, base: { ref: 'main', sha: baseSha, repo: { full_name: repo } },
        };
      },
      classify: async () => riskTier,
      claim: async () => claimed,
      squash: async (...args) => { writes.push(args); },
    },
  };
}

test('host performs one exact-head squash only after fresh protection, local classification and a successful claim', async () => {
  const { args, writes } = fixture();
  await executePremerge(args);
  assert.deepEqual(writes, [[42, headSha]]);
  for (const change of [
    { mainSha: 'c'.repeat(40) }, { claimed: false }, { branchProtection: {} },
    { branchProtection: { ...protection, enforce_admins: { enabled: false } } },
    { riskTier: 'L3' }, { riskTier: 'L3', approvedHeadSha: baseSha },
  ]) {
    const unsafe = fixture(change);
    await assert.rejects(executePremerge(unsafe.args));
    assert.deepEqual(unsafe.writes, []);
  }
});
