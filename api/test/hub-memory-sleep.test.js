'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name) {
  if (name === '@azure/functions') return { app: { http() {} } };
  return originalLoad.apply(this, arguments);
};
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { superMasterMemoryPartition } = require('../src/lib/storeShared');
const { indexedTable } = require('./helpers/indexed-table');
const { signSessionToken, buildSessionCookie } = require('../src/lib/auth');
const { saveHubMemory } = require('../src/lib/hubMemory');
const {
  DEFAULT_SIMILARITY_MERGE_THRESHOLD,
  DEFAULT_BORDERLINE_LOW,
  MAX_SLEEP_TX_WRITES,
  cosineSimilarity,
  previewSleepCycle,
  applySleepCycle,
} = require('../src/lib/hubMemorySleep');
const {
  CRYSTAL_THRESHOLDS,
  evaluateCrystalStage,
  enforceSeedSlots,
  confirmFormalCrystal,
} = require('../src/lib/hubMemoryCrystal');
const {
  queueDreamingProposals,
  listDreamingProposals,
  attachProposalCrystalSignals,
} = require('../src/lib/hubMemoryProposals');
const { dreamingEvidenceInputs, evidenceKey } = require('../src/lib/hubMemoryDreamingEvidence');
const {
  handleMemorySleepPreview,
  handleMemorySleepApply,
} = require('../src/functions/memory');
Module._load = originalLoad;

const NOW = Date.parse('2026-12-28T00:00:00.000Z');
const DAY_MS = 24 * 3600 * 1000;

const mem = (overrides = {}) => ({
  id: 'm_default',
  scope: 'global',
  category: 'preference',
  title: 'Memory title',
  content: 'Always keep responses concise and accurate.',
  source: 'owner_explicit',
  pinned: false,
  active: true,
  updatedAt: '2026-12-20T00:00:00.000Z',
  ...overrides,
});

const httpReq = (method, memberId = 'owner', body = {}, query = '') => ({
  method,
  url: `http://localhost/api/memory/sleep/preview${query}`,
  headers: memberId
    ? { cookie: buildSessionCookie(signSessionToken(memberId), { secure: false }).split(';')[0] }
    : {},
  params: {},
  json: async () => body,
});

test('Layer 1: exact normalized dedup keeps highest-rank survivor and respects scope boundary', () => {
  const items = [
    mem({ id: 'm_old', source: 'dreaming', content: '  Use   verify:fast before push ', updatedAt: '2026-12-01T00:00:00.000Z' }),
    mem({ id: 'm_owner', source: 'owner_explicit', content: 'use verify:fast before push', updatedAt: '2026-12-02T00:00:00.000Z' }),
    mem({ id: 'm_newer_dream', source: 'dreaming', content: 'USE VERIFY:FAST BEFORE PUSH', updatedAt: '2026-12-25T00:00:00.000Z' }),
    mem({ id: 'm_repo', scope: 'repo:acme/core', source: 'project_lead', content: 'use verify:fast before push', updatedAt: '2026-12-03T00:00:00.000Z' }),
  ];

  // Default dedupAcrossScopes=false keeps repo scope separate from global scope.
  const sameScope = previewSleepCycle(items, { nowMs: NOW });
  assert.equal(sameScope.examined, 4);
  assert.equal(sameScope.summary.exactDuplicates, 2);
  assert.equal(sameScope.summary.expired, 0);
  assert.equal(sameScope.summary.nearDuplicates, 0);
  assert.equal(sameScope.summary.borderlineClusters, 0);
  const archivedIds = sameScope.archiveProposed.map((entry) => entry.id).sort();
  assert.deepEqual(archivedIds, ['m_newer_dream', 'm_old']);
  for (const proposed of sameScope.archiveProposed) {
    assert.equal(proposed.reason, 'exact_duplicate');
    assert.equal(proposed.mergedInto, 'm_owner');
    assert.equal(proposed.scope, 'global');
  }

  // With dedupAcrossScopes=true, repo entry is also deduplicated against m_owner.
  const crossScope = previewSleepCycle(items, { nowMs: NOW, dedupAcrossScopes: true });
  assert.equal(crossScope.summary.exactDuplicates, 3);
  assert.ok(crossScope.archiveProposed.some((entry) => entry.id === 'm_repo' && entry.mergedInto === 'm_owner'));

  // Tie-breakers: pinned > owner_explicit > newest updatedAt > lowest id.
  const pinnedWins = previewSleepCycle([
    mem({ id: 'a_owner', source: 'owner_explicit', pinned: false, updatedAt: '2026-12-27T00:00:00.000Z', content: 'NFKC Ｖerify' }),
    mem({ id: 'z_pinned', source: 'dreaming', pinned: true, updatedAt: '2026-12-01T00:00:00.000Z', content: 'nfkc verify' }),
  ], { nowMs: NOW });
  assert.equal(pinnedWins.archiveProposed.length, 1);
  assert.equal(pinnedWins.archiveProposed[0].id, 'a_owner');
  assert.equal(pinnedWins.archiveProposed[0].mergedInto, 'z_pinned');

  const idTieBreak = previewSleepCycle([
    mem({ id: 'm_b', updatedAt: '2026-12-20T00:00:00.000Z', content: 'Same content' }),
    mem({ id: 'm_a', updatedAt: '2026-12-20T00:00:00.000Z', content: 'same content' }),
  ], { nowMs: NOW });
  assert.equal(idTieBreak.archiveProposed.length, 1);
  assert.equal(idTieBreak.archiveProposed[0].id, 'm_b');
  assert.equal(idTieBreak.archiveProposed[0].mergedInto, 'm_a');
});

test('Layer 1: marks expired temporary memories and ignores already-archived or superseded rows', () => {
  const items = [
    mem({ id: 'exp_ttl', memoryKind: 'fact', expiresAt: '2026-12-27T23:59:59.000Z', content: 'Temp server IP' }),
    mem({ id: 'exp_flag', memoryStatus: 'expired', content: 'Old sprint freeze' }),
    mem({ id: 'exp_archived', active: false, memoryKind: 'fact', expiresAt: '2026-12-01T00:00:00.000Z', content: 'Already archived' }),
    mem({ id: 'superseded_row', supersededBy: 'fresh_fact', content: 'Replaced fact' }),
    mem({ id: 'fresh_fact', memoryKind: 'fact', expiresAt: '2027-01-03T00:00:00.000Z', content: 'Temp server IP' }),
  ];

  const preview = previewSleepCycle(items, { nowMs: NOW });
  assert.equal(preview.examined, 3);
  assert.equal(preview.summary.expired, 2);
  assert.equal(preview.summary.exactDuplicates, 0);
  const reasons = Object.fromEntries(preview.archiveProposed.map((entry) => [entry.id, entry.reason]));
  assert.deepEqual(reasons, { exp_ttl: 'expired_ttl', exp_flag: 'expired_ttl' });
});

test('Layer 2: Unicode n-gram cosine similarity handles English, CJK, and mixed text accurately', () => {
  assert.equal(cosineSimilarity('', ''), 0);
  assert.equal(cosineSimilarity('concise reply', ''), 0);
  assert.equal(cosineSimilarity('Always run verify:fast', 'Always run verify:fast'), 1);

  const enNearA = 'Always run npm run verify:fast inside the isolated worktree before pushing any commit.';
  const enNearB = 'Always run npm run verify:fast inside the isolated worktree before pushing any commits.';
  const enSim = cosineSimilarity(enNearA, enNearB);
  assert.equal(enSim, cosineSimilarity(enNearB, enNearA));
  assert.ok(enSim >= DEFAULT_SIMILARITY_MERGE_THRESHOLD, `expected >= 0.92, got ${enSim}`);

  const cjkNearA = '所有前端界面修改必须在移动端三百六十像素与三百九十像素视口下验证无横向溢出与遮挡问题';
  const cjkNearB = '所有前端界面修改必须在移动端三百六十像素与三百九十像素视口下验证无横向溢出与重叠问题';
  const cjkSim = cosineSimilarity(cjkNearA, cjkNearB);
  assert.ok(cjkSim >= DEFAULT_SIMILARITY_MERGE_THRESHOLD, `expected >= 0.92, got ${cjkSim}`);

  const mixedA = '在 Windows 上优先使用 PowerShell 运行 verify:fast 检查记忆模块逻辑';
  const mixedB = '在 Windows 上优先使用 PowerShell 运行 verify:fast 检查记忆模块代码';
  const mixedSim = cosineSimilarity(mixedA, mixedB);
  assert.ok(mixedSim >= 0.85 && mixedSim < 1, `expected high mixed similarity, got ${mixedSim}`);

  const unrelatedSim = cosineSimilarity('优先使用中文简洁回复', 'Enable strict CSP headers on static web apps');
  assert.equal(unrelatedSim, 0);

  const preview = previewSleepCycle([
    mem({ id: 'en_new', title: 'Verify fast EN', content: enNearA, updatedAt: '2026-12-26T00:00:00.000Z' }),
    mem({ id: 'en_old', title: 'Verify fast EN old', content: enNearB, updatedAt: '2026-12-10T00:00:00.000Z' }),
    mem({ id: 'cjk_new', title: '移动端检查', content: cjkNearA, updatedAt: '2026-12-26T00:00:00.000Z' }),
    mem({ id: 'cjk_old', title: '移动端检查旧', content: cjkNearB, updatedAt: '2026-12-10T00:00:00.000Z' }),
    mem({ id: 'cjk_other_scope', scope: 'host:win-box', title: '移动端检查宿主', content: cjkNearB, updatedAt: '2026-12-01T00:00:00.000Z' }),
  ], { nowMs: NOW });

  assert.equal(preview.summary.nearDuplicates, 2);
  const nearById = Object.fromEntries(preview.archiveProposed.map((entry) => [entry.id, entry]));
  assert.equal(nearById.en_old.reason, 'near_duplicate');
  assert.equal(nearById.en_old.mergedInto, 'en_new');
  assert.ok(nearById.en_old.similarity >= DEFAULT_SIMILARITY_MERGE_THRESHOLD);
  assert.equal(nearById.cjk_old.reason, 'near_duplicate');
  assert.equal(nearById.cjk_old.mergedInto, 'cjk_new');
  assert.ok(nearById.cjk_old.similarity >= DEFAULT_SIMILARITY_MERGE_THRESHOLD);
  assert.equal(nearById.cjk_other_scope, undefined, 'different scope must not be merged in Layer 2');
});

test('Pinned protection: pinned entries are never auto-archived in favor of unpinned or other pinned entries', () => {
  const baseText = 'Always run npm run verify:fast inside the isolated worktree before pushing any commit.';
  const nearText = 'Always run npm run verify:fast inside the isolated worktree before pushing any commits.';

  const preview = previewSleepCycle([
    mem({ id: 'unpinned_newer', pinned: false, source: 'owner_explicit', updatedAt: '2026-12-27T00:00:00.000Z', content: baseText }),
    mem({ id: 'pinned_older', pinned: true, source: 'dreaming', updatedAt: '2026-12-01T00:00:00.000Z', content: nearText }),
    mem({ id: 'pinned_second', pinned: true, source: 'dreaming', updatedAt: '2026-12-02T00:00:00.000Z', content: baseText }),
    mem({ id: 'pinned_expired', pinned: true, memoryKind: 'fact', expiresAt: '2026-12-01T00:00:00.000Z', content: 'Pinned expired note' }),
  ], { nowMs: NOW });

  assert.equal(preview.archiveProposed.length, 1);
  assert.equal(preview.archiveProposed[0].id, 'unpinned_newer');
  assert.equal(preview.archiveProposed[0].reason, 'exact_duplicate');
  assert.equal(preview.archiveProposed[0].mergedInto, 'pinned_second');
  assert.ok(preview.archiveProposed.every((entry) => !entry.id.startsWith('pinned_')));
});

test('Layer 3: borderline clusters in [0.65, 0.92) propose synthesis previews without archiving and support safe llmSynthesizer hook', () => {
  const enBorderA = 'Always run npm run verify:fast in the isolated worktree before pushing changes.';
  const enBorderB = 'Always run npm run verify:fast in the isolated worktree and confirm CI checks.';
  const simEn = cosineSimilarity(enBorderA, enBorderB);
  assert.ok(simEn >= DEFAULT_BORDERLINE_LOW && simEn < DEFAULT_SIMILARITY_MERGE_THRESHOLD, `got ${simEn}`);

  const cjkBorderA = '所有前端页面修改必须在移动端视口下检查无横向溢出并运行本地校验';
  const cjkBorderB = '所有前端页面修改必须在移动端视口下检查无横向溢出并且保持风格克制';
  const simCjk = cosineSimilarity(cjkBorderA, cjkBorderB);
  assert.ok(simCjk >= DEFAULT_BORDERLINE_LOW && simCjk < DEFAULT_SIMILARITY_MERGE_THRESHOLD, `got ${simCjk}`);

  const items = [
    mem({ id: 'b_en_1', title: 'Worktree verify', content: enBorderA, updatedAt: '2026-12-26T00:00:00.000Z' }),
    mem({ id: 'b_en_2', title: 'Worktree CI', content: enBorderB, updatedAt: '2026-12-25T00:00:00.000Z' }),
    mem({ id: 'b_cjk_1', title: '移动端检验', content: cjkBorderA, updatedAt: '2026-12-26T00:00:00.000Z' }),
    mem({ id: 'b_cjk_2', title: '移动端风格', content: cjkBorderB, updatedAt: '2026-12-25T00:00:00.000Z' }),
  ];

  const preview = previewSleepCycle(items, { nowMs: NOW });
  assert.equal(preview.archiveProposed.length, 0, 'borderline clusters must never auto-archive');
  assert.equal(preview.summary.borderlineClusters, 2);
  assert.equal(preview.synthesisProposed.length, 2);
  for (const cluster of preview.synthesisProposed) {
    assert.match(cluster.clusterId, /^cluster_[0-9a-f]{12}$/);
    assert.equal(cluster.scope, 'global');
    assert.equal(cluster.sourceIds.length, 2);
    assert.equal(cluster.titles.length, 2);
    assert.ok(cluster.maxSimilarity >= DEFAULT_BORDERLINE_LOW && cluster.maxSimilarity < DEFAULT_SIMILARITY_MERGE_THRESHOLD);
    assert.ok(cluster.suggestedTitle.length > 0 && cluster.suggestedTitle.length <= 80);
    assert.ok(cluster.suggestedContent.length > 0 && cluster.suggestedContent.length <= 400);
  }

  // Deterministic clusterId across repeated calls.
  const repeat = previewSleepCycle(items, { nowMs: NOW });
  assert.deepEqual(repeat.synthesisProposed, preview.synthesisProposed);

  // Injectable llmSynthesizer hook works when clean, and rejects credential output safely.
  const withHook = previewSleepCycle(items.slice(0, 2), {
    nowMs: NOW,
    llmSynthesizer: () => ({ suggestedTitle: 'Unified worktree check', suggestedContent: 'Run verify:fast and verify CI.' }),
  });
  assert.equal(withHook.synthesisProposed[0].suggestedTitle, 'Unified worktree check');
  assert.equal(withHook.synthesisProposed[0].suggestedContent, 'Run verify:fast and verify CI.');

  const withSecretHook = previewSleepCycle(items.slice(0, 2), {
    nowMs: NOW,
    llmSynthesizer: () => ({ suggestedTitle: 'Leaked', suggestedContent: 'Use token ghp_secret123456' }),
  });
  assert.doesNotMatch(withSecretHook.synthesisProposed[0].suggestedContent, /ghp_/);
});

test('applySleepCycle atomically archives only eligible non-pinned IDs and preserves data', async () => {
  const store = new MemoryStore();
  const survivor = await saveHubMemory(store, 'owner', {
    category: 'preference', title: 'Keep short', content: 'Always keep responses concise and clear.', pinned: true,
  }, { nowMs: NOW - 2 * DAY_MS });
  const dup = await saveHubMemory(store, 'owner', {
    category: 'preference', title: 'Keep short copy', content: '  always keep responses concise and clear. ',
  }, { nowMs: NOW - DAY_MS });
  const willPin = await saveHubMemory(store, 'owner', {
    category: 'preference', title: 'Keep short copy 2', content: 'ALWAYS KEEP RESPONSES CONCISE AND CLEAR.',
  }, { nowMs: NOW - DAY_MS });
  const expired = await saveHubMemory(store, 'owner', {
    category: 'decision', memoryKind: 'fact', title: 'Old deploy window', content: 'Freeze ended yesterday.',
    expiresAt: new Date(NOW - 1000).toISOString(),
  }, { nowMs: NOW - 5 * DAY_MS });

  const initialPreview = previewSleepCycle(await store.listSuperMasterMemory('owner'), { nowMs: NOW });
  assert.equal(initialPreview.archiveProposed.length, 3);

  // Confirm=false is rejected.
  await assert.rejects(
    applySleepCycle(store, 'owner', { confirm: false, archiveIds: [dup.id], nowMs: NOW }),
    { status: 400, code: 'SLEEP_CONFIRM_REQUIRED' },
  );

  // Pin one candidate after preview to verify live re-validation guards it.
  await saveHubMemory(store, 'owner', { pinned: true }, { memoryId: willPin.id, nowMs: NOW });

  const applied = await applySleepCycle(store, 'owner', {
    confirm: true,
    archiveIds: [dup.id, expired.id, willPin.id, survivor.id, 'nonexistent_id'],
    nowMs: NOW,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.archivedCount, 2);
  assert.deepEqual(applied.archivedIds, [dup.id, expired.id]);
  assert.deepEqual(applied.skippedIds, [willPin.id, survivor.id, 'nonexistent_id']);

  // Rows are archived (active: false), never deleted irreversibly.
  const allRows = await store.listSuperMasterMemory('owner');
  assert.equal(allRows.length, 4);
  assert.equal(allRows.find((row) => row.id === dup.id).active, false);
  assert.equal(allRows.find((row) => row.id === expired.id).active, false);
  assert.equal(allRows.find((row) => row.id === willPin.id).active, true);
  assert.equal(allRows.find((row) => row.id === survivor.id).active, true);

  // Fresh preview has nothing left to archive.
  const afterPreview = previewSleepCycle(allRows, { nowMs: NOW });
  assert.equal(afterPreview.archiveProposed.length, 0);
});

test('HTTP /api/memory/sleep/preview and /api/memory/sleep/apply enforce auth, ACL, dry-run, and confirmation', async () => {
  const before = { ...process.env };
  process.env.HUB_SESSION_SECRET = 'test-sleep-cookie-secret';
  process.env.HUB_OWNER_GITHUB_LOGIN = 'example-owner';
  process.env.HUB_MEMBERS_JSON = JSON.stringify([
    { memberId: 'owner', role: 'owner', githubLogin: 'example-owner' },
    { memberId: 'alice', role: 'member', githubLogin: 'alice' },
  ]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    await store.saveProject('owner', {
      projectId: 'proj_core', ownerMemberId: 'owner', slug: 'core', name: 'Core',
      primaryRepo: 'acme/core', additionalRepos: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    });
    await store.saveAgentNode({ agentId: 'host_owner', adapterType: 'copilot-cli', allowedMembers: ['owner'] });

    // Unauthenticated rejected.
    const unauthPreview = await handleMemorySleepPreview(httpReq('POST', ''));
    assert.equal(unauthPreview.status, 401);
    assert.equal(unauthPreview.headers['Cache-Control'], 'no-store');
    assert.equal((await handleMemorySleepApply(httpReq('POST', '', { confirm: true, archiveIds: [] }))).status, 401);

    // Seed owner memories (global duplicate + repo duplicate + forbidden host scope for alice).
    const ownerKeep = await saveHubMemory(store, 'owner', {
      category: 'preference', title: 'Keep', content: 'Prefer terse bullet output.', pinned: true,
    });
    const ownerDup = await saveHubMemory(store, 'owner', {
      category: 'preference', title: 'Dup', content: 'prefer terse bullet output.',
    });
    const repoKeep = await saveHubMemory(store, 'owner', {
      scope: 'repo:acme/core', category: 'decision', title: 'Repo keep', content: 'Use node:test for API tests.', pinned: true,
    });
    const repoDup = await saveHubMemory(store, 'owner', {
      scope: 'repo:acme/core', category: 'decision', title: 'Repo dup', content: 'use node:test for api tests.',
    });
    const aliceDup1 = await saveHubMemory(store, 'alice', {
      category: 'preference', title: 'Alice keep', content: 'Always summarize diffs first.', pinned: true,
    });
    const aliceDup2 = await saveHubMemory(store, 'alice', {
      category: 'preference', title: 'Alice dup', content: 'always summarize diffs first.',
    });

    // Non-owner cannot preview/apply owner's project or unauthorized host or repo scope.
    assert.equal((await handleMemorySleepPreview(httpReq('POST', 'alice', { projectId: 'proj_core' }))).status, 403);
    assert.equal((await handleMemorySleepPreview(httpReq('POST', 'alice', { scope: 'repo:acme/core' }))).status, 403);
    assert.equal((await handleMemorySleepPreview(httpReq('POST', 'alice', { scope: 'host:host_owner' }))).status, 403);

    // Owner Chief preview is read-only and scopes only to Chief memory (excludes repo:*).
    const previewRes = await handleMemorySleepPreview(httpReq('POST', 'owner', {}));
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers['Cache-Control'], 'no-store');
    assert.equal(previewRes.jsonBody.ok, true);
    assert.equal(previewRes.jsonBody.examined, 2);
    assert.deepEqual(previewRes.jsonBody.archiveProposed.map((entry) => entry.id), [ownerDup.id]);
    assert.equal((await store.getHubMemory('owner', ownerDup.id)).active, true, 'preview must be read-only');

    // Apply without confirm: true fails.
    assert.equal((await handleMemorySleepApply(httpReq('POST', 'owner', { confirm: false, archiveIds: [ownerDup.id] }))).status, 400);

    // Apply attempting to archive a repo memory from Chief scope returns 403.
    assert.equal((await handleMemorySleepApply(httpReq('POST', 'owner', { confirm: true, archiveIds: [repoDup.id] }))).status, 403);

    // Apply on Chief scope archives ownerDup and safely skips aliceDup2 (cross-member isolation).
    const applyRes = await handleMemorySleepApply(httpReq('POST', 'owner', {
      confirm: true,
      archiveIds: [ownerDup.id, ownerKeep.id, aliceDup2.id],
    }));
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.headers['Cache-Control'], 'no-store');
    assert.deepEqual(applyRes.jsonBody, {
      ok: true,
      archivedCount: 1,
      archivedIds: [ownerDup.id],
      skippedIds: [ownerKeep.id, aliceDup2.id],
    });
    assert.equal((await store.getHubMemory('owner', ownerDup.id)).active, false);
    assert.equal((await store.getHubMemory('alice', aliceDup2.id)).active, true);

    // Owner project scope preview + apply works cleanly for repo:acme/core.
    const projPreview = await handleMemorySleepPreview(httpReq('POST', 'owner', { projectId: 'proj_core' }));
    assert.equal(projPreview.status, 200);
    assert.deepEqual(projPreview.jsonBody.archiveProposed.map((entry) => entry.id), [repoDup.id]);
    const projApply = await handleMemorySleepApply(httpReq('POST', 'owner', {
      projectId: 'proj_core', confirm: true, archiveIds: [repoDup.id, repoKeep.id],
    }));
    assert.equal(projApply.status, 200);
    assert.equal(projApply.jsonBody.archivedCount, 1);
    assert.deepEqual(projApply.jsonBody.archivedIds, [repoDup.id]);
    assert.deepEqual(projApply.jsonBody.skippedIds, [repoKeep.id]);

    // Member alice can preview & apply her own Chief scope.
    const aliceApply = await handleMemorySleepApply(httpReq('POST', 'alice', {
      confirm: true, archiveIds: [aliceDup2.id, aliceDup1.id],
    }));
    assert.equal(aliceApply.status, 200);
    assert.equal(aliceApply.jsonBody.archivedCount, 1);
    assert.deepEqual(aliceApply.jsonBody.archivedIds, [aliceDup2.id]);
  } finally {
    resetStoreForTest(null);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

test('Crystal gate: dispersion-first stages deduplicate noisy turns, enforce spread, and detect dormancy', () => {
  assert.deepEqual(CRYSTAL_THRESHOLDS, {
    contour: { count: 4, turns: 3, spread: 2 },
    nucleus: { count: 8, turns: 5, spread: 2 },
    seedSlots: 3,
    dormantAfterMs: 14 * DAY_MS,
  });

  // Same turn repeating 10x counts ONCE!
  const noisyTurn = Array.from({ length: 10 }, () => ({
    sessionId: 'sess_1', turnId: 'turn_1', observedAt: new Date(NOW - DAY_MS).toISOString(),
  }));
  const noisyEval = evaluateCrystalStage(noisyTurn, {}, NOW);
  assert.equal(noisyEval.count, 1);
  assert.equal(noisyEval.turns, 1);
  assert.equal(noisyEval.distinctSessions, 1);
  assert.equal(noisyEval.distinctDays, 1);
  assert.equal(noisyEval.spread, 1);
  assert.equal(noisyEval.stage, 'raw');
  assert.equal(noisyEval.readyForConfirmation, false);

  // 8 distinct turns in 1 single session on 1 single day -> spread=1 (< 2) stays raw!
  const singleSessionDay = Array.from({ length: 8 }, (_, idx) => ({
    sessionId: 'sess_only', turnId: `turn_${idx}`, observedAt: new Date(NOW - 3600 * 1000 + idx * 1000).toISOString(),
  }));
  const concentratedEval = evaluateCrystalStage(singleSessionDay, {}, NOW);
  assert.equal(concentratedEval.count, 8);
  assert.equal(concentratedEval.turns, 8);
  assert.equal(concentratedEval.spread, 1);
  assert.equal(concentratedEval.stage, 'raw');
  assert.equal(concentratedEval.readyForConfirmation, false);

  // 4 turns across 2 sessions -> contour (not ready for confirmation yet).
  const contourObs = [
    { sessionId: 's1', turnId: 't1', observedAt: new Date(NOW - 2 * DAY_MS).toISOString() },
    { sessionId: 's1', turnId: 't2', observedAt: new Date(NOW - 2 * DAY_MS).toISOString() },
    { sessionId: 's2', turnId: 't3', observedAt: new Date(NOW - DAY_MS).toISOString() },
    { sessionId: 's2', turnId: 't4', observedAt: new Date(NOW - DAY_MS).toISOString() },
  ];
  const contourEval = evaluateCrystalStage(contourObs, {}, NOW);
  assert.equal(contourEval.stage, 'contour');
  assert.equal(contourEval.spread, 2);
  assert.equal(contourEval.readyForConfirmation, false);

  // 8 turns across 2 days (single session, spread = max(1, 2) = 2) -> nucleus!
  const nucleusObs = Array.from({ length: 8 }, (_, idx) => ({
    sessionId: 's_long',
    turnId: `t_${idx}`,
    observedAt: new Date(NOW - (idx < 4 ? 3 : 1) * DAY_MS).toISOString(),
  }));
  const nucleusEval = evaluateCrystalStage(nucleusObs, {}, NOW);
  assert.equal(nucleusEval.count, 8);
  assert.equal(nucleusEval.turns, 8);
  assert.equal(nucleusEval.distinctSessions, 1);
  assert.equal(nucleusEval.distinctDays, 2);
  assert.equal(nucleusEval.spread, 2);
  assert.equal(nucleusEval.stage, 'nucleus');
  assert.equal(nucleusEval.readyForConfirmation, true);

  // Dormant after >= 14 days without observation, even if nucleus counts were reached earlier.
  const dormantObs = Array.from({ length: 8 }, (_, idx) => ({
    sessionId: idx < 4 ? 's1' : 's2',
    turnId: `old_t_${idx}`,
    observedAt: new Date(NOW - (15 - (idx % 2)) * DAY_MS).toISOString(),
  }));
  const dormantEval = evaluateCrystalStage(dormantObs, {}, NOW);
  assert.equal(dormantEval.stage, 'dormant');
  assert.equal(dormantEval.readyForConfirmation, false);
});

test('Crystal gate: enforceSeedSlots maintains hard 3-slot attention budget and prioritizes highest stages', () => {
  const seeds = [
    { id: 'raw_1', stage: 'raw', spread: 1, turns: 2, count: 2 },
    { id: 'dormant_1', stage: 'dormant', spread: 4, turns: 10, count: 12 },
    { id: 'contour_1', stage: 'contour', spread: 2, turns: 4, count: 5 },
    { id: 'nucleus_a', stage: 'nucleus', spread: 3, turns: 8, count: 9 },
    { id: 'nucleus_b', stage: 'nucleus', spread: 2, turns: 6, count: 8 },
    { id: 'contour_2', stage: 'contour', spread: 3, turns: 4, count: 4 },
  ];

  // Even if caller requests 10 slots, hard cap remains 3.
  const slotted = enforceSeedSlots(seeds, 10);
  assert.equal(slotted.maxSlots, 3);
  assert.deepEqual(slotted.active.map((s) => s.id), ['nucleus_a', 'nucleus_b', 'contour_2']);
  assert.deepEqual(slotted.deferred.map((s) => s.id), ['contour_1', 'raw_1']);
  assert.deepEqual(slotted.dormant.map((s) => s.id), ['dormant_1']);
});

test('Crystal gate: confirmFormalCrystal structurally enforces human owner, readiness, checklist, and credential safety', () => {
  const nucleusObs = Array.from({ length: 8 }, (_, idx) => ({
    sessionId: idx < 4 ? 's1' : 's2',
    turnId: `t_${idx}`,
    observedAt: new Date(NOW - (idx < 4 ? 2 : 1) * DAY_MS).toISOString(),
  }));
  const proposal = {
    draft: {
      scope: 'repo:acme/platform',
      category: 'routing_rule',
      memoryKind: 'rule',
      title: 'Always run fast verify',
      content: 'Run npm run verify:fast before pushing commits in isolated worktrees.',
    },
  };

  // Structural human-only gate rejects agent, dreaming, and non-owner actors with 403 CRYSTAL_HUMAN_ONLY.
  for (const actor of [
    { actorType: 'agent', actorRole: 'owner' },
    { actorType: 'dreaming', actorRole: 'owner' },
    { actorType: 'system', actorRole: 'owner' },
    { actorType: 'human', actorRole: 'member' },
    { actorType: 'human', actorRole: undefined },
  ]) {
    assert.throws(
      () => confirmFormalCrystal({ ...actor, proposal, observations: nucleusObs, nowMs: NOW }),
      { status: 403, code: 'CRYSTAL_HUMAN_ONLY' },
    );
  }

  // Rejects contour / raw / dormant observations with 409 CRYSTAL_NOT_READY.
  assert.throws(
    () => confirmFormalCrystal({
      actorType: 'human', actorRole: 'owner', proposal, observations: nucleusObs.slice(0, 4), nowMs: NOW,
    }),
    { status: 409, code: 'CRYSTAL_NOT_READY' },
  );

  // Rejects incomplete checklist.
  assert.throws(
    () => confirmFormalCrystal({
      actorType: 'human', actorRole: 'owner', proposal, observations: nucleusObs, nowMs: NOW,
      checklist: { verified: true, reviewedByOwner: false },
    }),
    { status: 409, code: 'CRYSTAL_CHECKLIST_INCOMPLETE' },
  );

  // Rejects credentials in proposal or observations.
  assert.throws(
    () => confirmFormalCrystal({
      actorType: 'human', actorRole: 'owner', observations: nucleusObs, nowMs: NOW,
      proposal: { draft: { ...proposal.draft, content: 'Set api_key=supersecret123 before tests' } },
    }),
    { status: 400, code: 'MEMORY_SENSITIVE_CONTENT' },
  );

  // Rejects expiring fact promotion as formal crystal.
  assert.throws(
    () => confirmFormalCrystal({
      actorType: 'human', actorRole: 'owner', observations: nucleusObs, nowMs: NOW,
      proposal: { draft: { ...proposal.draft, memoryKind: 'fact' } },
    }),
    { status: 400, code: 'CRYSTAL_DURABLE_REQUIRED' },
  );

  // Succeeds when human owner confirms a clean durable nucleus candidate.
  const confirmed = confirmFormalCrystal({
    actorType: 'human', actorRole: 'owner', proposal, observations: nucleusObs, nowMs: NOW,
    checklist: { durable: true, nonSensitive: true },
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.approved, true);
  assert.deepEqual(confirmed.confirmedBy, { actorType: 'human', actorRole: 'owner' });
  assert.equal(confirmed.evaluation.stage, 'nucleus');
  assert.equal(confirmed.memoryInput.source, 'owner_explicit');
  assert.equal(confirmed.memoryInput.scope, 'repo:acme/platform');
});

test('Dreaming proposals optionally carry crystal readiness signals without breaking existing proposal flows', async () => {
  const store = new MemoryStore();
  const owner = { role: 'owner', memberId: 'owner' };
  const session = await store.createSession({
    sessionId: 'crystal_room', memberId: 'owner', hostId: 'h1', isSuperMaster: true,
  });
  const order = await store.createWorkOrder(session.sessionId, {
    workOrderId: 'crystal_wo', configSnapshot: { projectRepo: { repo: 'acme/platform' } }, targetHostId: 'h1',
    title: 'Verified work order', status: 'completed', verificationStatus: 'verified',
    verifiedAt: new Date(NOW - 1000).toISOString(),
  });
  const [{ ref, fingerprint }] = dreamingEvidenceInputs([{ order, session }], owner, NOW);
  const observations = Array.from({ length: 8 }, (_, idx) => ({
    sessionId: idx < 4 ? 's1' : 's2',
    turnId: `t_${idx}`,
    observedAt: new Date(NOW - (idx < 4 ? 2 : 1) * DAY_MS).toISOString(),
  }));

  const run = {
    runId: `sm_auto_${'a'.repeat(40)}`,
    scope: 'repo:acme/platform',
    evidence: { [evidenceKey(ref)]: fingerprint },
    crystalObservations: { [evidenceKey(ref)]: observations },
  };
  const receipt = '```json\n' + JSON.stringify({
    state: 'weekly_dreaming',
    candidates: [{
      op: 'add', targetMemoryId: null, reason: 'Recurring verified rule', evidenceRef: ref,
      draft: {
        scope: 'repo:acme/platform', category: 'routing_rule', memoryKind: 'rule',
        title: 'Run fast checks', content: 'Always run targeted verification before pushing.',
      },
    }],
  }) + '\n```';

  const queued = await queueDreamingProposals(store, owner, run, receipt, NOW, async () => true);
  assert.equal(queued.queued, 1);

  const { proposals } = await listDreamingProposals(store, owner, NOW);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].crystal.stage, 'nucleus');
  assert.equal(proposals[0].crystal.readyForConfirmation, true);
  assert.equal(proposals[0].crystal.humanConfirmationRequired, true);
  assert.equal(proposals[0].crystal.spread, 2);

  // Direct helper attaches crystal readiness signals to any proposal object cleanly.
  const contourSlice = [observations[0], observations[1], observations[4], observations[5]];
  const enriched = attachProposalCrystalSignals({ id: 'p1' }, contourSlice, { nowMs: NOW });
  assert.equal(enriched.crystal.stage, 'contour');
  assert.equal(enriched.crystal.readyForConfirmation, false);
});

test('P1-1 regression: applySleepCycle chunks >= 100 Azure Table writes within 100-op tx cap and validates scope atomically first', async () => {
  const { table } = indexedTable();
  const txSizes = [];
  const origSubmit = table.submitTransaction.bind(table);
  table.submitTransaction = async (actions) => {
    txSizes.push(actions.length);
    await origSubmit(actions);
    return { status: 202, subResponses: actions.map(() => ({ status: 204 })) };
  };
  const store = Object.assign(Object.create(AzureStorageStore.prototype), {
    sessionsTable: table,
    _ensureInit: async () => {},
  });

  // Seed 105 expired global facts plus 1 out-of-scope repo memory directly into Azure Table Storage.
  const expiredIds = [];
  const seeded = [];
  for (let i = 0; i < 105; i += 1) {
    const id = `exp_fact_${String(i).padStart(3, '0')}`;
    expiredIds.push(id);
    seeded.push({
      id,
      scope: 'global',
      category: 'decision',
      memoryKind: 'fact',
      title: `Expired fact ${i}`,
      content: `Temporary note number ${i} from prior release window.`,
      source: 'owner_explicit',
      pinned: false,
      active: true,
      expiresAt: '2026-12-20T00:00:00.000Z',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
      revision: `rev-${i}`,
    });
  }
  const forbiddenRepoRow = {
    id: 'repo_forbidden_row',
    scope: 'repo:acme/core',
    category: 'decision',
    memoryKind: 'fact',
    title: 'Repo expired fact',
    content: 'Repo-scoped note outside Chief scope.',
    source: 'project_lead',
    pinned: false,
    active: true,
    expiresAt: '2026-12-20T00:00:00.000Z',
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    revision: 'rev-repo',
  };
  const partitionKey = superMasterMemoryPartition('owner');
  for (const row of [...seeded, forbiddenRepoRow]) {
    await table.upsertEntity({
      partitionKey,
      rowKey: `item:${row.id}`,
      payloadJson: JSON.stringify(row),
    }, 'Replace');
  }
  txSizes.length = 0;

  // Out-of-scope ID at position #106 must fail atomically with 403 BEFORE mutating any of the first 99 rows.
  await assert.rejects(
    applySleepCycle(store, 'owner', {
      confirm: true,
      archiveIds: [...expiredIds, forbiddenRepoRow.id],
      acceptsScope: (scope) => scope === 'global',
      nowMs: NOW,
    }),
    { status: 403, code: 'MEMORY_SCOPE_FORBIDDEN' },
  );
  assert.equal(txSizes.length, 0, 'no transaction may commit when any requested ID is out-of-scope');
  assert.equal((await store.getHubMemory('owner', expiredIds[0])).active, true);

  // Archiving all 105 authorized expired facts succeeds across bounded transactions (<= 100 actions each).
  const result = await applySleepCycle(store, 'owner', {
    confirm: true,
    archiveIds: expiredIds,
    acceptsScope: (scope) => scope === 'global',
    nowMs: NOW,
  });
  assert.equal(MAX_SLEEP_TX_WRITES, 99);
  assert.equal(result.ok, true);
  assert.equal(result.archivedCount, 105);
  assert.equal(result.archivedIds.length, 105);
  assert.deepEqual(result.skippedIds, []);
  assert.ok(txSizes.length >= 2, `expected multi-chunk transactions, got ${JSON.stringify(txSizes)}`);
  assert.ok(txSizes.every((size) => size <= 100), `every Azure tx must be <= 100 ops, got ${JSON.stringify(txSizes)}`);
  assert.deepEqual(txSizes, [100, 7]);

  const afterRows = await store.listSuperMasterMemory('owner');
  assert.equal(afterRows.filter((row) => row.scope === 'global' && row.active === false).length, 105);
  assert.equal(afterRows.find((row) => row.id === forbiddenRepoRow.id).active, true);
});

test('P1-2 regression: applySleepCycle archives valid operational memories matching CREDENTIAL_PATTERN consistently with DELETE', async () => {
  const store = new MemoryStore();
  const survivor = await saveHubMemory(store, 'owner', {
    id: 'npm_rule_keep',
    category: 'decision',
    title: 'Key Vault runbook',
    content: 'Staging password: rotated via Key Vault runbook.',
    pinned: true,
  }, { nowMs: NOW - 2 * DAY_MS });
  const duplicate = await saveHubMemory(store, 'owner', {
    id: 'npm_rule',
    category: 'decision',
    title: 'Key Vault runbook copy',
    content: 'Staging password: rotated via Key Vault runbook.',
  }, { nowMs: NOW - DAY_MS });
  const expiredNote = await saveHubMemory(store, 'owner', {
    id: 'npm_expired',
    category: 'decision',
    memoryKind: 'fact',
    title: 'Staging password notice',
    content: 'Staging password: rotated via Key Vault runbook yesterday.',
    expiresAt: new Date(NOW - 1000).toISOString(),
  }, { nowMs: NOW - 5 * DAY_MS });

  const preview = previewSleepCycle(await store.listSuperMasterMemory('owner'), { nowMs: NOW });
  assert.deepEqual(preview.archiveProposed.map((entry) => entry.id).sort(), ['npm_expired', 'npm_rule']);

  const applied = await applySleepCycle(store, 'owner', {
    confirm: true,
    archiveIds: [duplicate.id, expiredNote.id],
    nowMs: NOW,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.archivedCount, 2);
  assert.deepEqual(applied.archivedIds, [duplicate.id, expiredNote.id]);
  assert.deepEqual(applied.skippedIds, []);
  assert.equal((await store.getHubMemory('owner', survivor.id)).active, true);
  assert.equal((await store.getHubMemory('owner', duplicate.id)).active, false);
  assert.equal((await store.getHubMemory('owner', expiredNote.id)).active, false);
});

test('P1-3 regression: Layer 1b and Layer 2 never archive durable memories in favor of volatile expiring facts', () => {
  const exactContent = 'Always require focused verification before pushing branch commits.';
  const nearA = 'Always run npm run verify:fast inside the isolated worktree before pushing any commit.';
  const nearB = 'Always run npm run verify:fast inside the isolated worktree before pushing any commits.';

  // Layer 1b: newer unpinned expiring fact vs older durable rule -> durable rule survives, fact is archived into it.
  const exactUnpinned = previewSleepCycle([
    mem({
      id: 'fact_newer',
      category: 'decision',
      memoryKind: 'fact',
      expiresAt: '2026-12-29T00:00:00.000Z',
      source: 'owner_explicit',
      updatedAt: '2026-12-27T00:00:00.000Z',
      content: exactContent,
    }),
    mem({
      id: 'rule_older',
      category: 'routing_rule',
      memoryKind: 'rule',
      source: 'dreaming',
      updatedAt: '2026-12-01T00:00:00.000Z',
      content: exactContent,
    }),
  ], { nowMs: NOW });
  assert.equal(exactUnpinned.archiveProposed.length, 1);
  assert.equal(exactUnpinned.archiveProposed[0].id, 'fact_newer');
  assert.equal(exactUnpinned.archiveProposed[0].reason, 'exact_duplicate');
  assert.equal(exactUnpinned.archiveProposed[0].mergedInto, 'rule_older');

  // Layer 1b: pinned expiring fact vs unpinned durable rule -> NEITHER is archived.
  const exactPinnedFact = previewSleepCycle([
    mem({
      id: 'fact_pinned',
      category: 'decision',
      memoryKind: 'fact',
      expiresAt: '2026-12-29T00:00:00.000Z',
      pinned: true,
      updatedAt: '2026-12-27T00:00:00.000Z',
      content: exactContent,
    }),
    mem({
      id: 'rule_unpinned',
      category: 'routing_rule',
      memoryKind: 'rule',
      pinned: false,
      updatedAt: '2026-12-01T00:00:00.000Z',
      content: exactContent,
    }),
  ], { nowMs: NOW });
  assert.equal(exactPinnedFact.archiveProposed.length, 0, 'durable rule must never be archived into a pinned expiring fact');

  // Layer 2: newer unpinned expiring fact vs older durable preference -> durable preference survives, fact is archived into it.
  const nearUnpinned = previewSleepCycle([
    mem({
      id: 'fact_near_newer',
      category: 'decision',
      memoryKind: 'fact',
      expiresAt: '2026-12-29T00:00:00.000Z',
      source: 'owner_explicit',
      updatedAt: '2026-12-27T00:00:00.000Z',
      content: nearA,
    }),
    mem({
      id: 'pref_near_older',
      category: 'preference',
      memoryKind: 'preference',
      source: 'dreaming',
      updatedAt: '2026-12-01T00:00:00.000Z',
      content: nearB,
    }),
  ], { nowMs: NOW });
  assert.equal(nearUnpinned.archiveProposed.length, 1);
  assert.equal(nearUnpinned.archiveProposed[0].id, 'fact_near_newer');
  assert.equal(nearUnpinned.archiveProposed[0].reason, 'near_duplicate');
  assert.equal(nearUnpinned.archiveProposed[0].mergedInto, 'pref_near_older');

  // Layer 2: pinned expiring fact vs unpinned durable preference -> NEITHER is archived.
  const nearPinnedFact = previewSleepCycle([
    mem({
      id: 'fact_near_pinned',
      category: 'decision',
      memoryKind: 'fact',
      expiresAt: '2026-12-29T00:00:00.000Z',
      pinned: true,
      updatedAt: '2026-12-27T00:00:00.000Z',
      content: nearA,
    }),
    mem({
      id: 'pref_near_unpinned',
      category: 'preference',
      memoryKind: 'preference',
      pinned: false,
      updatedAt: '2026-12-01T00:00:00.000Z',
      content: nearB,
    }),
  ], { nowMs: NOW });
  assert.equal(nearPinnedFact.archiveProposed.length, 0, 'durable preference must never be archived into a pinned expiring fact');
});

test('P2-2 regression: crystal threshold overrides ignore zero, negative, or non-integer values', () => {
  const result = evaluateCrystalStage(
    [{ sessionId: 's1', turnId: 't1', observedAt: new Date(NOW - 1000).toISOString() }],
    {
      contour: { count: 0, turns: -1, spread: 0.5 },
      nucleus: { count: 0, turns: -2, spread: 0 },
      dormantAfterMs: 0,
    },
    NOW,
  );
  assert.equal(result.stage, 'raw');
  assert.equal(result.readyForConfirmation, false);
});
