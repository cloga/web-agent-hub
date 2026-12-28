import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGatewaySupervisor } from '../src/supervisor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_SCRATCH_BASE = path.resolve(__dirname, '..');

function makeScratchRoot(prefix) {
  const dir = path.join(
    TEST_SCRATCH_BASE,
    `.tmp-${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeBundle(version, marker = version) {
  const buf = Buffer.from(JSON.stringify({
    version,
    files: {
      'package.json': JSON.stringify({ version }),
      'src/index.mjs': `// release ${marker}\n`,
    },
  }), 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { version, buffer: buf, sha256 };
}

function makeInitialDir(root, version = '0.1.0') {
  const dir = path.join(root, 'initial');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }), 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), '// initial\n', 'utf8');
  return dir;
}

function makeFetchMock(getManifest, getBundleBuf, calls = []) {
  return async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, async json() { return getManifest(); } };
    }
    const buf = getBundleBuf();
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    };
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('stopChildGracefully waits for exit after SIGKILL up to killWaitMs before spawning replacement', async () => {
  const root = makeScratchRoot('sup-sigkill');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const events = [];
  const spawned = [];

  const spawnImpl = (_execPath, args, opts) => {
    const idx = spawned.length;
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.env = opts.env;
    proc.kill = (sig) => {
      events.push(`p${idx}:${sig}`);
      if (idx === 0) {
        // Ignore SIGTERM; exit 40ms after SIGKILL to simulate OS port teardown delay
        if (sig === 'SIGKILL') {
          setTimeout(() => {
            events.push(`p${idx}:exit`);
            proc.emit('exit', null, 'SIGKILL');
          }, 40);
        }
      } else {
        queueMicrotask(() => {
          events.push(`p${idx}:exit`);
          proc.emit('exit', 0, sig);
        });
      }
    };
    events.push(`p${idx}:spawn`);
    spawned.push(proc);
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    stopTimeoutMs: 30,
    killWaitMs: 300,
    fetchImpl: makeFetchMock(
      () => ({ version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' }),
      () => bundleV2.buffer,
    ),
    spawnImpl,
    logger: { warn() {}, log() {} },
  });

  try {
    supervisor.start();
    const res = await supervisor.checkForUpdate();
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(spawned.length, 2);
    assert.deepEqual(events, [
      'p0:spawn',
      'p0:SIGTERM',
      'p0:SIGKILL',
      'p0:exit',
      'p1:spawn',
    ]);
    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale child exit after killWaitMs fallback is ignored and does not trigger false rollback', async () => {
  const root = makeScratchRoot('sup-stale');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const spawned = [];

  const spawnImpl = (_execPath, args, opts) => {
    const idx = spawned.length;
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => {
      // First child hangs past both SIGTERM and SIGKILL fallback
      if (idx > 0) {
        queueMicrotask(() => proc.emit('exit', 0, sig));
      }
    };
    spawned.push(proc);
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    stopTimeoutMs: 20,
    killWaitMs: 25,
    fetchImpl: makeFetchMock(
      () => ({ version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' }),
      () => bundleV2.buffer,
    ),
    spawnImpl,
    logger: { warn() {}, log() {} },
  });

  try {
    supervisor.start();
    const res = await supervisor.checkForUpdate();
    assert.equal(res.ok, true);
    assert.equal(spawned.length, 2);
    const v2Dir = supervisor.getState().activeDir;

    // Stale child finally exits with non-zero code after replacement is already running
    spawned[0].emit('exit', 1, 'SIGKILL');

    // Replacement must remain active with no rollback and no extra spawn
    assert.equal(spawned.length, 2);
    assert.equal(supervisor.getState().activeDir, v2Dir);
    assert.equal(supervisor.getState().activeSha, bundleV2.sha256);
    assert.equal(supervisor.getState().failedSha, '');
    assert.equal(supervisor.getState().updateStatus.state, 'updated');

    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('active.json persists after surviving crashWindowMs, restores on restart, updates on rollback, and rejects unsafe paths', async () => {
  const root = makeScratchRoot('sup-active');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const bundleV3Bad = makeBundle('0.3.0', 'bad');
  let manifest = { version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' };
  let bundleBuf = bundleV2.buffer;

  const makeSpawn = (list) => (_execPath, args, opts) => {
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    list.push(proc);
    return proc;
  };

  try {
    // 1. Upgrade to v2 and let it survive crashWindowMs -> active.json written automatically
    const spawned1 = [];
    const sup1 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 40,
      fetchImpl: makeFetchMock(() => manifest, () => bundleBuf),
      spawnImpl: makeSpawn(spawned1),
      logger: { warn() {}, log() {} },
    });

    sup1.start();
    const upRes = await sup1.checkForUpdate();
    assert.equal(upRes.ok, true);
    const v2Dir = sup1.getState().activeDir;

    const activeJsonPath = path.join(stateDir, 'active.json');
    assert.equal(fs.existsSync(activeJsonPath), false, 'should not persist before crashWindowMs');

    await delay(70);
    assert.equal(fs.existsSync(activeJsonPath), true, 'should persist once healthy after crashWindowMs');
    const persisted = JSON.parse(fs.readFileSync(activeJsonPath, 'utf8'));
    assert.equal(persisted.activeDir, v2Dir);
    assert.equal(persisted.activeSha, bundleV2.sha256);
    assert.equal(persisted.activeVersion, '0.2.0');
    assert.equal(typeof persisted.updatedAt, 'string');
    assert.equal(sup1.getState().pendingUpgrade, false);
    await sup1.stop();

    // 2. Restart supervisor with stale bootstrap initialDir -> restores v2 from active.json
    const spawned2 = [];
    const sup2 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 5000,
      fetchImpl: makeFetchMock(() => manifest, () => bundleBuf),
      spawnImpl: makeSpawn(spawned2),
      logger: { warn() {}, log() {} },
    });
    assert.equal(sup2.getState().activeDir, v2Dir);
    assert.equal(sup2.getState().activeSha, bundleV2.sha256);
    assert.equal(sup2.getState().activeVersion, '0.2.0');
    sup2.start();
    assert.equal(spawned2[0].cwd, v2Dir);

    // 3. Upgrade to bad v3 -> immediate crash triggers rollback and updates active.json back to v2
    manifest = { version: bundleV3Bad.version, sha256: bundleV3Bad.sha256, bundleUrl: 'bundle.bin' };
    bundleBuf = bundleV3Bad.buffer;
    await sup2.checkForUpdate();
    assert.equal(sup2.getState().activeSha, bundleV3Bad.sha256);
    spawned2[1].emit('exit', 1, null);
    assert.equal(sup2.getState().activeDir, v2Dir);
    assert.equal(sup2.getState().activeSha, bundleV2.sha256);
    assert.equal(sup2.getState().updateStatus.state, 'rolled_back');
    const afterRollback = JSON.parse(fs.readFileSync(activeJsonPath, 'utf8'));
    assert.equal(afterRollback.activeDir, v2Dir);
    assert.equal(afterRollback.activeSha, bundleV2.sha256);
    await sup2.stop();

    // 4. Unsafe active.json path (outside stateDir) is rejected and falls back to initialDir
    fs.writeFileSync(activeJsonPath, JSON.stringify({
      activeDir: initialDir,
      activeSha: bundleV2.sha256,
      activeVersion: '9.9.9',
    }), 'utf8');
    const sup3 = createGatewaySupervisor({
      manifestUrl: '',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      spawnImpl: makeSpawn([]),
      logger: { warn() {}, log() {} },
    });
    assert.equal(sup3.getState().activeDir, initialDir);
    assert.equal(sup3.getState().activeVersion, '0.1.0');
    assert.equal(sup3.getState().activeSha, '0'.repeat(64));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('initialCheckDelayMs triggers startup update check and respects disable/stop', async () => {
  const root = makeScratchRoot('sup-initcheck');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const sha = 'a'.repeat(64);
  const makeSpawn = () => (_execPath, _args, _opts) => {
    const proc = new EventEmitter();
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    return proc;
  };

  try {
    // Enabled with short initialCheckDelayMs
    const calls1 = [];
    const sup1 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 30,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls1),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup1.start();
    assert.equal(calls1.length, 0);
    await delay(70);
    assert.equal(calls1.length, 1);
    await sup1.stop();

    // Disabled when initialCheckDelayMs is 0 or null
    const calls2 = [];
    const sup2 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 0,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls2),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup2.start();
    await delay(50);
    assert.equal(calls2.length, 0);
    await sup2.stop();

    // Cancelled by stop() before firing
    const calls3 = [];
    const sup3 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 60,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls3),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup3.start();
    await sup3.stop();
    await delay(90);
    assert.equal(calls3.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repeated rapid crashes use exponential backoff, reset after crashWindowMs, and call onFatalExit at maxRapidCrashes', async () => {
  const root = makeScratchRoot('sup-backoff');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const spawned = [];
  const spawnTimes = [];
  const fatalCalls = [];

  const spawnImpl = (_execPath, args, opts) => {
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    spawned.push(proc);
    spawnTimes.push(Date.now());
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: '',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 120,
    maxRapidCrashes: 4,
    restartBackoffBaseMs: 25,
    restartBackoffMaxMs: 80,
    onFatalExit: (info) => fatalCalls.push(info),
    spawnImpl,
    logger: { warn() {}, error() {} },
  });

  try {
    supervisor.start();
    assert.equal(spawned.length, 1);

    // Trigger 2 rapid crashes -> delays should be ~25ms then ~50ms
    const tCrash1 = Date.now();
    spawned[0].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 1);
    await delay(45);
    assert.equal(spawned.length, 2);
    const gap1 = spawnTimes[1] - tCrash1;
    assert.ok(gap1 >= 18, `expected first backoff >= 18ms, got ${gap1}ms`);

    const tCrash2 = Date.now();
    spawned[1].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 2);
    await delay(75);
    assert.equal(spawned.length, 3);
    const gap2 = spawnTimes[2] - tCrash2;
    assert.ok(gap2 >= 40, `expected second backoff >= 40ms, got ${gap2}ms`);

    // Let child #3 survive crashWindowMs -> consecutiveRapidCrashes resets to 0
    await delay(150);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 0);

    // Exit child #3 after surviving crashWindowMs -> NOT a rapid crash, spawns child #4
    spawned[2].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 0);
    await delay(45);
    assert.equal(spawned.length, 4);

    // Now trigger maxRapidCrashes (4) consecutive rapid crashes on fresh children
    for (let i = 1; i <= 4; i += 1) {
      const currentProc = spawned[spawned.length - 1];
      currentProc.emit('exit', 1, null);
      assert.equal(supervisor.getState().consecutiveRapidCrashes, i);
      if (i < 4) {
        await delay(110);
        assert.equal(spawned.length, 4 + i);
      }
    }

    // 4th rapid crash must stop restarting and invoke onFatalExit
    assert.equal(fatalCalls.length, 1);
    assert.equal(fatalCalls[0].consecutiveRapidCrashes, 4);
    assert.equal(supervisor.getState().updateStatus.state, 'error');
    assert.match(supervisor.getState().updateStatus.lastError, /4 consecutive times/);

    const countAfterFatal = spawned.length;
    await delay(120);
    assert.equal(spawned.length, countAfterFatal, 'must not spawn after fatal exit');

    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
