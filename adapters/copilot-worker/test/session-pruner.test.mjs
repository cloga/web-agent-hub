import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  countLocalSessionDirs,
  invalidateLocalSessionCountCache,
  pruneLocalSessions,
} from '../src/sessionPruner.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

function setMtime(target, ms) {
  const sec = ms / 1000;
  fs.utimesSync(target, sec, sec);
}

function makeSessionDir(root, id, { ageDays, files = {} }, nowMs) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const mtimeMs = nowMs - ageDays * DAY_MS;
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(dir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    setMtime(filePath, mtimeMs);
  }
  setMtime(dir, mtimeMs);
  return dir;
}

test('pruneLocalSessions applies 7d empty + 30d stale rules with strict exemptions and dry-run/batch deletion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-session-pruner-'));
  const nowMs = Date.now();
  try {
    // 1. Recent empty (<7d): exempt
    makeSessionDir(root, 'recent-empty', { ageDays: 3, files: { 'workspace.yaml': 'id: recent-empty\n' } }, nowMs);
    // 2. Old empty (>7d, <30d, <4KB, no user/assistant messages): candidate (empty)
    makeSessionDir(root, 'old-empty-10d', { ageDays: 10, files: { 'events.jsonl': '{"type":"session.start"}\n' } }, nowMs);
    // 3. Mid-age substantive (>7d, <30d, has user.message): kept
    makeSessionDir(root, 'mid-substantive-15d', {
      ageDays: 15,
      files: { 'events.jsonl': '{"type":"user.message","data":{"content":"hi"}}\n' },
    }, nowMs);
    // 4. Stale substantive (>30d): candidate (stale)
    makeSessionDir(root, 'stale-40d', {
      ageDays: 40,
      files: { 'events.jsonl': `{"type":"user.message","data":{"content":"${'x'.repeat(5000)}"}}\n` },
    }, nowMs);
    // 5. Stale favorited (>30d, in exemptSessionIds): exempt
    makeSessionDir(root, 'stale-fav-50d', { ageDays: 50, files: { 'events.jsonl': '{"type":"user.message"}\n' } }, nowMs);
    // 6. Stale active (>30d, in activeSessionIds): exempt
    makeSessionDir(root, 'stale-active-50d', { ageDays: 50, files: { 'events.jsonl': '{"type":"user.message"}\n' } }, nowMs);
    // 7. Stale with live PID lockfile: exempt
    makeSessionDir(root, 'stale-locked-50d', {
      ageDays: 50,
      files: { [`inuse.${process.pid}.lock`]: '' },
    }, nowMs);
    // 8. Another stale empty (>35d) to test batch cap
    makeSessionDir(root, 'stale-empty-35d', { ageDays: 35, files: {} }, nowMs);

    invalidateLocalSessionCountCache(root);
    assert.equal(await countLocalSessionDirs(root, { cacheTtlMs: 0, nowMs }), 8);

    // Dry-run must identify 3 candidates (old-empty-10d, stale-empty-35d, stale-40d) without deleting anything.
    const preview = await pruneLocalSessions({
      root,
      dryRun: true,
      nowMs,
      activeSessionIds: ['stale-active-50d'],
      exemptSessionIds: ['stale-fav-50d'],
      maxDelete: 2,
    });
    assert.equal(preview.totalCount, 8);
    assert.equal(preview.candidateCount, 3);
    assert.equal(preview.emptyCount, 2);
    assert.equal(preview.staleCount, 1);
    assert.equal(preview.truncated, true);
    assert.ok(preview.reclaimableBytes > 5000);
    assert.equal(fs.existsSync(path.join(root, 'stale-40d')), true);

    // Execute batch 1 (maxDelete: 2 -> deletes oldest 2: stale-40d and stale-empty-35d).
    const exec1 = await pruneLocalSessions({
      root,
      dryRun: false,
      nowMs,
      activeSessionIds: ['stale-active-50d'],
      exemptSessionIds: ['stale-fav-50d'],
      maxDelete: 2,
    });
    assert.equal(exec1.deletedCount, 2);
    assert.equal(exec1.remainingCandidates, 1);
    assert.equal(exec1.remainingTotalCount, 6);
    assert.equal(fs.existsSync(path.join(root, 'stale-40d')), false);
    assert.equal(fs.existsSync(path.join(root, 'stale-empty-35d')), false);
    assert.equal(fs.existsSync(path.join(root, 'old-empty-10d')), true);

    // Exempt directories must all survive.
    for (const kept of ['recent-empty', 'mid-substantive-15d', 'stale-fav-50d', 'stale-active-50d', 'stale-locked-50d']) {
      assert.equal(fs.existsSync(path.join(root, kept)), true, `${kept} must survive pruning`);
    }

    // Execute batch 2 -> deletes remaining old-empty-10d.
    const exec2 = await pruneLocalSessions({
      root,
      dryRun: false,
      nowMs,
      activeSessionIds: ['stale-active-50d'],
      exemptSessionIds: ['stale-fav-50d'],
      maxDelete: 2,
    });
    assert.equal(exec2.deletedCount, 1);
    assert.equal(exec2.remainingCandidates, 0);
    assert.equal(exec2.remainingTotalCount, 5);
    assert.equal(await countLocalSessionDirs(root, { cacheTtlMs: 0, nowMs }), 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('copilot-worker onPruneLocalSessions maps Hub-created Favorite IDs via session-map so local dirs survive', async () => {
  const { createCopilotHubBridge } = await import('../src/index.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-worker-prune-map-'));
  const sessionRoot = path.join(tmp, 'session-state');
  const mapPath = path.join(tmp, 'session-map.json');
  fs.mkdirSync(sessionRoot, { recursive: true });
  const nowMs = Date.now();
  try {
    makeSessionDir(sessionRoot, 'copilot-uuid-fav', { ageDays: 60, files: { 'events.jsonl': '{"type":"user.message"}\n' } }, nowMs);
    makeSessionDir(sessionRoot, 'copilot-uuid-old', { ageDays: 60, files: { 'events.jsonl': '{"type":"user.message"}\n' } }, nowMs);
    fs.writeFileSync(mapPath, JSON.stringify({ s_hub_fav_1: 'copilot-uuid-fav' }), 'utf8');

    const bridge = createCopilotHubBridge({
      NODE_ENV: 'test',
      WEB_AGENT_HUB_URL: 'https://example.invalid',
      WEB_AGENT_HUB_HOST_ID: 'test-host',
      WEB_AGENT_HUB_HOST_TOKEN: 'tok',
      COPILOT_SESSION_STATE_ROOT: sessionRoot,
      COPILOT_WORKER_SESSION_MAP_PATH: mapPath,
    }, {
      runner: {
        runTurn: async () => ({}),
        getModels: async () => [],
        getCopilotQuota: () => null,
        getCopilotAccounts: () => null,
      },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });

    const res = await bridge.onPruneLocalSessions({
      dryRun: false,
      activeSessionIds: [],
      exemptSessionIds: ['s_hub_fav_1'],
    });
    assert.equal(res.deletedCount, 1);
    assert.equal(fs.existsSync(path.join(sessionRoot, 'copilot-uuid-fav')), true, 'Hub-mapped Favorite must survive');
    assert.equal(fs.existsSync(path.join(sessionRoot, 'copilot-uuid-old')), false, 'unmapped stale session should be deleted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
