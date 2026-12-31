import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';
import { inspectGitWorkspace } from '../../shared/gitRepo.mjs';
import { countOrphanWorktrees, createHostLoadSampler, createHostTelemetry, loadMachineGroupId, readWorkspaceDisk,
  snapshotHostLoad } from '../../shared/hostTelemetry.mjs';

const noResources = { diskFreePct: null, diskFreeGb: null, orphanWorktreesCount: null };
const unknown = { cpuPct: 'unknown', memoryPct: 'unknown', ...noResources, freshness: 'unknown' };

test('host load samples use CPU deltas and preserve unknown for missing counters, failure and expiry', () => {
  const core = (user, idle) => [{ times: { user, nice: 0, sys: 0, irq: 0, idle } }];
  let cpus = core(90, 10);
  let free = 73;
  let now = 5_000;
  const sample = createHostLoadSampler({
    cpuTimes: () => cpus, totalMem: () => 100, freeMem: () => free, now: () => now,
  });
  assert.deepEqual(snapshotHostLoad(sample(), now), {
    cpuPct: 'unknown', memoryPct: 20, ...noResources, freshness: 'fresh', ageMs: 0,
  });
  cpus = core(115, 85);
  now += 15_000;
  const valid = sample();
  assert.deepEqual(snapshotHostLoad(valid, now + 60_000), {
    cpuPct: 30, memoryPct: 20, ...noResources, freshness: 'fresh', ageMs: 60_000,
  });
  assert.deepEqual(snapshotHostLoad(valid, now + 60_001), unknown);
  cpus = core(115, 185);
  free = 100;
  now += 15_000;
  assert.deepEqual(snapshotHostLoad(sample(), now), {
    cpuPct: 0, memoryPct: 0, ...noResources, freshness: 'fresh', ageMs: 0,
  });
  free = 11;
  assert.equal(sample().memoryPct, 80);
  free = 10;
  assert.equal(sample().memoryPct, 90);
  cpus = core(116, 200);
  now += 60_001;
  assert.equal(snapshotHostLoad(sample(), now).cpuPct, 'unknown', 'do not turn a pre-suspend baseline into a fresh CPU sample');
  cpus = [];
  free = NaN;
  assert.deepEqual(snapshotHostLoad(sample(), now), unknown);
  cpus = core(116, 210);
  assert.deepEqual(snapshotHostLoad(sample(), now), unknown, 'CPU needs a new baseline after a failed read');
  // eventLoopLagMs is included only when a valid integer in [0, 60000] is supplied.
  assert.equal(snapshotHostLoad(valid, valid.at + 60_001, { eventLoopLagMs: 42 }).eventLoopLagMs, undefined);
  assert.equal(snapshotHostLoad(valid, valid.at, { eventLoopLagMs: 42 }).eventLoopLagMs, 42);
  assert.equal(snapshotHostLoad(valid, valid.at, { eventLoopLagMs: 42.6 }).eventLoopLagMs, undefined);
  assert.equal(snapshotHostLoad(valid, valid.at, { eventLoopLagMs: -5 }).eventLoopLagMs, undefined);
  assert.equal(snapshotHostLoad(valid, valid.at, { eventLoopLagMs: 99_999 }).eventLoopLagMs, undefined);
});

test('workspace free space uses available blocks and preserves percent and GiB thresholds', async () => {
  const statfs = async (dir) => {
    assert.equal(dir, 'workspace');
    return { bsize: 1024 ** 2, blocks: 40_960, bavail: 2048, bfree: 4096 };
  };
  assert.deepEqual(await readWorkspaceDisk(['workspace', 'home'], statfs), { diskFreePct: 5, diskFreeGb: 2 });
  assert.deepEqual(await readWorkspaceDisk(['workspace'], async () => ({ bsize: 0, blocks: 0, bavail: 0 })),
    { diskFreePct: null, diskFreeGb: null });
});

test('orphan probe reports zero for readable workspaces with no Git checkouts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-orphan-empty-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  assert.equal(await countOrphanWorktrees({ workspaces: [root] }), 0);
  await mkdir(path.join(root, 'not-a-repo', 'nested'), { recursive: true });
  assert.equal(await countOrphanWorktrees({ roots: [root] }), 0);
});

test('orphan probe keeps invalid paths, read errors and Git errors distinct from zero', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-orphan-unavailable-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const invalid = path.join(root, 'file');
  await writeFile(invalid, '');
  assert.equal(await countOrphanWorktrees({ roots: [invalid], workspaces: [path.join(root, 'missing')] }), null);
  if (process.getuid?.() > 0) {
    const unreadable = path.join(root, 'unreadable');
    await mkdir(unreadable);
    await chmod(unreadable, 0o000);
    try {
      await assert.rejects(countOrphanWorktrees({ roots: [unreadable] }), { code: 'EACCES' });
    } finally {
      await chmod(unreadable, 0o700);
    }
  }
  await mkdir(path.join(root, '.git'));
  assert.equal(await countOrphanWorktrees({ roots: [root], git: resolveGitExecutable() }), null);
  await assert.rejects(countOrphanWorktrees({ roots: [root], git: path.join(root, 'missing-git') }), { code: 'ENOENT' });
});

test('orphan probe counts only Git-prunable entries within its bounded worktree roots', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-orphan-probe-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const managed = path.join(root, 'managed');
  const copilot = path.join(root, 'copilot-worktrees');
  const repo = path.join(managed, 'github.example', 'organization', 'repo');
  await mkdir(repo, { recursive: true });
  const git = resolveGitExecutable();
  const run = (dir, ...args) => execFileSync(git, ['-C', dir, ...args], { stdio: 'pipe', windowsHide: true });
  run(repo, 'init', '-q');
  run(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'init', '--allow-empty');
  for (const [dir, state] of [
    [path.join(copilot, 'repo', 'missing worktree'), 'missing'],
    [path.join(copilot, 'repo', 'locked'), 'locked'],
    [path.join(copilot, 'repo', 'active'), 'active'],
    [path.join(root, 'copilot-worktrees-other', 'missing'), 'missing'],
  ]) {
    run(repo, 'worktree', 'add', '-q', '--detach', dir, 'HEAD');
    if (state === 'locked') run(repo, 'worktree', 'lock', dir);
    if (state !== 'active') await rm(dir, { recursive: true });
  }
  const missing = path.join(root, 'missing');
  assert.equal(await countOrphanWorktrees({ workspaces: [missing, repo], roots: [missing, managed, copilot], git }), 1);
  const signal = AbortSignal.abort(new Error('deadline'));
  await assert.rejects(countOrphanWorktrees({ roots: [managed], git, signal }), /deadline/);
});

test('machine grouping is stable across concurrent starts and isolated by installation and hub', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wah-telemetry-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, 'machine.seed');
  const hub = 'https://hub.example';
  const [first, second] = await Promise.all([loadMachineGroupId(hub, file), loadMachineGroupId(hub, file)]);
  assert.match(first, /^mg_[0-9a-f]{32}$/);
  assert.equal(second, first);
  assert.equal(await loadMachineGroupId(`${hub}/`, file), first);
  assert.notEqual(await loadMachineGroupId('https://another-hub.example', file), first);
  assert.notEqual(await loadMachineGroupId(hub, path.join(root, 'isolated.seed')), first);
  assert.ok(!(await readFile(file, 'hex')).includes(first.slice(3)), 'the persisted seed is not the public ID');
});

for (const fallback of ['workspace', 'home']) {
  test(`host telemetry publishes disk load from ${fallback} when the first workspace is missing`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wah-telemetry-worker-'));
    const warnings = [];
    const telemetry = createHostTelemetry({
      hubUrl: 'https://hub.example', seedFile: path.join(root, 'machine.seed'),
      workspaces: [path.join(root, 'deleted', 'worktree'), path.join(root, fallback === 'workspace' ? 'existing' : 'missing')],
      workspaceBase: path.join(root, 'uncreated'), home: path.join(root, 'home'),
      logger: { warn: (line) => warnings.push(line) },
    });
    try {
      await mkdir(path.join(root, fallback === 'workspace' ? 'existing' : 'home'));
      telemetry.start();
      assert.equal(telemetry.snapshot().loadSummary.freshness, 'unknown');
      const deadline = Date.now() + 5_000;
      let result;
      do {
        await delay(25);
        result = telemetry.snapshot();
      } while (Date.now() < deadline && (!result.machineGroupId || result.loadSummary.freshness !== 'fresh'));
      assert.match(result.machineGroupId, /^mg_[0-9a-f]{32}$/);
      assert.equal(result.loadSummary.freshness, 'fresh');
      assert.ok(Number.isInteger(result.loadSummary.memoryPct));
      assert.ok(Number.isFinite(result.loadSummary.diskFreePct));
      assert.ok(result.loadSummary.diskFreePct >= 0 && result.loadSummary.diskFreePct <= 100);
      assert.ok(Number.isFinite(result.loadSummary.diskFreeGb));
      assert.ok(!JSON.stringify(result).includes(root));
      if (fallback === 'workspace') {
        assert.equal(result.loadSummary.orphanWorktreesCount, 0);
        assert.deepEqual(warnings, []);
      } else {
        assert.equal(result.loadSummary.orphanWorktreesCount, null);
        assert.match(warnings.join('\n'), /Some host load measurements are unavailable/);
      }
    } finally {
      await telemetry.stop();
      await rm(root, { force: true, recursive: true });
    }
    assert.equal(telemetry.snapshot().loadSummary.freshness, 'unknown');
  });
}

for (const adapterType of ['dsh', 'copilot-cli']) {
  test(`${adapterType} heartbeats distinguish Git workspaces when Git cannot start`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wah-missing-git-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const worktree = path.join(root, 'worktree');
    const plain = path.join(root, 'plain');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(path.join(worktree, 'nested'), { recursive: true });
    await writeFile(path.join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/worktree\n');
    await mkdir(plain);
    let failedStarts = 0;
    let heartbeat;
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostToken: 'fixture',
      getToolchains: () => ({ git: null }),
      getWorkspaceTree: () => Promise.all([
        ['repo', repo], ['nested-worktree', path.join(worktree, 'nested')], ['plain', plain],
        ['deleted-dir', path.join(repo, 'deleted')],
      ].map(async ([workspaceId, dir]) => {
        const git = await inspectGitWorkspace(dir, {
          execFileSyncImpl() {
            failedStarts++;
            throw Object.assign(new Error('Git executable missing'), { code: 'ENOENT' });
          },
        });
        return { workspaceId, path: dir, ...(git ? { git } : {}) };
      })),
      githubAuthController: { getCached: () => ({ profiles: [] }), dispose() {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      fetchImpl: async (_url, init) => { heartbeat = JSON.parse(init.body); return { ok: true }; },
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => bridge.stop());
    const watchPaths = t.mock.method(bridge.hostTelemetry, 'setWorkspacePaths');
    await bridge.sendHeartbeat();
    assert.equal(failedStarts, 3);
    assert.equal(heartbeat.controlPlane.toolchains.git, null);
    assert.ok(heartbeat.workspaceTree.every((workspace) => !Object.hasOwn(workspace, 'git')));
    assert.deepEqual(heartbeat.workspaceTree.filter((workspace) => workspace.gitWorkspace)
      .map((workspace) => workspace.workspaceId), ['repo', 'nested-worktree']);
    assert.deepEqual(watchPaths.mock.calls.map(({ arguments: [paths] }) => paths),
      [[repo, path.join(worktree, 'nested'), plain, path.join(repo, 'deleted')]]);
  });

  test(`${adapterType} heartbeats carry cached load, opaque grouping and capped queue depth`, async (t) => {
    const heartbeats = [];
    const machineGroupId = 'mg_' + 'e9'.repeat(16);
    const loadSummary = { cpuPct: 0, memoryPct: 70, diskFreePct: 3, diskFreeGb: 1.5, orphanWorktreesCount: 6,
      freshness: 'fresh', ageMs: 10 };
    const copilotQuota = { fetchedAt: '2026-12-17T00:00:00.000Z', quotaSnapshots: { chat: { remainingPercentage: 80 } } };
    let quotaRead = 0;
    const bridge = new WebAgentHubBridge({
      adapterType, hubUrl: 'https://hub.example', hostToken: 'fixture',
      runner: { getCopilotQuota: () => { quotaRead++; return copilotQuota; } },
      maxConcurrentTurns: 1,
      getToolchains() {},
      githubAuthController: { getCached: () => ({ profiles: [] }), dispose() {} },
      azureAuthController: { getCached: () => ({}), dispose() {} },
      fetchImpl: async (_url, init) => { heartbeats.push(JSON.parse(init.body)); return { ok: true }; },
      logger: { info() {}, warn() {}, error() {} },
    });
    t.after(() => bridge.stop());
    await bridge.sendHeartbeat();
    assert.deepEqual(heartbeats[0].loadSummary, unknown);
    assert.equal(heartbeats[0].machineGroupId, undefined);
    assert.equal(heartbeats[0].queuedTurnsCount, 0);
    t.mock.method(bridge.hostTelemetry, 'snapshot', () => ({ machineGroupId, loadSummary }));
    bridge.sessionQueues.set('session', [{ sessionId: 'session', turnId: 'waiting' }]);
    await bridge.sendHeartbeat();
    assert.deepEqual(heartbeats[1].loadSummary, loadSummary);
    assert.equal(heartbeats[1].machineGroupId, machineGroupId);
    assert.equal(heartbeats[1].queuedTurnsCount, 1);
    if (adapterType === 'copilot-cli') {
      assert.equal(quotaRead, 2);
      assert.deepEqual(heartbeats[1].copilotQuota, copilotQuota);
    } else {
      assert.equal(quotaRead, 0);
      assert.equal(Object.hasOwn(heartbeats[1], 'copilotQuota'), false);
    }
    assert.equal(heartbeats[0].osPlatform, process.platform);
  });
}

test('detectHostOsInfo parses Ubuntu /etc/os-release and skips /etc/os-release on non-Linux platforms', async () => {
  const { detectHostOsInfo, parseLinuxOsDistro } = await import('../../shared/bridge/host-telemetry.mjs');
  assert.equal(parseLinuxOsDistro('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n'), 'ubuntu');
  assert.equal(parseLinuxOsDistro('ID="debian"\n'), 'debian');
  assert.equal(parseLinuxOsDistro(''), '');
  assert.deepEqual(
    detectHostOsInfo({ platform: 'linux', readFileSync: () => 'NAME="Ubuntu"\nID=ubuntu\n', useCache: false }),
    { osPlatform: 'linux', osDistro: 'ubuntu' },
  );
  assert.deepEqual(
    detectHostOsInfo({ platform: 'win32', readFileSync: () => { throw new Error('should not read'); }, useCache: false }),
    { osPlatform: 'win32' },
  );
});
