import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { CopilotWorkerSupervisor, createSupervisorFromEnv } from '../src/supervisor.mjs';
import { buildCopilotWorkerBundle } from '../src/releaseBundle.mjs';

test('supervisor honors the documented manifest alias without overriding the existing variable', () => {
  const env = {
    COPILOT_HUB_URL: 'https://hub.example.test',
    COPILOT_HUB_RELEASE_MANIFEST_URL: 'https://releases.example.test/legacy.json',
  };
  assert.equal(createSupervisorFromEnv(env).manifestUrl, env.COPILOT_HUB_RELEASE_MANIFEST_URL);
  const manifest = 'https://releases.example.test/worker.json';
  assert.equal(createSupervisorFromEnv({ ...env, COPILOT_WORKER_RELEASE_URL: manifest }).manifestUrl, manifest);
  assert.equal(createSupervisorFromEnv({ COPILOT_HUB_URL: env.COPILOT_HUB_URL }).manifestUrl,
    `${env.COPILOT_HUB_URL}/releases/copilot-worker/manifest.json`);
});

const quiet = { info() {}, warn() {}, error() {} };
const supervisorEntry = 'adapters/copilot-worker/src/supervisor.mjs';
const workerEntry = 'adapters/copilot-worker/src/index.mjs';
const supported = (content) => `export const SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1;\n${content}`;
const hash = (content) => crypto.createHash('sha256').update(content).digest('hex');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeChild(status = { activeTurns: 0, queuedTurns: 0 }) {
  const child = new EventEmitter();
  Object.assign(child, { connected: true, exitCode: null, signalCode: null, status, received: [] });
  child.send = (msg) => {
    child.received.push(msg);
    if (msg.type === 'status' && child.status) {
      queueMicrotask(() => child.emit('message', { type: 'status', ...child.status }));
    } else if (msg.type === 'graceful-shutdown' || msg.type === 'drain') {
      if (msg.type === 'drain' && (child.status?.activeTurns || child.status?.queuedTurns)) return;
      queueMicrotask(() => {
        child.connected = false;
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
    }
  };
  child.kill = () => {
    child.signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
  };
  return child;
}

test('drain preserves live work within an extended cap and reaps only after consecutive misses', async (t) => {
  const f = fixture(t, { drainHardCapMs: 13 * 3600_000, drainPollIntervalMs: 60_000, drainStallTimeoutMs: 600_000, drainMaxMissedProbes: 3 });
  const old = fakeChild({ activeTurns: 1, queuedTurns: 0 });
  const progress = { activeTurns: 1, queuedTurns: 0, maxIdleMs: 12 * 3600_000, inFlightToolCount: 1 };
  let status = progress;
  f.supervisor.queryWorkerStatus = async () => status;
  let stopped = 0;
  f.supervisor._stopChildGracefully = async () => { stopped++; };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  f.supervisor._drainChild(old);
  const poll = async () => { t.mock.timers.tick(60_000); await tick(); };
  for (let i = 0; i < 12 * 60; i++) await poll();
  assert.equal(stopped, 0);
  status = null;
  await poll();
  await poll();
  status = progress;
  await poll();
  status = null;
  await poll();
  await poll();
  assert.equal(stopped, 0);
  await poll();
  assert.equal(stopped, 1);
});

for (const approval of [false, true]) {
  test(`bounded drain releases a stuck tool and notifies its successor (approval=${approval})`, async (t) => {
    const { supervisor, children } = fixture(t, { drainPollIntervalMs: 60_000 });
    supervisor.start();
    const old = children[0];
    old.status = { activeTurns: 1, queuedTurns: 0, inFlightToolCount: 1, hasLiveProgress: false,
      maxIdleMs: 30 * 60_000, awaitingApprovalCount: Number(approval) };
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    supervisor._drainChild(old, ['execution']);
    supervisor._spawnWorker();
    const successor = children[1];
    t.mock.timers.tick(60_000);
    await tick();
    if (approval) {
      assert.equal(old.exitCode, null);
      assert.deepEqual(supervisor._getAllDrainingSessionIds(), ['execution']);
      supervisor.queryWorkerStatus = () => new Promise(() => {});
      t.mock.timers.tick(59 * 60_000);
      await tick();
    }
    assert.equal(old.exitCode, 0);
    assert.equal(supervisor.drainingChildren.size, 0);
    assert.deepEqual(successor.received.filter((m) => m.type === 'draining-sessions').at(-1),
      { type: 'draining-sessions', sessionIds: [] });
  });
}

test('an explicit drain cap must be a positive integer', () => {
  for (const value of ['0', '-1', '1.5', 'Infinity', '2147483648']) {
    assert.throws(() => createSupervisorFromEnv({ COPILOT_HUB_URL: 'https://hub.example.test',
      COPILOT_WORKER_DRAIN_HARD_CAP_MS: value }), /DRAIN_HARD_CAP_MS/);
  }
});

test('an unresponsive child retains its session until forced exit after the cap', async (t) => {
  const { supervisor, children } = fixture(t, { drainHardCapMs: 10, shutdownTimeoutMs: 1000 });
  supervisor.start();
  const old = children[0];
  old.send = () => {};
  old.kill = (signal) => {
    old.signalCode = signal;
    old.emit('exit', null, signal);
    return true;
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  supervisor._drainChild(old, ['locked']);
  supervisor._spawnWorker();
  t.mock.timers.tick(10);
  assert.deepEqual(supervisor._getAllDrainingSessionIds(), ['locked']);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(old.signalCode, 'SIGKILL');
  assert.deepEqual(children[1].received.filter((m) => m.type === 'draining-sessions').at(-1)?.sessionIds, []);
});

test('drain distinguishes all-stalled children from one stalled session with a live sibling', async (t) => {
  const f = fixture(t, { drainPollIntervalMs: 60_000, drainStallTimeoutMs: 600_000 });
  const old = fakeChild({ activeTurns: 2, queuedTurns: 0 });
  const turns = [{ idleMs: 900_000 }, { idleMs: 300_000 }];
  f.supervisor.queryWorkerStatus = async () => ({ activeTurns: 2, queuedTurns: 0,
    maxIdleMs: 900_000, hasLiveProgress: false, turns });
  let stopped = 0;
  f.supervisor._stopChildGracefully = async () => { stopped++; };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  f.supervisor._drainChild(old);
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(stopped, 0);
  turns[1].idleMs = 600_000;
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(stopped, 1);
});

test('operator drain cap overrides liveness, but an idle worker gets its exit grace', async (t) => {
  const f = fixture(t, { drainPollIntervalMs: 10, drainExitGraceMs: 5, drainHardCapMs: 20 });
  const old = fakeChild({ activeTurns: 1, queuedTurns: 0 });
  const idle = fakeChild({ activeTurns: 1, queuedTurns: 0 });
  idle.status = { activeTurns: 0, queuedTurns: 0 };
  f.supervisor.queryWorkerStatus = async (child) => child === old
    ? { activeTurns: 1, queuedTurns: 0, awaitingApprovalCount: 1 } : child.status;
  const stopped = [];
  f.supervisor._stopChildGracefully = async (child) => { stopped.push(child); };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  f.supervisor._drainChild(old);
  // Keep the idle fixture alive even after it accepts the drain request.
  idle.send = () => {};
  f.supervisor._drainChild(idle);
  const advance = async (ms) => { t.mock.timers.tick(ms); await tick(); };
  await advance(10);
  await advance(4);
  assert.deepEqual(stopped, []);
  await advance(1);
  assert.deepEqual(stopped, [idle]);
  await advance(5);
  assert.deepEqual(stopped, [idle, old]);
});

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-supervisor-upgrade-'));
  const selfPath = path.join(root, supervisorEntry);
  fs.mkdirSync(path.dirname(selfPath), { recursive: true });
  fs.writeFileSync(selfPath, 'old-supervisor');
  fs.writeFileSync(path.resolve(path.dirname(selfPath), '..', 'package.json'), '{"version":"1.0.0"}');
  const exits = [];
  const children = [];
  const supervisor = new CopilotWorkerSupervisor({
    repoRoot: root, runtimeDir: path.join(root, 'runtime'), selfPath,
    autoUpdate: false, updateMode: 'git',
    env: { COPILOT_SUPERVISOR_TRAMPOLINE_VERSION: '1' },
    exitImpl: (code) => exits.push(code),
    execGit: async (args) => args[0] === 'rev-parse' ? 'same' : '',
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    logger: quiet,
    ...options,
  });
  t.after(async () => {
    await supervisor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const release = (name, content = supported(name)) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, path.dirname(supervisorEntry)), { recursive: true });
    fs.writeFileSync(path.join(dir, supervisorEntry), content);
    fs.writeFileSync(path.join(dir, workerEntry), 'worker');
    return dir;
  };
  return { root, selfPath, supervisor, exits, children, release };
}

test('supervisor fingerprints its loaded module and prioritizes the host repo env for SDK lookup', async (t) => {
  const f = fixture(t, { env: { COPILOT_WORKER_REPO_ROOT: 'C:\\host-checkout' } });
  assert.equal(f.supervisor.repoRoot, 'C:\\host-checkout');
  assert.equal(f.supervisor.selfPath, f.selfPath);
  assert.equal(f.supervisor.selfSha256, hash('old-supervisor'));
  assert.equal(f.supervisor.updateStatus.supervisorVersion, '1.0.0');
  assert.equal(f.supervisor.updateStatus.supervisorSha, hash('old-supervisor').slice(0, 12));
  assert.equal(f.supervisor.updateStatus.supervisorAutoUpdateCapable, false);
});

test('git up-to-date check detects on-disk supervisor drift and exits 75 only after idle shutdown', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  const old = f.children[0];
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  const result = await f.supervisor.checkForUpdate();
  assert.equal(result.status, 'up-to-date');
  assert.deepEqual(f.exits, [75]);
  assert.ok(old.received.some((msg) => msg.type === 'drain'));
  assert.equal(old.exitCode, 0);
  assert.equal(f.supervisor.stopped, true);
  assert.equal(f.supervisor.supervisorUpgradeTimer, null);
});

test('delegated HTTP startup links native SDK dependencies from the preserved host checkout', async (t) => {
  const f = fixture(t, { updateMode: 'http' });
  const dir = f.release('sdk-release');
  const hostModules = path.join(f.root, 'adapters', 'copilot-worker', 'node_modules');
  const releaseModules = path.join(dir, 'adapters', 'copilot-worker', 'node_modules');
  fs.mkdirSync(hostModules);
  f.supervisor._writeRuntimePointer({ activeReleaseDir: dir, entry: workerEntry, supervisorEntry });
  let spawnEnv;
  f.supervisor.spawnImpl = (_cmd, _args, opts) => {
    spawnEnv = opts.env;
    return fakeChild();
  };
  f.supervisor.start();
  assert.equal(spawnEnv.NODE_PATH.split(path.delimiter)[0], hostModules);
  assert.equal(fs.realpathSync(releaseModules), fs.realpathSync(hostModules));
});

test('git fast-forward detects new supervisor bytes after pull', async (t) => {
  const f = fixture(t);
  f.supervisor.execGit = async (args) => {
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'old-sha' : 'new-sha';
    if (args[0] === 'pull') fs.writeFileSync(f.selfPath, 'pulled-supervisor');
    return '';
  };
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.pendingSupervisorUpgrade.targetSha, hash('pulled-supervisor'));
  assert.deepEqual(f.exits, [75]);
});

for (const advancing of [false, true]) {
  test(`dirty supervisor edits defer git handover with ${advancing ? 'advancing' : 'unchanged'} HEAD`, async (t) => {
    const f = fixture(t);
    let dirty = true;
    f.supervisor.execGit = async (args) => {
      if (args[0] === 'rev-parse') return advancing && args[1] !== 'HEAD' ? 'new-sha' : 'old-sha';
      if (args[0] === 'status') return dirty ? ' M adapters/copilot-worker/src/supervisor.mjs' : '';
      return '';
    };
    f.supervisor.start();
    fs.writeFileSync(f.selfPath, 'uncommitted-supervisor');
    const result = await f.supervisor.checkForUpdate();
    assert.equal(result.status, advancing ? 'skipped' : 'up-to-date');
    if (advancing) assert.equal(result.reason, 'dirty-worktree');
    assert.deepEqual(f.exits, []);
    assert.equal(await f.supervisor._tryPerformSupervisorUpgrade(), false);
    assert.equal(f.supervisor.stopped, false);
    assert.equal(f.children[0].received.some((msg) => msg.type === 'drain'), false);
    dirty = false;
    assert.equal(await f.supervisor._tryPerformSupervisorUpgrade(), true);
    assert.deepEqual(f.exits, [75]);
  });
}

test('git handover rechecks dirty state after the asynchronous idle query', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  f.children[0].status = { activeTurns: 1, queuedTurns: 0 };
  await f.supervisor.checkForUpdate();
  let dirty = false;
  f.supervisor.execGit = async (args) => args[0] === 'status' && dirty ? ' M supervisor.mjs' : '';
  f.supervisor.queryWorkerStatus = async () => {
    dirty = true;
    return { activeTurns: 0, queuedTurns: 0 };
  };
  assert.equal(await f.supervisor._tryPerformSupervisorUpgrade(), false);
  assert.deepEqual(f.exits, []);
  assert.equal(f.supervisor.stopped, false);
});

test('busy, queued, malformed and unavailable status all defer self handover; idle IPC retries immediately', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  const child = f.children[0];
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  child.status = { activeTurns: 1, queuedTurns: 0 };
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.updateStatus.pendingSupervisorUpgrade, true);
  assert.ok(f.supervisor.supervisorUpgradeTimer);
  assert.equal(f.supervisor.supervisorUpgradeTimer.hasRef(), false);
  assert.equal(f.supervisor.supervisorUpgradeTimer._idleTimeout, 10000);
  for (const status of [{ activeTurns: 0, queuedTurns: 1 }, {}, null]) {
    child.status = status;
    f.supervisor.queryWorkerStatus = async () => child.status;
    await f.supervisor._tryPerformSupervisorUpgrade();
    assert.deepEqual(f.exits, []);
  }
  child.status = { activeTurns: 0, queuedTurns: 0 };
  child.emit('message', { type: 'active-sessions', ...child.status, at: Date.now(), sessionIds: [], turns: [] });
  await tick();
  assert.deepEqual(f.exits, [75]);
});

test('draining worker blocks self handover until its exit even when the new worker is idle', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  const draining = f.children[0];
  draining.status = { activeTurns: 1, queuedTurns: 0 };
  f.supervisor._drainChild(draining, ['active-session']);
  f.supervisor._spawnWorker();
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  await f.supervisor.checkForUpdate();
  assert.deepEqual(f.exits, []);
  assert.equal(draining.received.some((msg) => msg.type === 'graceful-shutdown'), false);
  draining.exitCode = 0;
  draining.emit('exit', 0, null);
  await tick();
  assert.deepEqual(f.exits, [75]);
});

test('an idle notification racing a busy IPC answer retries without waiting for the timer', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  const child = f.children[0];
  child.status = { activeTurns: 1, queuedTurns: 0 };
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  await f.supervisor.checkForUpdate();
  let finishQuery;
  f.supervisor.queryWorkerStatus = () => new Promise((resolve) => { finishQuery = resolve; });
  const firstAttempt = f.supervisor._tryPerformSupervisorUpgrade();
  child.status = { activeTurns: 0, queuedTurns: 0 };
  child.emit('message', { type: 'active-sessions', ...child.status, at: Date.now(), sessionIds: [], turns: [] });
  f.supervisor.queryWorkerStatus = async () => child.status;
  finishQuery({ activeTurns: 1, queuedTurns: 0 });
  assert.equal(await firstAttempt, false);
  await tick();
  assert.deepEqual(f.exits, [75]);
});

test('legacy non-trampoline supervisor reports pending without stopping or exiting', async (t) => {
  const f = fixture(t, { env: {} });
  f.supervisor.start();
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.updateStatus.pendingSupervisorUpgrade, true);
  assert.equal(f.supervisor.updateStatus.supervisorAutoUpdateCapable, false);
  assert.deepEqual(f.exits, []);
  assert.equal(f.supervisor.stopped, false);
  assert.ok(f.children[0].received.some((msg) => msg.type === 'supervisor-status' && msg.updateStatus.pendingSupervisorUpgrade));
});

test('HTTP up-to-date still detects supervisor upgrade, but equal bytes and rejected releases do not loop', async (t) => {
  const f = fixture(t, { updateMode: 'http', manifestUrl: 'https://example.test/manifest.json', env: {} });
  const dir = f.release('v2');
  f.supervisor._writeRuntimePointer({ activeReleaseDir: dir, supervisorEntry, version: '2.0.0', sha256: 'a'.repeat(64) });
  f.supervisor.fetchImpl = async () => ({ ok: true, json: async () => ({ version: '2.0.0', sha256: 'a'.repeat(64) }) });
  assert.equal((await f.supervisor.checkForUpdate()).status, 'up-to-date');
  assert.equal(f.supervisor.pendingSupervisorUpgrade.targetPath, path.join(dir, supervisorEntry));
  assert.equal(f.supervisor.pendingSupervisorUpgrade.targetVersion, '2.0.0');
  fs.writeFileSync(f.selfPath, supported('old-supervisor'));
  f.supervisor.selfSha256 = hash(supported('old-supervisor'));
  fs.writeFileSync(path.join(dir, supervisorEntry), supported('old-supervisor'));
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.pendingSupervisorUpgrade, null);
  fs.writeFileSync(path.join(dir, supervisorEntry), 'bad-supervisor');
  f.supervisor._writeRuntimePointer({ activeReleaseDir: dir, supervisorEntry, failedSupervisorReleaseDir: dir, version: '2.0.0', sha256: 'a'.repeat(64) });
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.pendingSupervisorUpgrade, null);
});

test('HTTP apply persists both supervisor entries, detects new self, and worker rollback restores previous entry', async (t) => {
  const f = fixture(t, { updateMode: 'http', manifestUrl: 'https://example.test/manifest.json', env: {} });
  const previous = f.release('previous');
  f.supervisor._writeRuntimePointer({ activeReleaseDir: previous, entry: workerEntry, supervisorEntry: 'old/launcher.mjs', version: '1.0.0' });
  const files = { [workerEntry]: 'worker', [supervisorEntry]: supported('new-supervisor') };
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify({ entry: workerEntry, supervisorEntry, files })));
  f.supervisor.fetchImpl = async (url) => ({
    ok: true,
    json: async () => ({ version: '2.0.0', sha256: hash(buffer), bundlePath: 'bundle.gz' }),
    arrayBuffer: async () => buffer,
  });
  assert.equal((await f.supervisor.checkForUpdate()).status, 'updated');
  const ptr = f.supervisor._readRuntimePointer();
  assert.equal(ptr.supervisorEntry, supervisorEntry);
  assert.equal(ptr.previousSupervisorEntry, 'old/launcher.mjs');
  assert.equal(f.supervisor.pendingSupervisorUpgrade.targetSha, hash(supported('new-supervisor')));
  assert.equal(f.supervisor._rollbackRuntimeRelease(), true);
  assert.equal(f.supervisor._readRuntimePointer().supervisorEntry, 'old/launcher.mjs');
});

test('HTTP first run drains a same-version baseline when the bundle digest changes', async (t) => {
  const f = fixture(t, { updateMode: 'http', manifestUrl: 'https://example.test/manifest.json', env: {} });
  for (const dir of ['copilot-worker/src', 'shared']) {
    fs.cpSync(new URL(`../../${dir}`, import.meta.url), path.join(f.root, 'adapters', dir), { recursive: true });
  }
  const apiLib = path.join(f.root, 'api', 'src', 'lib');
  fs.mkdirSync(apiLib, { recursive: true });
  fs.copyFileSync(new URL('../../../api/src/lib/adoGit.cjs', import.meta.url), path.join(apiLib, 'adoGit.cjs'));
  f.supervisor.workerEntry = path.join(f.root, workerEntry);
  const baseline = buildCopilotWorkerBundle(f.root);
  const files = { [workerEntry]: 'worker', [supervisorEntry]: supported('new-supervisor') };
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify({ entry: workerEntry, supervisorEntry, files })));
  let sha256 = baseline.sha256;
  let downloads = 0;
  f.supervisor.fetchImpl = async () => ({
    ok: true,
    json: async () => ({ version: '1.0.0', sha256, bundlePath: 'bundle.bin' }),
    arrayBuffer: async () => { downloads += 1; return buffer; },
  });
  f.supervisor.start();
  assert.equal((await f.supervisor.checkForUpdate()).status, 'up-to-date');
  assert.equal(f.supervisor.updateStatus.currentSha, baseline.sha256.slice(0, 12));
  assert.equal(downloads, 0);
  sha256 = hash(buffer);
  f.children[0].status = { activeTurns: 1, queuedTurns: 0 };
  const result = await f.supervisor.checkForUpdate();
  assert.equal(result.status, 'updated');
  assert.equal(result.drained, true);
  assert.equal(f.supervisor.updateStatus.currentSha, hash(buffer).slice(0, 12));
  assert.equal((await f.supervisor.checkForUpdate()).status, 'up-to-date');
  assert.equal(downloads, 1);
});

test('HTTP legacy pointer remains a worker target but never schedules an unsupported supervisor handover', async (t) => {
  const f = fixture(t, { updateMode: 'http', manifestUrl: 'https://example.test/manifest.json' });
  const dir = f.release('legacy', '// legacy 0.2.53 supervisor');
  f.supervisor._writeRuntimePointer({ activeReleaseDir: dir, entry: workerEntry, supervisorEntry, version: '0.2.53', sha256: 'a'.repeat(64) });
  f.supervisor.fetchImpl = async () => ({ ok: true, json: async () => ({ version: '0.2.53', sha256: 'a'.repeat(64) }) });
  f.supervisor.start();
  assert.equal((await f.supervisor.checkForUpdate()).status, 'up-to-date');
  assert.equal(f.supervisor.pendingSupervisorUpgrade, null);
  assert.equal(f.supervisor.supervisorUpgradeTimer, null);
  assert.equal(f.supervisor._resolveActiveSpawnTarget().entry, path.join(dir, workerEntry));
  assert.deepEqual(f.exits, []);
});

test('HTTP publication defers if another transaction advances the pointer during download', async (t) => {
  const f = fixture(t, { updateMode: 'http', manifestUrl: 'https://example.test/manifest.json', env: {} });
  const previous = { activeReleaseDir: f.release('previous'), entry: workerEntry, version: '1.0.0' };
  const newer = { activeReleaseDir: f.release('newer'), entry: workerEntry, version: '3.0.0' };
  f.supervisor._writeRuntimePointer(previous);
  const files = { [workerEntry]: 'worker', [supervisorEntry]: supported('new-supervisor') };
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify({ entry: workerEntry, supervisorEntry, files })));
  f.supervisor.fetchImpl = async () => ({
    ok: true,
    json: async () => ({ version: '2.0.0', sha256: hash(buffer), bundlePath: 'bundle.gz' }),
    arrayBuffer: async () => {
      f.supervisor._writeRuntimePointer(newer);
      return buffer;
    },
  });
  const result = await f.supervisor.checkForUpdate();
  assert.equal(result.status, 'deferred');
  assert.equal(result.reason, 'runtime-pointer-changed');
  assert.deepEqual(f.supervisor._readRuntimePointer(), newer);
  assert.equal(f.children.length, 0);
});

test('worker crash rollback cannot roll a newer release back using the failed child target', async (t) => {
  const f = fixture(t);
  const failed = f.release('failed');
  const newer = {
    activeReleaseDir: f.release('newer'), previousReleaseDir: failed,
    entry: workerEntry, previousEntry: workerEntry, version: '3.0.0',
  };
  f.supervisor._writeRuntimePointer(newer);
  assert.equal(f.supervisor._rollbackRuntimeRelease(failed), false);
  assert.deepEqual(f.supervisor._readRuntimePointer(), newer);
  assert.equal(fs.existsSync(path.join(f.supervisor.runtimeDir, 'current.json.lock')), false);
});

test('handover rechecks child identity and draining state after asynchronous idle query', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  f.children[0].status = { activeTurns: 1, queuedTurns: 0 };
  await f.supervisor.checkForUpdate();
  f.supervisor.queryWorkerStatus = async () => {
    f.supervisor._drainChild(f.supervisor.child, ['newly-active']);
    f.supervisor._spawnWorker();
    return { activeTurns: 0, queuedTurns: 0 };
  };
  await f.supervisor._tryPerformSupervisorUpgrade();
  assert.deepEqual(f.exits, []);
  assert.equal(f.supervisor.stopped, false);
});

test('a turn admitted after the idle response drains without a shutdown timeout or orphaned child', async (t) => {
  const f = fixture(t, { shutdownTimeoutMs: 1000 });
  f.supervisor.start();
  const child = f.children[0];
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  f.supervisor.queryWorkerStatus = async () => {
    child.status = { activeTurns: 1, queuedTurns: 0 };
    return { activeTurns: 0, queuedTurns: 0 };
  };
  let killed = false;
  child.kill = () => { killed = true; };
  const update = f.supervisor.checkForUpdate();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(killed, false);
  assert.deepEqual(f.exits, []);
  assert.ok(child.received.some((msg) => msg.type === 'drain'));
  child.exitCode = 0;
  child.emit('exit', 0, null);
  await update;
  assert.deepEqual(f.exits, [75]);
});

test('failed handover IPC keeps the worker online and restores pending upgrade retries', async (t) => {
  const f = fixture(t);
  f.supervisor.start();
  const child = f.children[0];
  const send = child.send;
  child.send = (msg, callback) => {
    if (msg.type === 'drain') callback(new Error('handover IPC failed'));
    else send(msg);
  };
  fs.writeFileSync(f.selfPath, 'new-supervisor');
  await f.supervisor.checkForUpdate();
  assert.equal(f.supervisor.stopped, false);
  assert.ok(f.supervisor.supervisorUpgradeTimer);
  assert.deepEqual(f.exits, []);
  child.send = send;
  await f.supervisor._tryPerformSupervisorUpgrade();
  assert.deepEqual(f.exits, [75]);
});

test('mutateRuntimePointer reclaims an orphaned current.json.lock left by a dead process', (t) => {
  const f = fixture(t);
  const lockPath = path.join(f.supervisor.runtimeDir, 'current.json.lock');
  fs.mkdirSync(f.supervisor.runtimeDir, { recursive: true });
  // PID 999999999 is guaranteed not alive; simulates a supervisor crash mid-write
  fs.writeFileSync(lockPath, '999999999\n', 'utf8');

  const releaseDir = f.release('recovered');
  f.supervisor._writeRuntimePointer({
    activeReleaseDir: releaseDir,
    entry: workerEntry,
    version: '2.1.0',
  });

  const ptr = f.supervisor._readRuntimePointer();
  assert.equal(ptr.activeReleaseDir, releaseDir);
  assert.equal(ptr.version, '2.1.0');
  assert.equal(fs.existsSync(lockPath), false, 'lock file must be cleaned up after write');
});

test('HTTP updater enforces Ed25519 signature, monotonic seq anti-rollback, ETag/304, and crash-rollback recovery (#1293)', async (t) => {
  const { generateEd25519Keypair, signManifestBytes } = await import('../../shared/releaseSignature.mjs');
  const kp = generateEd25519Keypair();
  const makeBundle = (ver, body) => {
    const files = { [workerEntry]: body, [supervisorEntry]: supported(`sup-${ver}`) };
    const buf = zlib.gzipSync(Buffer.from(JSON.stringify({ entry: workerEntry, supervisorEntry, files })));
    return { buf, sha256: hash(buf) };
  };
  const b1 = makeBundle('2.0.0', 'worker-v1');
  const b2 = makeBundle('2.0.1', 'worker-v2');
  const b3 = makeBundle('2.0.2', 'worker-v3');
  const makeSigned = (version, seq, b, etag) => {
    const raw = Buffer.from(`${JSON.stringify({ version, seq, sha256: b.sha256, bundlePath: 'bundle.bin' }, null, 2)}\n`, 'utf8');
    return { raw, sig: signManifestBytes(raw, kp.privateKeyPem).sigText, buf: b.buf, etag };
  };

  const rel1 = makeSigned('2.0.0', 100, b1, '"etag-100"');
  const rel2 = makeSigned('2.0.1', 200, b2, '"etag-200"');
  const relOld = makeSigned('1.9.0', 150, b3, '"etag-150"');
  const relHotfix = makeSigned('2.0.2', 201, b3, '"etag-201"');

  let activeRel = rel1;
  let corruptSig = false;
  let sigDownloads = 0;
  let bundleDownloads = 0;
  const f = fixture(t, {
    updateMode: 'http',
    manifestUrl: 'https://example.test/releases/copilot-worker/manifest.json',
    releasePublicKeys: [kp.publicKeyBase64],
    pruneDelayMs: 0,
    env: {},
  });
  f.supervisor.fetchImpl = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('manifest.json')) {
      if (init.headers?.['If-None-Match'] === activeRel.etag) {
        return { ok: false, status: 304, headers: { get: (k) => (k.toLowerCase() === 'etag' ? activeRel.etag : null) } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? activeRel.etag : null) },
        arrayBuffer: async () => activeRel.raw,
      };
    }
    if (s.includes('manifest.sig')) {
      sigDownloads += 1;
      return { ok: true, status: 200, text: async () => (corruptSig ? 'AAAA' : activeRel.sig) };
    }
    bundleDownloads += 1;
    return { ok: true, status: 200, arrayBuffer: async () => activeRel.buf };
  };

  // 1. Corrupt signature is rejected fail-closed
  corruptSig = true;
  const badRes = await f.supervisor.checkForUpdate();
  assert.equal(badRes.status, 'error');
  assert.equal(badRes.reason, 'signature-invalid');
  assert.equal(bundleDownloads, 0);

  // 2. Valid signed rel1 (seq=100) applies and caches ETag
  corruptSig = false;
  const r1 = await f.supervisor.checkForUpdate();
  assert.equal(r1.status, 'updated');
  assert.equal(f.supervisor._readRuntimePointer().acceptedSeq, 100);
  assert.equal(f.supervisor.updateStatus.signatureStatus, 'verified');
  assert.equal(bundleDownloads, 1);

  // 3. Conditional ETag poll returns 304 without fetching manifest.sig or bundle
  const sigBefore304 = sigDownloads;
  const r304 = await f.supervisor.checkForUpdate();
  assert.equal(r304.status, 'up-to-date');
  assert.equal(r304.notModified, true);
  assert.equal(sigDownloads, sigBefore304);
  assert.equal(bundleDownloads, 1);

  // 4. Upgrade to rel2 (seq=200), then validly signed replay relOld (seq=150) is blocked as rollback-detected
  activeRel = rel2;
  assert.equal((await f.supervisor.checkForUpdate()).status, 'updated');
  assert.equal(f.supervisor._readRuntimePointer().acceptedSeq, 200);
  activeRel = relOld;
  const rb = await f.supervisor.checkForUpdate();
  assert.equal(rb.status, 'error');
  assert.equal(rb.reason, 'rollback-detected');

  // 5. Crash rollback restores acceptedSeq=100 and skips crashed rel2 via failedShas, while hotfix seq=201 applies cleanly
  assert.equal(f.supervisor._rollbackRuntimeRelease(), true);
  const rolledPtr = f.supervisor._readRuntimePointer();
  assert.equal(rolledPtr.acceptedSeq, 100);
  assert.ok(rolledPtr.failedShas.includes(b2.sha256));
  activeRel = rel2;
  assert.equal((await f.supervisor.checkForUpdate()).reason, 'previously-failed');
  activeRel = relHotfix;
  assert.equal((await f.supervisor.checkForUpdate()).status, 'updated');
  assert.equal(f.supervisor._readRuntimePointer().acceptedSeq, 201);
});

