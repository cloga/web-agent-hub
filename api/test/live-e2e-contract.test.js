'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractWorkOrderDeliveryEvidence } = require('../src/lib/workOrderDeliveryEvidence');
const { runStage1DeterministicPrecheck } = require('../src/lib/superMasterVerifier');
const { createGitHubIssueReader, PREMERGE_REQUIRED_CHECKS } = require('../src/lib/githubIssueEvidence');
const { normalizeReleaseStatus } = require('../src/lib/workOrderInbox');
const { compactWorkOrderForStatus } = require('../src/lib/workOrders');
const { recordHostPrMergeResult } = require('../src/lib/superMasterVerifier');
const { MemoryStore } = require('../src/lib/store');

const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), repo = 'example/repo', prNumber = 12;
const binding = { headSha, repo, prNumber };
const delivery = { ...binding, state: 'pr_ready', riskTier: 'L1', prUrl: `https://github.com/${repo}/pull/${prNumber}` };
const order = { workOrderId: 'w', roomId: 'r', status: 'completed', verificationStrategy: 'hub_unified_premerge', projectRepo: { repo } };
const check = (d, gh) => runStage1DeterministicPrecheck({ ...order, deliveryEvidence: d }, { githubVerification: gh });
const extract = (structured, content) => extractWorkOrderDeliveryEvidence({ role: 'assistant', status: 'completed', turnId: 't',
  deliveryEvidence: structured, content }, order, { sessionId: 's', turnId: 't' });

test('pr_ready preserves optional declarations across receipt sources and rejects malformed or contradictory declarations', () => {
  assert.ok(!Object.hasOwn(extract(delivery), 'live_e2e'));
  for (const track of ['web_live', 'api_live', 'protocol_live', 'canary_observation', 'exempt']) {
    const declared = { ...delivery, live_e2e: { track } };
    assert.deepEqual(extract(delivery, JSON.stringify(declared)).live_e2e, { track });
  }
  for (const invalid of [null, [], {}, 'web_live', { track: 'WEB_LIVE' }, { track: 'exempt', changedFiles: ['docs/fake.md'] }]) {
    assert.deepEqual(extract({ ...delivery, live_e2e: invalid }), { deliveryEvidenceError: 'invalid_live_e2e' });
  }
  const conflicting = extract({ ...delivery, live_e2e: { track: 'web_live' } }, JSON.stringify({ ...delivery, live_e2e: { track: 'api_live' } }));
  assert.deepEqual(conflicting, { deliveryEvidenceError: 'invalid_live_e2e' });
  const legacy = { ...order, verificationStrategy: 'legacy_dual', resultPreview: 'Tests PASSED at PR #12.' };
  assert.equal(runStage1DeterministicPrecheck(legacy).passed, true);
  const rejected = runStage1DeterministicPrecheck({ ...legacy, deliveryEvidence: conflicting });
  assert.equal(rejected.passed, false);
  assert.equal(rejected.diagnosticOnly, false);
});

test('GitHub operation contracts reject explicit live_e2e rather than silently dropping it', () => {
  for (const [contract, extra] of [
    [{ state: 'issue_created', title: 'Requested' }, { issueNumber: 5, issueUrl: `https://github.com/${repo}/issues/5` }],
    [{ state: 'pr_merged', prNumber, headSha }, { headSha, prNumber, mergeSha: baseSha, prUrl: delivery.prUrl }],
  ]) {
    const operationOrder = { ...order, verificationStrategy: 'legacy_dual', configSnapshot: { projectRepo: { repo }, deliveryContract: contract } };
    const receipt = { state: contract.state, repo, ...extra };
    const read = value => extractWorkOrderDeliveryEvidence({ role: 'assistant', status: 'completed', turnId: 't', content: JSON.stringify(value) },
      operationOrder, { sessionId: 's', turnId: 't' });
    assert.equal(read(receipt).state, contract.state);
    for (const live_e2e of [null, { track: 'api_live' }]) {
      const error = read({ ...receipt, live_e2e });
      assert.deepEqual(error, { deliveryEvidenceError: 'invalid_live_e2e' });
      const result = runStage1DeterministicPrecheck({ ...operationOrder, deliveryEvidence: error, resultPreview: 'Test PASSED.' });
      assert.equal(result.passed, false);
      assert.equal(result.diagnosticOnly, false);
    }
  }
});

test('stage 1 requires independent GitHub verification of docs/test-only changes, never worker paths', async (t) => {
  for (const [label, files, ok, overrides = {}] of [
    ['docs and tests', [{ status: 'modified', filename: 'docs/plan.md' }, { status: 'added', filename: 'api/test/foo.test.js' }], true],
    ['source', [{ status: 'modified', filename: 'api/src/foo.js' }], false],
    ['runtime markdown', [{ status: 'modified', filename: 'api/src/example.md' }], false],
    ['executable config directory', [{ status: 'added', filename: '.github/actions/tool/README.md' }], false],
    ['skill instructions', [{ status: 'modified', filename: '.agents/skills/tool/SKILL.md' }], false],
    ['renamed source', [{ status: 'renamed', previous_filename: 'api/src/foo.js', filename: 'api/test/foo.test.js' }], false],
    ['rename missing origin', [{ status: 'renamed', filename: 'docs/plan.md' }], false],
    ['empty', [], false], ['incomplete', [{ status: 'added', filename: 'README.md' }], false, { count: 2 }],
    ['base moved', [{ status: 'modified', filename: 'README.md' }], false, { move: true }],
  ]) await t.test(label, async (t) => {
    let prReads = 0;
    t.mock.method(globalThis, 'fetch', async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/pulls/12')) return Response.json({ number: prNumber, state: 'open', draft: false, html_url: delivery.prUrl,
        head: { sha: headSha }, base: { repo: { full_name: repo }, sha: (++prReads === 2 && overrides.move) ? headSha : baseSha }, changed_files: overrides.count ?? files.length });
      if (path.endsWith('/pulls/12/files')) return Response.json(files);
      if (path.endsWith('/ci.yml/runs')) return Response.json({ total_count: 1, workflow_runs: [{ id: 8, check_suite_id: 9, path: '.github/workflows/ci.yml',
        status: 'completed', conclusion: 'success', event: 'pull_request', head_sha: headSha, pull_requests: [{ number: prNumber, head: { sha: headSha } }] }] });
      assert.ok(path.endsWith('/check-suites/9/check-runs'));
      return Response.json({ total_count: 5, check_runs: PREMERGE_REQUIRED_CHECKS.map(name => ({ name, head_sha: headSha, app: { id: 15368 }, status: 'completed', conclusion: 'success' })) });
    });
    const live_e2e = { track: 'exempt' };
    const gh = await createGitHubIssueReader(repo).verifyPremerge({ ...binding, live_e2e });
    const result = check({ ...delivery, live_e2e, changedFiles: ['README.md'] }, gh);
    assert.equal(result.passed, ok, JSON.stringify(result.blockers));
    if (ok) assert.deepEqual(result.prReady.live_e2e, live_e2e);
  });
});

test('release status preserves legacy stages and projects only ledger-owned live observations', () => {
  const releaseStatus = { merged: { status: 'confirmed', sha: headSha }, deployed: { status: 'confirmed', sha: headSha }, hostUpdated: { status: 'unconfirmed' },
    stage: 'live_verified', deployedCommit: headSha, liveVerified: true, probeTrack: 'api_live', probeEvidence: 'probe-123', checkedAt: '2026-12-15T00:00:00.000Z' };
  assert.deepEqual(normalizeReleaseStatus({ releaseStatus }), releaseStatus);
  assert.deepEqual(compactWorkOrderForStatus({ ...order, releaseStatus }).releaseStatus, releaseStatus);
  assert.notEqual(normalizeReleaseStatus({ deliveryEvidence: releaseStatus }).liveVerified, true);
  assert.notEqual(normalizeReleaseStatus({ releaseStatus: { ...releaseStatus, probeEvidence: '' } }).stage, 'live_verified');
});

test('deployed and live_failed remain distinct from live_verified in both ledger and compact status', () => {
  const checkedAt = '2026-12-15T00:00:00.000Z';
  const legacy = { merged: { status: 'confirmed', prNumber, sha: headSha, verifiedAt: checkedAt },
    deployed: { status: 'confirmed', sha: headSha, version: '1.2.3', sha256: 'c'.repeat(64), verifiedAt: checkedAt },
    hostUpdated: { status: 'unconfirmed', note: 'No heartbeat yet' } };
  for (const project of [releaseStatus => normalizeReleaseStatus({ releaseStatus }),
    releaseStatus => compactWorkOrderForStatus({ ...order, releaseStatus }).releaseStatus]) {
    const old = project(legacy);
    for (const key of Object.keys(legacy)) assert.deepEqual(old[key], legacy[key]);
    const deployed = { ...legacy, stage: 'deployed', deployedCommit: headSha, liveVerified: false,
      probeTrack: 'protocol_live', probeEvidence: '', checkedAt: '' };
    assert.deepEqual(project(deployed), deployed);
    const failed = { ...deployed, stage: 'live_failed', probeEvidence: 'probe-failed-123', checkedAt };
    assert.deepEqual(project(failed), failed);
    assert.equal(project({ ...failed, liveVerified: true }).liveVerified, false);
  }
});

test('only a bound confirmed merge writes merged; callback live claims do not advance the ledger', async (t) => {
  const store = new MemoryStore();
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner' }]);
  await store.createSession({ sessionId: 'r', hostId: 'host', memberId: 'owner', isSuperMaster: true });
  const requestId = `merge_w_${headSha.slice(0, 12)}`;
  const at = new Date().toISOString();
  const deliveryEvidence = { ...delivery, live_e2e: { track: 'protocol_live' } };
  await store.createWorkOrder('r', { ...order, headSha, deliveryEvidence, targetHostIds: ['host'], ownerKind: 'super_master',
    verificationRunId: 'review', verificationStatus: 'verified',
    verificationHistory: [{ verdict: 'verified', isolatedVerifier: true, reviewedSha: headSha, verificationRunId: 'review', at }],
    mergeState: { ...binding, hostId: 'host', requestId, prUrl: delivery.prUrl, riskTier: 'L1',
      status: 'merging', dispatchedAt: at, reviewerVerified: true, reviewedHeadSha: headSha },
    verificationPrecheck: check(deliveryEvidence, { ...binding, status: 'passed', runId: 8,
      approvalPolicy: { status: 'verified', matchedPaths: [] },
      checkRuns: PREMERGE_REQUIRED_CHECKS.map(name => ({ name, headSha, status: 'completed', conclusion: 'success' })) }) });
  const args = { store, roomId: 'r', workOrderId: 'w', hostId: 'host', body: { ok: true, merged: true, expectedHeadSha: headSha,
    requestId, mergeCommitSha: baseSha, liveVerified: true, stage: 'live_verified', deployedCommit: baseSha, checkedAt: '2026-12-15T00:00:00Z' } };
  const stale = await recordHostPrMergeResult({ ...args, body: { ...args.body, requestId: 'stale' } });
  assert.equal(stale.status, 409);
  assert.equal((await store.getWorkOrder('r', 'w')).releaseStatus, undefined);
  const { workOrder } = await recordHostPrMergeResult(args);
  const { merged, ...actual } = workOrder.releaseStatus;
  assert.equal(merged.sha, baseSha);
  assert.deepEqual(actual, { stage: 'merged', deployedCommit: '', liveVerified: false, probeTrack: 'protocol_live', probeEvidence: '', checkedAt: '' });
});
