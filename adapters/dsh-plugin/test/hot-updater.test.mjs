import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { buildDshPluginRelease } from '../scripts/build-release.mjs';
import {
  DSH_PLUGIN_BUNDLE_FORMAT,
  DSH_PLUGIN_MANIFEST_FORMAT,
  DshHotUpdater,
  resolveManifestUrl,
  shouldEnableHotUpdate,
  verifyAndExtractDshBundle,
} from '../src/hotUpdater.mjs';

function makeSignedRelease({ version, minShellVersion = '0.2.24', entryCode, commit = 'abc123def456' }) {
  const entry = 'adapters/dsh-plugin/src/runtime.mjs';
  const bundle = {
    format: DSH_PLUGIN_BUNDLE_FORMAT,
    version,
    minShellVersion,
    commit,
    builtAt: new Date().toISOString(),
    entry,
    files: {
      [entry]: entryCode,
    },
  };
  const jsonBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const uncompressedSha256 = crypto.createHash('sha256').update(jsonBuf).digest('hex');
  const gzBuf = zlib.gzipSync(jsonBuf);
  const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');
  const manifest = {
    format: DSH_PLUGIN_MANIFEST_FORMAT,
    version,
    minShellVersion,
    commit,
    sha256,
    uncompressedSha256,
    sizeBytes: gzBuf.length,
    uncompressedSizeBytes: jsonBuf.length,
    bundlePath: `/releases/dsh-plugin/bundle-${version}.bin`,
    entry,
    builtAt: bundle.builtAt,
  };
  return { manifest, gzBuf };
}

function createTrackingCtx() {
  const listeners = new Map(); // event -> Set<fn>
  return {
    listeners,
    totalListeners() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => {
        const set = listeners.get(event);
        if (set) set.delete(fn);
      };
    },
    logger: { info() {}, warn() {}, error() {} },
  };
}

test('buildDshPluginRelease & verifyAndExtractDshBundle: builds valid bundle and rejects tampered or traversal payloads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rel-build-'));
  const outDir = path.join(tmpDir, 'out');
  const extractDir = path.join(tmpDir, 'extracted');

  try {
    const manifest = buildDshPluginRelease({ outDir });
    assert.equal(manifest.format, DSH_PLUGIN_MANIFEST_FORMAT);
    assert.equal(manifest.bundlePath, '/releases/dsh-plugin/bundle.bin');
    assert.equal(manifest.entry, 'adapters/dsh-plugin/src/runtime.mjs');
    assert.ok(manifest.minShellVersion, 'manifest must include minShellVersion');
    assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
    assert.match(manifest.uncompressedSha256, /^[a-f0-9]{64}$/);

    const gzBuf = fs.readFileSync(path.join(outDir, 'bundle.bin'));
    const extracted = verifyAndExtractDshBundle(gzBuf, manifest, extractDir);
    assert.equal(extracted.version, manifest.version);
    const runtime = await import(pathToFileURL(extracted.entryPath).href);
    assert.equal(typeof runtime.startRuntime, 'function');

    // Tampered compressed payload must fail SHA-256 check
    const tampered = Buffer.from(gzBuf);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(
      () => verifyAndExtractDshBundle(tampered, manifest, path.join(tmpDir, 'tampered')),
      /sha256 mismatch/i,
    );

    // Path traversal inside bundle must be rejected
    const badBundle = {
      format: DSH_PLUGIN_BUNDLE_FORMAT,
      version: '9.9.9',
      entry: 'adapters/dsh-plugin/src/runtime.mjs',
      files: {
        'adapters/dsh-plugin/src/runtime.mjs': 'export function startRuntime() {}',
        '../evil.mjs': 'console.log("pwn")',
      },
    };
    const badJson = Buffer.from(JSON.stringify(badBundle), 'utf8');
    const badGz = zlib.gzipSync(badJson);
    const badManifest = {
      format: DSH_PLUGIN_MANIFEST_FORMAT,
      version: '9.9.9',
      sha256: crypto.createHash('sha256').update(badGz).digest('hex'),
      uncompressedSha256: crypto.createHash('sha256').update(badJson).digest('hex'),
      bundlePath: '/releases/dsh-plugin/bundle.bin',
      entry: badBundle.entry,
    };
    assert.throws(
      () => verifyAndExtractDshBundle(badGz, badManifest, path.join(tmpDir, 'bad-traversal')),
      /unsafe path/i,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildDshPluginRelease: deterministic bundle.bin keeps sha256 stable across commit/builtAt changes while preserving manifest commit fallback', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rel-det-'));
  const out1 = path.join(tmpDir, 'out1');
  const out2 = path.join(tmpDir, 'out2');
  const extractDir = path.join(tmpDir, 'extracted');
  try {
    const manifest1 = buildDshPluginRelease({
      outDir: out1,
      commit: 'aaaaaaaaaaaa',
      builtAt: '2026-12-16T00:00:00.000Z',
    });
    const manifest2 = buildDshPluginRelease({
      outDir: out2,
      commit: 'bbbbbbbbbbbb',
      builtAt: '2026-12-16T00:30:00.000Z',
    });

    assert.equal(manifest1.commit, 'aaaaaaaaaaaa');
    assert.equal(manifest2.commit, 'bbbbbbbbbbbb');
    assert.equal(manifest1.sha256, manifest2.sha256);
    assert.equal(manifest1.uncompressedSha256, manifest2.uncompressedSha256);

    const gz1 = fs.readFileSync(path.join(out1, 'bundle.bin'));
    const gz2 = fs.readFileSync(path.join(out2, 'bundle.bin'));
    assert.equal(gz1.equals(gz2), true, 'DSH bundle.bin must be byte-for-byte identical for unchanged sources');
    assert.equal(gz1[9], 0x03, 'gzip header OS byte must be canonicalized');

    const bundle = JSON.parse(zlib.gunzipSync(gz1).toString('utf8'));
    assert.equal(Object.hasOwn(bundle, 'builtAt'), false);
    assert.equal(Object.hasOwn(bundle, 'commit'), false);

    const extracted = verifyAndExtractDshBundle(gz2, manifest2, extractDir);
    assert.equal(extracted.commit, 'bbbbbbbbbbbb', 'verifyAndExtractDshBundle should fall back to manifest.commit');

    // Negative check: mutating any packaged DSH source file must change both hashes
    const repoCopy = path.join(tmpDir, 'repo-copy');
    const out3 = path.join(tmpDir, 'out3');
    for (const rel of Object.keys(bundle.files)) {
      const dest = path.join(repoCopy, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bundle.files[rel], 'utf8');
    }
    fs.appendFileSync(path.join(repoCopy, 'adapters/dsh-plugin/src/runtime.mjs'), '\n// content change\n', 'utf8');
    const manifest3 = buildDshPluginRelease({
      repoRoot: repoCopy,
      outDir: out3,
      commit: 'aaaaaaaaaaaa',
      builtAt: '2026-12-16T00:00:00.000Z',
    });
    assert.notEqual(manifest3.sha256, manifest1.sha256);
    assert.notEqual(manifest3.uncompressedSha256, manifest1.uncompressedSha256);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: defers hot-swap while busy, swaps automatically on idle with zero listener leaks, and preserves session bindings', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-busy-'));
  const ctx = createTrackingCtx();

  let baselineBusy = true;
  let baselineStopped = 0;
  const startBaselineRuntime = (c, opts) => {
    opts.dshToHubSession.set('dsh-session-1', 'hub-session-1');
    const off1 = c.on('approval/request', () => 'allowed');
    const off2 = c.on('session/event', () => {});
    return {
      version: opts.version,
      isBusy: () => baselineBusy,
      getBusyDiagnostics: () => ({ activeTurns: baselineBusy ? 1 : 0 }),
      async stop() {
        baselineStopped += 1;
        off1();
        off2();
      },
    };
  };

  const relV2 = makeSignedRelease({
    version: '0.2.25',
    minShellVersion: '0.2.24',
    entryCode: `
      export const RUNTIME_VERSION = '0.2.25';
      export function startRuntime(ctx, opts) {
        const off1 = ctx.on('approval/request', () => 'v2');
        const off2 = ctx.on('session/event', () => {});
        return {
          version: '0.2.25',
          preservedHubSession: opts.dshToHubSession.get('dsh-session-1'),
          isBusy: () => false,
          getBusyDiagnostics: () => ({ activeTurns: 0 }),
          async stop() { off1(); off2(); },
        };
      }
    `,
  });

  const mockFetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/manifest.json')) {
      return { ok: true, status: 200, json: async () => relV2.manifest };
    }
    if (pathname.endsWith(relV2.manifest.bundlePath)) {
      return { ok: true, status: 200, arrayBuffer: async () => relV2.gzBuf };
    }
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    idlePollIntervalMs: 50,
    fetchImpl: mockFetch,
  });

  try {
    updater.start();
    assert.equal(updater.activeVersion, '0.2.24');
    assert.equal(ctx.totalListeners(), 2);

    // 1. Busy: update must be downloaded & staged, NOT swapped yet
    const res1 = await updater.checkForUpdate();
    assert.equal(res1.updated, false);
    assert.equal(res1.deferred, true);
    assert.equal(res1.reason, 'busy');
    assert.equal(baselineStopped, 0);
    assert.equal(updater.activeVersion, '0.2.24');
    assert.equal(updater.updateStatus.lastResult, 'deferred-busy');

    // 2. Become idle: idlePollTimer should automatically perform the hot-swap
    baselineBusy = false;
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(baselineStopped, 1, 'old runtime must be stopped once');
    assert.equal(updater.activeVersion, '0.2.25');
    assert.equal(updater.updateStatus.lastResult, 'updated');
    assert.equal(updater.currentRuntime.preservedHubSession, 'hub-session-1', 'dshToHubSession must survive hot-swap');
    assert.equal(ctx.totalListeners(), 2, 'old listeners must be cleaned up with zero leaks');

    // 3. Pointer file persisted and duplicate check is a no-op
    const ptr = JSON.parse(fs.readFileSync(path.join(tmpDir, 'current.json'), 'utf8'));
    assert.equal(ptr.version, '0.2.25');
    assert.equal(ptr.sha256, relV2.manifest.sha256);
    const res2 = await updater.checkForUpdate();
    assert.equal(res2.updated, false);
    assert.equal(res2.reason, 'up-to-date');

    await updater.stop();
    assert.equal(ctx.totalListeners(), 0, 'all listeners must be removed on updater.stop()');
  } finally {
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: rolls back to baseline on broken release and skips re-applying failed sha256', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-rollback-'));
  const ctx = createTrackingCtx();

  let baselineStarts = 0;
  const startBaselineRuntime = (c, opts) => {
    baselineStarts += 1;
    const off = c.on('approval/request', () => 'baseline');
    return {
      version: opts.version,
      bridge: { stopped: false },
      isBusy: () => false,
      async stop() {
        this.bridge.stopped = true;
        off();
      },
    };
  };

  const brokenRel = makeSignedRelease({
    version: '0.2.26',
    minShellVersion: '0.2.24',
    entryCode: `
      export function startRuntime() {
        throw new Error('simulated runtime crash');
      }
    `,
  });

  const mockFetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/manifest.json')) {
      return { ok: true, status: 200, json: async () => brokenRel.manifest };
    }
    if (pathname.endsWith(brokenRel.manifest.bundlePath)) {
      return { ok: true, status: 200, arrayBuffer: async () => brokenRel.gzBuf };
    }
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: mockFetch,
  });

  try {
    updater.start();
    assert.equal(baselineStarts, 1);

    const res = await updater.checkForUpdate();
    assert.equal(res.updated, false);
    assert.equal(res.rolledBack, true);
    assert.equal(updater.activeVersion, '0.2.24', 'must roll back to baseline version');
    assert.equal(updater.updateStatus.lastResult, 'rolled-back');
    assert.equal(baselineStarts, 2, 'baseline runtime must be restarted after failed swap');
    assert.equal(ctx.totalListeners(), 1, 'no leaked listeners after rollback');

    // Subsequent check with same broken sha256 must be skipped
    const resAgain = await updater.checkForUpdate();
    assert.equal(resAgain.updated, false);
    assert.equal(resAgain.reason, 'previously-failed');
  } finally {
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: respects minShellVersion gate, DSH_HUB_AUTO_UPDATE=0, DSH_HUB_RELEASE_MANIFEST_URL, and remote trigger', async () => {
  assert.equal(shouldEnableHotUpdate({}, { DSH_HUB_AUTO_UPDATE: '0' }), false);
  assert.equal(shouldEnableHotUpdate({}, { DSH_HUB_AUTO_UPDATE: 'false' }), false);
  assert.equal(shouldEnableHotUpdate({}, {}), true);
  assert.equal(
    resolveManifestUrl({ hubUrl: 'https://hub.example.com', env: { DSH_HUB_RELEASE_MANIFEST_URL: 'https://cdn.example/m.json' } }),
    'https://cdn.example/m.json',
  );
  assert.equal(
    resolveManifestUrl({ hubUrl: 'https://hub.example.com/', env: {} }),
    'https://hub.example.com/releases/dsh-plugin/manifest.json',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-minshell-'));
  const ctx = createTrackingCtx();
  let capturedOnUpdateRequested = null;

  const startBaselineRuntime = (_c, opts) => {
    capturedOnUpdateRequested = opts.onUpdateRequested;
    return {
      version: opts.version,
      isBusy: () => false,
      async stop() {},
    };
  };

  const incompatibleRel = makeSignedRelease({
    version: '0.3.0',
    minShellVersion: '0.3.0',
    entryCode: 'export function startRuntime() {}',
  });

  let manifestFetches = 0;
  const mockFetch = async (url) => {
    const parsed = new URL(String(url));
    if (`${parsed.origin}${parsed.pathname}` === 'https://custom-cdn.example/dsh/manifest.json') {
      manifestFetches += 1;
      return { ok: true, status: 200, json: async () => incompatibleRel.manifest };
    }
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: mockFetch,
    env: { DSH_HUB_RELEASE_MANIFEST_URL: 'https://custom-cdn.example/dsh/manifest.json' },
  });

  try {
    updater.start();
    assert.equal(typeof capturedOnUpdateRequested, 'function');

    // Trigger via remote host.update callback
    capturedOnUpdateRequested();
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(manifestFetches, 1);
    assert.equal(updater.activeVersion, '0.2.24', 'must skip incompatible minShellVersion');
    assert.equal(updater.updateStatus.lastResult, 'shell-upgrade-required');
    assert.match(updater.updateStatus.lastError, /dsh\.cmd plugin --profile desktop add/);
  } finally {
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: by-turn drain starts new runtime immediately while old runtime finishes in-flight turns and releases draining session', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-drain-'));
  const ctx = createTrackingCtx();

  let oldStopped = false;
  let drainCallback = null;
  let clearedSessions = [];

  const startBaselineRuntime = (_c, opts) => ({
    version: opts.version,
    isBusy: () => !oldStopped,
    getBusyDiagnostics: () => ({ activeTurns: oldStopped ? 0 : 1 }),
    getActiveSessionIds: () => ['sess_active_1'],
    drain(onDrained) {
      drainCallback = onDrained;
    },
    async stop() {
      oldStopped = true;
    },
  });

  const rel = makeSignedRelease({
    version: '0.2.24',
    minShellVersion: '0.2.24',
    entryCode: `
      export const RUNTIME_VERSION = '0.2.24';
      export function startRuntime(_ctx, opts) {
        globalThis.__dshDrainTestNewOpts = opts;
        return {
          version: opts.version || RUNTIME_VERSION,
          bridge: {
            clearExternalDrainingSession(sid) {
              if (Array.isArray(globalThis.__dshDrainCleared)) globalThis.__dshDrainCleared.push(sid);
            },
          },
          isBusy: () => false,
          getBusyDiagnostics: () => ({ activeTurns: 0 }),
          getActiveSessionIds: () => [],
          drain(cb) { if (cb) cb(); },
          async stop() {},
        };
      }
    `,
  });
  globalThis.__dshDrainCleared = clearedSessions;

  const baselineBundle = { sha256: 'b'.repeat(64), uncompressedSha256: 'a'.repeat(64) };
  let manifest = { ...rel.manifest, ...baselineBundle };
  let downloads = 0;
  const mockFetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/manifest.json')) return { ok: true, status: 200, json: async () => manifest };
    if (pathname.endsWith('.bin')) return { ok: true, status: 200, arrayBuffer: async () => { downloads += 1; return rel.gzBuf; } };
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    baselineBundle,
    autoUpdate: true,
    byTurnDrain: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: mockFetch,
  });

  try {
    updater.start();
    assert.equal((await updater.checkForUpdate()).reason, 'up-to-date');
    assert.equal(updater.updateStatus.currentSha, baselineBundle.sha256.slice(0, 12));
    assert.equal(downloads, 0);
    manifest = rel.manifest;
    const res = await updater.checkForUpdate();
    assert.equal(res.updated, true, 'must hot-swap immediately via by-turn drain instead of deferring');
    assert.equal(res.drained, true);
    assert.equal(updater.activeVersion, '0.2.24');
    assert.equal((await updater.checkForUpdate()).reason, 'up-to-date');
    assert.equal(downloads, 1);
    assert.equal(updater.drainingRuntimes.size, 1);
    assert.equal(updater.drainingSessions.has('sess_active_1'), true);
    assert.equal(oldStopped, false, 'old runtime must stay alive until its active turn finishes');
    assert.equal(typeof drainCallback, 'function');

    // Simulate old runtime finishing its in-flight turn
    await drainCallback();
    assert.equal(oldStopped, true, 'old runtime must stop once drained');
    assert.equal(updater.drainingRuntimes.size, 0);
    assert.equal(updater.drainingSessions.has('sess_active_1'), false);
    assert.deepEqual(clearedSessions, ['sess_active_1']);

    // Also verify buildDshPluginRelease records shell tarball metadata without GitHub dependency
    const releaseOut = path.join(tmpDir, 'rel-out');
    const fakeTgz = path.join(tmpDir, 'dsh-web-agent-hub-0.2.25.tgz');
    fs.writeFileSync(fakeTgz, Buffer.from('fake-tgz-bytes'));
    const manifestWithShell = buildDshPluginRelease({ outDir: releaseOut, shellTarballPath: fakeTgz });
    assert.equal(manifestWithShell.shellTarballPath, '/releases/dsh-plugin/dsh-web-agent-hub-0.2.25.tgz');
    assert.equal(manifestWithShell.shellLatestTarballPath, '/releases/dsh-plugin/dsh-web-agent-hub-latest.tgz');
    assert.match(manifestWithShell.shellTarballSha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(path.join(releaseOut, 'dsh-web-agent-hub-latest.tgz')), true);
  } finally {
    delete globalThis.__dshDrainTestNewOpts;
    delete globalThis.__dshDrainCleared;
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: by-turn drain releases finished sessions individually via onActiveSessions before old runtime exits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-drain-per-session-'));
  const ctx = createTrackingCtx();

  let oldStopped = false;
  let drainCallback = null;
  let baselineOnActiveSessions = null;
  const syncedSnapshots = [];

  const startBaselineRuntime = (_c, opts) => {
    baselineOnActiveSessions = opts.onActiveSessions;
    return {
      version: opts.version,
      isBusy: () => !oldStopped,
      getBusyDiagnostics: () => ({ activeTurns: oldStopped ? 0 : 2 }),
      getActiveSessionIds: () => ['sess_fast', 'sess_slow'],
      drain(onDrained) {
        drainCallback = onDrained;
      },
      async stop() {
        oldStopped = true;
      },
    };
  };

  const rel = makeSignedRelease({
    version: '0.2.25',
    minShellVersion: '0.2.24',
    entryCode: `
      export const RUNTIME_VERSION = '0.2.25';
      export function startRuntime(_ctx, opts) {
        const external = new Set(opts.externalDrainingSessions || []);
        return {
          version: opts.version || RUNTIME_VERSION,
          bridge: {
            externalDrainingSessions: external,
            setExternalDrainingSessions(list) {
              external.clear();
              for (const s of list) external.add(s);
              if (Array.isArray(globalThis.__dshDrainSynced)) globalThis.__dshDrainSynced.push([...list]);
            },
            clearExternalDrainingSession(sid) {
              external.delete(sid);
            },
          },
          isBusy: () => false,
          getBusyDiagnostics: () => ({ activeTurns: 0 }),
          getActiveSessionIds: () => [],
          drain(cb) { if (cb) cb(); },
          async stop() {},
        };
      }
    `,
  });
  globalThis.__dshDrainSynced = syncedSnapshots;

  const mockFetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/manifest.json')) return { ok: true, status: 200, json: async () => rel.manifest };
    if (pathname.endsWith('.bin')) return { ok: true, status: 200, arrayBuffer: async () => rel.gzBuf };
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    byTurnDrain: true,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: mockFetch,
  });

  try {
    updater.start();
    assert.equal(typeof baselineOnActiveSessions, 'function', 'baseline runtime must receive onActiveSessions callback');
    const res = await updater.checkForUpdate();
    assert.equal(res.updated, true);
    assert.equal(res.drained, true);
    assert.equal(updater.drainingSessions.has('sess_fast'), true);
    assert.equal(updater.drainingSessions.has('sess_slow'), true);

    // sess_fast finishes on oldRuntime while sess_slow is still active
    baselineOnActiveSessions({
      type: 'active-sessions',
      activeTurns: 1,
      queuedTurns: 0,
      sessionIds: ['sess_slow'],
      turns: [{ turnId: 't_slow', sessionId: 'sess_slow' }],
      at: Date.now(),
    });

    assert.equal(updater.drainingSessions.has('sess_fast'), false, 'sess_fast must be released immediately');
    assert.equal(updater.drainingSessions.has('sess_slow'), true, 'sess_slow must remain draining');
    assert.deepEqual(syncedSnapshots.at(-1), ['sess_slow']);
    assert.equal(oldStopped, false, 'old runtime must stay alive until sess_slow completes');

    await drainCallback();
    assert.equal(updater.drainingSessions.size, 0);
    assert.deepEqual(syncedSnapshots.at(-1), []);
    assert.equal(oldStopped, true);
  } finally {
    delete globalThis.__dshDrainSynced;
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapter versions stay synced across package.json, runtime exports, and RECOMMENDED_ADAPTER_VERSIONS', async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', '..');
  const dshPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'adapters', 'dsh-plugin', 'package.json'), 'utf8'));
  const copilotPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'adapters', 'copilot-worker', 'package.json'), 'utf8'));
  const updatesSrc = fs.readFileSync(path.join(repoRoot, 'api', 'src', 'lib', 'hostUpdates.js'), 'utf8');

  const dshIndex = await import('../src/index.mjs');
  const dshRuntime = await import('../src/runtime.mjs');
  const { WebAgentHubBridge } = await import('../../shared/bridge.mjs');
  const { COPILOT_WORKER_VERSION } = await import('../../copilot-worker/src/index.mjs');

  assert.equal(dshIndex.SHELL_VERSION, dshPkg.version, 'dsh-plugin SHELL_VERSION must match package.json');
  assert.equal(dshRuntime.RUNTIME_VERSION, dshPkg.version, 'dsh-plugin RUNTIME_VERSION must match package.json');
  const defaultBridge = new WebAgentHubBridge({ hubUrl: 'https://hub.example.com', hostId: 'h', hostToken: 't', displayName: 'd' });
  assert.equal(defaultBridge.version, dshPkg.version, 'WebAgentHubBridge default version must match dsh-plugin package.json');
  assert.equal(COPILOT_WORKER_VERSION, copilotPkg.version, 'COPILOT_WORKER_VERSION must match copilot-worker package.json');

  const recMatch = updatesSrc.match(/RECOMMENDED_ADAPTER_VERSIONS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
  assert.ok(recMatch, 'hostUpdates.js must declare RECOMMENDED_ADAPTER_VERSIONS');
  assert.match(recMatch[1], new RegExp(`dsh:\\s*'${dshPkg.version.replace(/\./g, '\\.')}'`));
  assert.match(recMatch[1], new RegExp(`'copilot-cli':\\s*'${copilotPkg.version.replace(/\./g, '\\.')}'`));
});

test('DshHotUpdater force-stops a hung draining runtime after drainTimeoutMs elapses', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-drain-timeout-'));
  const ctx = createTrackingCtx();
  let oldStopped = false;

  const startBaselineRuntime = () => ({
    version: '0.2.60',
    isBusy: () => true,
    getBusyDiagnostics: () => ({ activeTurns: 1 }),
    getActiveSessionIds: () => ['sess_hung'],
    drain() {
      // Deliberately never invokes onDrained to simulate a hung turn
    },
    async stop() {
      oldStopped = true;
    },
  });

  const rel = makeSignedRelease({
    version: '0.2.61',
    minShellVersion: '0.2.24',
    entryCode: `
      export const RUNTIME_VERSION = '0.2.61';
      export function startRuntime(_ctx, opts) {
        return {
          version: opts.version || RUNTIME_VERSION,
          bridge: {
            setExternalDrainingSessions() {},
            clearExternalDrainingSession() {},
          },
          isBusy: () => false,
          getBusyDiagnostics: () => ({ activeTurns: 0 }),
          getActiveSessionIds: () => [],
          drain(cb) { if (cb) cb(); },
          async stop() {},
        };
      }
    `,
  });

  const mockFetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/manifest.json')) return { ok: true, status: 200, json: async () => rel.manifest };
    if (pathname.endsWith('.bin')) return { ok: true, status: 200, arrayBuffer: async () => rel.gzBuf };
    return { ok: false, status: 404 };
  };

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.60',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    byTurnDrain: true,
    drainTimeoutMs: 60,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    fetchImpl: mockFetch,
  });

  try {
    updater.start();
    const res = await updater.checkForUpdate();
    assert.equal(res.updated, true);
    assert.equal(res.drained, true);
    assert.equal(updater.drainingRuntimes.size, 1);
    assert.equal(oldStopped, false);

    await new Promise((r) => setTimeout(r, 140));
    assert.equal(oldStopped, true, 'hung draining runtime must be force-stopped after drainTimeoutMs');
    assert.equal(updater.drainingRuntimes.size, 0);
    assert.equal(updater.drainingSessions.size, 0);
  } finally {
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createHubToolRegistry + createCordisRunner: cross-hot-update WeakMap disposer handoff & toolsSvc.getAll(agent) dedupe (#1248)', async () => {
  const { createHubToolRegistry, getSharedHubToolsForService, hasRegisteredToolInService } = await import('../src/hubToolRegistry.mjs');
  const { createCordisRunner, toDshSessionId } = await import('../src/runtime.mjs');

  // Simulate DSH 0.3+/0.4+ scoped toolsSvc: NO toolsSvc.get(), ONLY getAll(agent) and register() throwing on duplicate
  const makeDsh04ToolsSvc = () => {
    const active = new Map();
    const events = [];
    const svc = {
      register(def) {
        if (active.has(def.name)) {
          throw new Error(`tool "${def.name}" is already registered in this scope`);
        }
        active.set(def.name, def);
        events.push(`register:${def.name}`);
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          if (active.get(def.name) === def) active.delete(def.name);
          events.push(`dispose:${def.name}`);
        };
      },
      getAll(agent) {
        if (!agent) throw new Error('agent required');
        return [...active.values()].map((d) => ({ name: d.name }));
      },
      _active: active,
      _events: events,
    };
    return svc;
  };

  // 1. Cross-runtime hot-update: Runner A registers tool on live toolsSvc -> Runner B reuses same live toolsSvc ->
  //    Runner B disposes Runner A's stale entry via shared WeakMap and registers Runner B's fresh tool cleanly;
  //    delayed Runner A disposeAll() MUST NOT unregister Runner B's live tool!
  const toolsSvc = makeDsh04ToolsSvc();
  const fakeAgent = { id: 'hub-live-1', ctx: { get: (k) => (k === 'tools' ? toolsSvc : undefined) } };
  const activeA = new Map();
  const activeB = new Map();
  const regA = createHubToolRegistry({
    activeByDshSession: activeA,
    isReadonlyDiagnosticTool: () => false,
    isRestrictedToolMode: () => false,
    isDshReadonlyTool: () => true,
    formatHubToolError: (e) => String(e),
  });
  const regB = createHubToolRegistry({
    activeByDshSession: activeB,
    isReadonlyDiagnosticTool: () => false,
    isRestrictedToolMode: () => false,
    isDshReadonlyTool: () => true,
    formatHubToolError: (e) => String(e),
  });

  const makeSpec = (ver) => ({ name: 'handoff_to_chief', execute: async () => `from-${ver}` });
  regA.register(toolsSvc, 'sess-1', [makeSpec('A')], false, fakeAgent);
  assert.equal(await toolsSvc._active.get('handoff_to_chief').execute({}), 'from-A');
  assert.equal(getSharedHubToolsForService(toolsSvc).has('handoff_to_chief'), true);

  // Hot-swap to Runner B on the SAME live toolsSvc
  regB.register(toolsSvc, 'sess-1', [makeSpec('B')], false, fakeAgent);
  assert.equal(await toolsSvc._active.get('handoff_to_chief').execute({}), 'from-B');
  assert.deepEqual(toolsSvc._events, ['register:handoff_to_chief', 'dispose:handoff_to_chief', 'register:handoff_to_chief']);

  // Draining Runner A later calls disposeAll() -> MUST NOT touch Runner B's live tool!
  regA.disposeAll();
  assert.equal(toolsSvc._active.has('handoff_to_chief'), true, 'draining old runner must not dispose new runner live tool');
  assert.equal(await toolsSvc._active.get('handoff_to_chief').execute({}), 'from-B');

  // Runner B disposes cleanly on shutdown
  regB.disposeAll();
  assert.equal(toolsSvc._active.has('handoff_to_chief'), false);
  assert.equal(getSharedHubToolsForService(toolsSvc).size, 0);

  // 2. Legacy pre-0.2.140 transition (tool already in toolsSvc without WeakMap entry) on DSH 0.3+/0.4+ (getAll(agent) only):
  //    hasRegisteredToolInService detects via toolsSvc.getAll(agent) and skips duplicate register without throwing!
  const legacySvc = makeDsh04ToolsSvc();
  legacySvc.register({ name: 'handoff_to_chief', execute: async () => 'legacy' });
  assert.equal(hasRegisteredToolInService(legacySvc, 'handoff_to_chief', fakeAgent), true);
  assert.equal(hasRegisteredToolInService(legacySvc, 'unknown_tool', fakeAgent), false);
  assert.doesNotThrow(() => {
    regB.register(legacySvc, 'sess-legacy', [makeSpec('B2'), { name: 'read_chief_handoff_result', execute: async () => 'r' }], false, fakeAgent);
  });
  assert.equal(legacySvc._active.has('read_chief_handoff_result'), true);
  regB.disposeAll();

  // 3. End-to-end two createCordisRunner instances reusing the SAME live Cordis agent across hot-update
  const liveToolsSvc = makeDsh04ToolsSvc();
  const dshSid = toDshSessionId('s_stackchan_live');
  const listeners = new Map();
  const emitEvent = (ev, payload) => {
    for (const fn of [...(listeners.get(ev) || [])]) fn(payload);
  };
  let pendingIdle = Promise.resolve();
  const liveAgent = {
    id: dshSid,
    session: { id: dshSid },
    ctx: { get: (k) => (k === 'tools' ? liveToolsSvc : undefined), tools: liveToolsSvc },
    send() {
      pendingIdle = (async () => {
        const out = await liveToolsSvc._active.get('handoff_to_chief').execute({});
        emitEvent('agent/assistant-stream', { agent: liveAgent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: out } } });
      })();
    },
    async whenIdle() { await pendingIdle; },
  };
  const sharedCtx = {
    agents: { get: (id) => (id === dshSid ? liveAgent : undefined) },
    sessions: { get: () => null },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => { listeners.get(ev)?.delete(fn); };
    },
    get: () => undefined,
  };
  const runner1 = createCordisRunner(sharedCtx);
  const runner2 = createCordisRunner(sharedCtx);
  try {
    let out1 = '';
    await runner1.runTurn({
      sessionId: 's_stackchan_live', turnId: 't1', prompt: 'hi', workspaceDir: os.tmpdir(),
      signal: new AbortController().signal,
      onDelta: (d) => { out1 += d; },
      hubTools: [makeSpec('runner1')],
    });
    assert.equal(out1, 'from-runner1');

    // Hot-updated runner2 runs next turn on the SAME liveAgent without throwing "already registered in this scope"
    let out2 = '';
    await runner2.runTurn({
      sessionId: 's_stackchan_live', turnId: 't2', prompt: 'hi again', workspaceDir: os.tmpdir(),
      signal: new AbortController().signal,
      onDelta: (d) => { out2 += d; },
      hubTools: [makeSpec('runner2')],
    });
    assert.equal(out2, 'from-runner2');

    // Old draining runner1 disposes after runner2 took over -> runner2 continues working!
    await runner1.dispose();
    let out3 = '';
    await runner2.runTurn({
      sessionId: 's_stackchan_live', turnId: 't3', prompt: 'after old dispose', workspaceDir: os.tmpdir(),
      signal: new AbortController().signal,
      onDelta: (d) => { out3 += d; },
      hubTools: [makeSpec('runner2')],
    });
    assert.equal(out3, 'from-runner2');
  } finally {
    await runner1.dispose().catch(() => {});
    await runner2.dispose().catch(() => {});
  }
});



