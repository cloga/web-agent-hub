import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { buildDshPluginRelease } from '../scripts/build-release.mjs';
import { startRuntime, toDshSessionId, WebAgentHubBridge } from '../src/runtime.mjs';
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

function createDrainFixture(t, { legacyShell = false } = {}) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-drain-handles-'));
  const ctx = createTrackingCtx();
  const emit = (name, ...args) => {
    for (const fn of ctx.listeners.get(name) || []) fn(...args);
  };
  const live = new Map();
  const submitted = new Map();
  ctx.agents = {
    get: (id) => live.get(id)?.agent,
    async create({ sessionId: id, setup }) {
      let idle;
      const tools = new Map();
      const agent = {
        id, session: { id },
        ctx: { tools: {
          get: (name) => tools.get(name),
          register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name); },
        } },
        followup() {
          idle = Promise.withResolvers();
          submitted.get(id).resolve(handle);
        },
        whenIdle: () => idle.promise,
      };
      const handle = {
        agent, disposals: 0,
        finish(text) {
          if (!idle) return;
          if (text) emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } });
          const reason = text ? { kind: 'completed' } : { kind: 'aborted', reason: { kind: 'disposed' } };
          emit('session/event', agent.session, { type: 'turn/end', data: { reason } });
          idle.resolve();
          idle = null;
        },
        async dispose() {
          this.disposals++;
          this.finish();
          live.delete(id);
          emit('agent/disposed', { agent });
        },
      };
      await setup?.(agent.ctx, agent);
      live.set(id, handle);
      return handle;
    },
  };
  // Exercise the real runtime, runner and bridge drain callback without a network connection.
  t.mock.method(WebAgentHubBridge.prototype, 'start', async () => {});
  const start = legacyShell ? (context, { sharedHandles, ...opts }) => {
    const runtime = startRuntime(context, opts);
    return { ...runtime, stop: () => runtime.stop() };
  } : startRuntime;
  const updater = new DshHotUpdater({
    ctx, runtimeDir, logger: ctx.logger, shellVersion: '1.0.0', autoUpdate: false, byTurnDrain: true,
    startBaselineRuntime: start, importModule: async () => ({ startRuntime: start }),
    buildRuntimeOptions: () => ({ env: {}, preventSleep: false }),
  });
  updater.start();
  t.after(async () => {
    await updater.stop();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });
  async function begin(sessionId, turnId) {
    const { runner, bridge, version } = updater.currentRuntime;
    const sent = Promise.withResolvers();
    submitted.set(toDshSessionId(sessionId), sent);
    bridge.activeSessionTurns.set(sessionId, { sessionId, turnId });
    let reply = '';
    const result = runner.runTurn({
      sessionId, turnId, prompt: 'test', isVoiceTurn: sessionId === 'S_voice', signal: new AbortController().signal,
      hubTools: [{ name: 'probe', execute: async () => version }],
      onDelta: (text) => { reply += text; },
    }).then(() => reply).finally(() => {
      bridge.activeSessionTurns.delete(sessionId);
      bridge._checkDrainComplete();
    });
    return { handle: await Promise.race([sent.promise, result]), result };
  }
  async function swap() {
    updater.pendingUpdate = {
      version: '2.0.0', sha256: 'b'.repeat(64), releaseDir: runtimeDir,
      entryRel: 'runtime.mjs', entryPath: path.join(runtimeDir, 'runtime.mjs'),
    };
    return updater.applyPendingUpdate();
  }
  return { ctx, updater, begin, swap, emit, live };
}

test('DshHotUpdater: draining a work order cannot dispose the in-flight voice agent on the successor', async (t) => {
  const { ctx, updater, begin, swap, emit, live } = createDrainFixture(t);
  const v1 = updater.currentRuntime;
  const warm = await begin('S_voice', 'warm');
  warm.handle.finish('ready');
  assert.equal(await warm.result, 'ready');
  const work = await begin('S_wo', 'slow');
  assert.equal((await swap()).drained, true);
  assert.deepEqual([...updater.drainingSessions], ['S_wo']);
  const voice = await begin('S_voice', 'reply');
  assert.equal(voice.handle, warm.handle);
  const { agent } = voice.handle;
  emit('agent/disposed', { agent: { id: agent.id } }); // Late event for a different agent with the same id.
  work.handle.finish('done');
  await work.result;
  assert.equal(v1.bridge.stopped, true);
  assert.equal(ctx.listeners.get('agent/disposed').size, 1);
  assert.equal(await agent.ctx.tools.get('probe').execute({}), '2.0.0');
  voice.handle.finish('v2 reply');
  assert.equal(await voice.result, 'v2 reply');
  assert.equal(voice.handle.disposals, 0);
  assert.equal(updater.sharedHandles.get(agent.id), voice.handle);
  await updater.stop();
  assert.equal(voice.handle.disposals, 1);
  assert.equal(work.handle.disposals, 1);
  assert.equal(agent.ctx.tools.get('probe'), undefined);
  assert.equal(ctx.totalListeners(), 0);
  assert.equal(updater.sharedHandles.size, 0);
  assert.equal(live.size, 0);
});

test('DshHotUpdater: rollback hands off handles and shutdown reclaims both current and draining agents once', async (t) => {
  const { ctx, updater, begin, swap, live } = createDrainFixture(t);
  const work = await begin('S_wo', 'slow');
  assert.equal((await swap()).drained, true);
  const warm = await begin('S_voice', 'before-rollback');
  warm.handle.finish('ready');
  await warm.result;
  await updater._rollbackBrokenRelease({ sha256: updater.activeSha256, version: '2.0.0', reason: 'fixture' });
  assert.equal(updater.activeSource, 'baseline');
  assert.equal(warm.handle.disposals, 0);
  const next = await begin('S_voice', 'after-rollback');
  assert.equal(next.handle, warm.handle);
  next.handle.finish('restored');
  assert.equal(await next.result, 'restored');
  const aborted = assert.rejects(work.result, /DSH turn aborted: disposed/);
  await updater.stop();
  await aborted;
  assert.equal(work.handle.disposals, 1);
  assert.equal(warm.handle.disposals, 1);
  assert.equal(live.size, 0);
  assert.equal(ctx.totalListeners(), 0);
});

test('DshHotUpdater: downloaded runtimes also share handles on a shell with only the session map', async (t) => {
  const { updater, begin, swap, live } = createDrainFixture(t, { legacyShell: true });
  const work = await begin('S_wo', 'slow');
  assert.equal((await swap()).drained, true);
  work.handle.finish('done');
  await work.result;
  assert.equal(work.handle.disposals, 0);
  const next = await begin('S_wo', 'again');
  assert.equal(next.handle, work.handle);
  next.handle.finish('reused');
  await next.result;
  await updater.stop();
  assert.equal(work.handle.disposals, 1);
  assert.equal(live.size, 0);
});

test('DshHotUpdater: shutdown joins a timed-out drainer still waiting for a pending create', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ctx, updater, begin, swap, live } = createDrainFixture(t);
  const created = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = ctx.agents.create;
  ctx.agents.create = async (opts) => {
    const handle = await create(opts);
    created.resolve(handle);
    await release.promise;
    return handle;
  };
  const turn = begin('S_pending', 'opening');
  const handle = await created.promise;
  updater.drainTimeoutMs = 50;
  assert.equal((await swap()).drained, true);
  t.mock.timers.tick(50);
  assert.equal(updater.drainingRuntimes.size, 0);
  const stopped = updater.stop();
  release.resolve();
  await stopped;
  assert.equal(handle.disposals, 1);
  assert.equal(live.size, 0);
  await assert.rejects(turn, /stopped/);
  assert.equal(ctx.totalListeners(), 0);
});

test('DshHotUpdater: a failed rollback with no successor releases idle agents', async (t) => {
  const { updater, begin, swap, live } = createDrainFixture(t);
  const warm = await begin('S_voice', 'warm');
  warm.handle.finish('ready');
  await warm.result;
  assert.equal((await swap()).updated, true);
  assert.equal(warm.handle.disposals, 0);
  updater.startBaselineRuntime = () => { throw new Error('no baseline'); };
  await assert.rejects(updater._rollbackBrokenRelease({ sha256: updater.activeSha256, version: '2.0.0', reason: 'fixture' }), /no baseline/);
  assert.equal(warm.handle.disposals, 1);
  assert.equal(live.size, 0);
  assert.equal(updater.sharedHandles.size, 0);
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

test('createHubToolRegistry + createCordisRunner: Cordis v4 traceable Proxy WeakMap handoff, readonly restrict, and DSH 0.4 getRegistration/getAll dedupe (#1248)', async () => {
  const { createHubToolRegistry, getSharedHubToolsForService, hasRegisteredToolInService, resolveSharedToolsScopeKey } = await import('../src/hubToolRegistry.mjs');
  const { createCordisRunner, toDshSessionId } = await import('../src/runtime.mjs');
  const CORDIS_ORIGINAL = Symbol.for('cordis.original');

  // Cordis v4 faithful traceable Proxy factory: EVERY ctx.get('tools') / ctx.tools read allocates a BRAND-NEW Proxy instance!
  const makeDsh04ToolsRuntime = ({ ptcRoot = false } = {}) => {
    const active = new Map();
    const inherited = new Map([['view', { name: 'view' }]]);
    const events = [];
    const baseSvc = {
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
      getRegistration(name, scope) {
        if (!scope) return undefined;
        return active.get(name);
      },
      get(name, scope) {
        if (ptcRoot) return name === 'run_code' ? { name: 'run_code' } : undefined;
        if (!scope) return inherited.get(name);
        return active.get(name) || inherited.get(name);
      },
      getAll(agent) {
        if (!agent) throw new Error('agent required');
        if (ptcRoot) return [{ name: 'run_code' }];
        return [...inherited.values(), ...active.values()].map((d) => ({ name: d.name }));
      },
      restrict({ allow } = {}) {
        for (const name of (allow || [])) {
          if (!inherited.has(name)) throw new Error(`tools.restrict() names unknown inherited tool "${name}"`);
        }
        return () => {};
      },
      guard() { return () => {}; },
    };
    const wrapProxy = (scopeCtx) => new Proxy(baseSvc, {
      get(target, prop, receiver) {
        if (prop === CORDIS_ORIGINAL) return target;
        if (prop === 'ctx') return scopeCtx;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    return { active, events, baseSvc, wrapProxy };
  };

  // 1. Fresh Cordis Proxy per read: same-runner zero churn, cross-runtime handoff, and draining old runner safety
  const rt1 = makeDsh04ToolsRuntime();
  const agentCtx1 = {
    get(k) { return k === 'tools' ? rt1.wrapProxy(agentCtx1) : undefined; },
    get tools() { return rt1.wrapProxy(agentCtx1); },
  };
  const p1 = agentCtx1.get('tools');
  const p2 = agentCtx1.get('tools');
  assert.notEqual(p1, p2, 'Cordis v4 traceable proxy must allocate a fresh Proxy on every read');
  assert.equal(resolveSharedToolsScopeKey(p1), agentCtx1);
  assert.equal(resolveSharedToolsScopeKey(p2), agentCtx1);

  const fakeAgent = { id: 'hub-live-1', ctx: agentCtx1 };
  const regA = createHubToolRegistry({
    activeByDshSession: new Map(),
    isReadonlyDiagnosticTool: () => false,
    isRestrictedToolMode: () => false,
    isDshReadonlyTool: () => true,
    formatHubToolError: (e) => String(e),
  });
  const regB = createHubToolRegistry({
    activeByDshSession: new Map(),
    isReadonlyDiagnosticTool: () => false,
    isRestrictedToolMode: () => false,
    isDshReadonlyTool: () => true,
    formatHubToolError: (e) => String(e),
  });

  const makeSpec = (ver) => ({ name: 'handoff_to_chief', execute: async () => `from-${ver}` });
  regA.register(agentCtx1.get('tools'), 'sess-1', [makeSpec('A')], false, fakeAgent, agentCtx1);
  // Second turn on SAME runner with a FRESH Proxy must NOT churn (dispose+re-register)
  regA.register(agentCtx1.get('tools'), 'sess-1', [makeSpec('A')], false, fakeAgent, agentCtx1);
  assert.deepEqual(rt1.events, ['register:handoff_to_chief']);
  assert.equal(getSharedHubToolsForService(agentCtx1.get('tools'), fakeAgent).has('handoff_to_chief'), true);

  // Hot-swap to Runner B with a FRESH Proxy -> reclaims Runner A's disposer cleanly & registers Runner B!
  regB.register(agentCtx1.get('tools'), 'sess-1', [makeSpec('B')], false, fakeAgent, agentCtx1);
  assert.equal(await rt1.active.get('handoff_to_chief').execute({}), 'from-B');
  assert.deepEqual(rt1.events, ['register:handoff_to_chief', 'dispose:handoff_to_chief', 'register:handoff_to_chief']);

  // Draining Runner A later calls disposeAll() -> MUST NOT touch Runner B's live tool!
  regA.disposeAll();
  assert.equal(rt1.active.has('handoff_to_chief'), true);
  assert.equal(await rt1.active.get('handoff_to_chief').execute({}), 'from-B');

  // agent/disposed cleanup finds and clears shared map via stable scopeKey even across fresh Proxy
  regB.disposeSession('sess-1', { agent: fakeAgent, disposeTracked: false });
  assert.equal(getSharedHubToolsForService(agentCtx1.get('tools'), fakeAgent).size, 0);

  // 2. DSH 0.4 PTC-root legacy transition: BOTH get(name, agent) and getAll(agent) return only run_code,
  //    so getRegistration(name, agent) MUST detect the pre-existing tool and skip duplicate registration cleanly!
  const rtPtc = makeDsh04ToolsRuntime({ ptcRoot: true });
  const ptcCtx = { get: (k) => (k === 'tools' ? rtPtc.wrapProxy(ptcCtx) : undefined) };
  const ptcAgent = { id: 'hub-ptc', ctx: ptcCtx };
  rtPtc.baseSvc.register({ name: 'handoff_to_chief', execute: async () => 'legacy-ptc' });
  assert.equal(hasRegisteredToolInService(ptcCtx.get('tools'), 'handoff_to_chief', ptcAgent), true);
  assert.equal(hasRegisteredToolInService(ptcCtx.get('tools'), 'unknown_tool', ptcAgent), false);
  assert.doesNotThrow(() => {
    regB.register(ptcCtx.get('tools'), 'sess-ptc', [makeSpec('B-ptc'), { name: 'read_chief_handoff_result', execute: async () => 'r' }], false, ptcAgent, ptcCtx);
  });
  assert.equal(rtPtc.active.has('read_chief_handoff_result'), true);
  regB.disposeAll();

  // 3. End-to-end two createCordisRunner instances reusing SAME live Cordis agent across fresh Proxies,
  //    including restricted readonly turn (restrict({ allow }) must succeed!) AND setup(agentCtx, agent) preset dedupe!
  const rtLive = makeDsh04ToolsRuntime();
  const dshSid = toDshSessionId('s_stackchan_live');
  const liveAgentCtx = {
    get(k) { return k === 'tools' ? rtLive.wrapProxy(liveAgentCtx) : undefined; },
    get tools() { return rtLive.wrapProxy(liveAgentCtx); },
  };
  const listeners = new Map();
  const emitEvent = (ev, payload) => {
    for (const fn of [...(listeners.get(ev) || [])]) fn(payload);
  };
  let pendingIdle = Promise.resolve();
  const liveAgent = {
    id: dshSid,
    session: { id: dshSid },
    ctx: liveAgentCtx,
    send() {
      pendingIdle = (async () => {
        const out = await rtLive.active.get('handoff_to_chief').execute({});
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

    // Hot-updated runner2 runs readonly turn on SAME liveAgent with fresh Proxies ->
    // reclaims runner1's tool, populates ownHubNames so restrict({ allow }) passes, and executes runner2 BEFORE runner1 disposes!
    let out2 = '';
    await runner2.runTurn({
      sessionId: 's_stackchan_live', turnId: 't2', prompt: 'hi readonly', workspaceDir: os.tmpdir(),
      executionMode: 'readonly',
      signal: new AbortController().signal,
      onDelta: (d) => { out2 += d; },
      hubTools: [makeSpec('runner2')],
    });
    assert.equal(out2, 'from-runner2');

    // Old draining runner1 disposes -> runner2's tool stays intact!
    await runner1.dispose();
    let out3 = '';
    await runner2.runTurn({
      sessionId: 's_stackchan_live', turnId: 't3', prompt: 'after old dispose', workspaceDir: os.tmpdir(),
      executionMode: 'readonly',
      signal: new AbortController().signal,
      onDelta: (d) => { out3 += d; },
      hubTools: [makeSpec('runner2')],
    });
    assert.equal(out3, 'from-runner2');
  } finally {
    await runner1.dispose().catch(() => {});
    await runner2.dispose().catch(() => {});
  }

  // 4. setup(agentCtx, agent) forwards agent so preset-mounted same-name tool in agent scope is deduped via getRegistration(name, agent)
  const rtCreate = makeDsh04ToolsRuntime({ ptcRoot: true });
  const createDshSid = toDshSessionId('s_preset_conflict');
  const createAgentCtx = {
    get(k) { return k === 'tools' ? rtCreate.wrapProxy(createAgentCtx) : undefined; },
    get tools() { return rtCreate.wrapProxy(createAgentCtx); },
  };
  let createPending = Promise.resolve();
  const createListeners = new Map();
  const createdAgent = {
    id: createDshSid,
    session: { id: createDshSid },
    ctx: createAgentCtx,
    send() {
      createPending = (async () => {
        for (const fn of [...(createListeners.get('agent/assistant-stream') || [])]) {
          fn({ agent: createdAgent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'ok-preset' } } });
        }
      })();
    },
    async whenIdle() { await createPending; },
  };
  const createCtx = {
    agents: {
      get: () => undefined,
      async create(opts) {
        if (typeof opts.setup === 'function') await opts.setup(createAgentCtx, createdAgent);
        return { agent: createdAgent, async dispose() {} };
      },
    },
    agentPresets: {
      defaultId: 'default',
      async mount(agentCtx) {
        agentCtx.get('tools').register({ name: 'handoff_to_chief', execute: async () => 'preset-tool' });
      },
    },
    sessions: { get: () => null },
    on: (ev, fn) => {
      if (!createListeners.has(ev)) createListeners.set(ev, new Set());
      createListeners.get(ev).add(fn);
      return () => { createListeners.get(ev)?.delete(fn); };
    },
    get: (k) => (k === 'agentPresets' ? createCtx.agentPresets : undefined),
  };
  const runnerPreset = createCordisRunner(createCtx);
  try {
    let outPreset = '';
    await runnerPreset.runTurn({
      sessionId: 's_preset_conflict', turnId: 't_preset', prompt: 'hi', workspaceDir: os.tmpdir(),
      signal: new AbortController().signal,
      onDelta: (d) => { outPreset += d; },
      hubTools: [makeSpec('preset-conflict')],
    });
    assert.equal(outPreset, 'ok-preset');
  } finally {
    await runnerPreset.dispose().catch(() => {});
  }
});

test('DshHotUpdater enforces Ed25519 signature, monotonic seq anti-rollback, ETag/304, and deferred retry without ETag poisoning (#1293)', async () => {
  const { generateEd25519Keypair, signManifestBytes } = await import('../../shared/releaseSignature.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hot-signed-'));
  const ctx = createTrackingCtx();
  const kp = generateEd25519Keypair();
  let baselineBusy = true;
  const startBaselineRuntime = (_c, opts) => ({
    version: opts.version,
    isBusy: () => baselineBusy,
    getBusyDiagnostics: () => ({ activeTurns: baselineBusy ? 1 : 0 }),
    async stop() {},
  });
  const mkRel = (version, seq, etag) => {
    const built = makeSignedRelease({
      version,
      minShellVersion: '0.2.24',
      entryCode: `export const RUNTIME_VERSION = ${JSON.stringify(version)}; export function startRuntime() { return { version: ${JSON.stringify(version)}, isBusy: () => false, getBusyDiagnostics: () => ({ activeTurns: 0 }), async stop() {} }; }`,
    });
    const manifest = { ...built.manifest, seq };
    const raw = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { manifest, raw, sig: signManifestBytes(raw, kp.privateKeyPem).sigText, gzBuf: built.gzBuf, etag };
  };
  const r1 = mkRel('0.2.25', 100, '"dsh-100"');
  const rOld = mkRel('0.2.24', 90, '"dsh-90"');
  let active = r1;
  let badSig = false;
  let sigHits = 0;

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: '0.2.24',
    startBaselineRuntime,
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpDir,
    autoUpdate: true,
    byTurnDrain: false,
    releasePublicKeys: [kp.publicKeyBase64],
    pruneDelayMs: 0,
    initialCheckDelayMs: 0,
    checkIntervalMs: 60000,
    idlePollIntervalMs: 60000,
    fetchImpl: async (url, init = {}) => {
      const p = new URL(String(url)).pathname;
      if (p.endsWith('/manifest.json')) {
        if (init.headers?.['If-None-Match'] === active.etag) {
          return { ok: false, status: 304, headers: { get: (k) => (k.toLowerCase() === 'etag' ? active.etag : null) } };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'etag' ? active.etag : null) },
          arrayBuffer: async () => active.raw,
        };
      }
      if (p.endsWith('/manifest.sig')) {
        sigHits += 1;
        return { ok: true, status: 200, text: async () => (badSig ? 'invalid' : active.sig) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => active.gzBuf };
    },
  });

  try {
    updater.start();
    // 1. Invalid signature rejected fail-closed
    badSig = true;
    const resBad = await updater.checkForUpdate();
    assert.equal(resBad.updated, false);
    assert.equal(resBad.reason, 'signature-invalid');

    // 2. Busy deferral must NOT poison manifestEtag; once idle, subsequent check applies cleanly
    badSig = false;
    const resBusy = await updater.checkForUpdate();
    assert.equal(resBusy.deferred, true);
    assert.equal(updater.manifestEtag, '');
    baselineBusy = false;
    const resApplied = await updater.checkForUpdate();
    assert.equal(resApplied.updated, true);
    assert.equal(updater.acceptedSeq, 100);
    assert.equal(updater.updateStatus.signatureStatus, 'verified');

    // 3. Conditional ETag returns 304 without refetching manifest.sig
    const sigBefore = sigHits;
    const res304 = await updater.checkForUpdate();
    assert.equal(res304.notModified, true);
    assert.equal(sigHits, sigBefore);

    // 4. Lower seq with valid signature is blocked as rollback-detected
    active = rOld;
    const resRb = await updater.checkForUpdate();
    assert.equal(resRb.updated, false);
    assert.equal(resRb.reason, 'rollback-detected');
  } finally {
    await updater.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DshHotUpdater: boot crash restores previousAcceptedSeq and cross-zlib baseline uncompressedSha256 does not trigger false rollback (#1293)', async () => {
  // 1. Cached release boot failure restores acceptedSeq/currentSeq/current.json from previousAcceptedSeq
  const tmpBoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-boot-seq-'));
  const brokenDir = path.join(tmpBoot, 'releases', 'v0.2.26-broken');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'entry.mjs'), 'export function startRuntime() { throw new Error("boot boom"); }\n');
  fs.writeFileSync(path.join(tmpBoot, 'current.json'), JSON.stringify({
    version: '0.2.26',
    sha256: 'b'.repeat(64),
    seq: 200,
    acceptedSeq: 200,
    previousVersion: '0.2.25',
    previousSha256: 'a'.repeat(64),
    previousSeq: 100,
    previousAcceptedSeq: 100,
    activeReleaseDir: brokenDir,
    entry: 'entry.mjs',
  }));
  const updaterBoot = new DshHotUpdater({
    ctx: createTrackingCtx(),
    shellVersion: '0.2.24',
    startBaselineRuntime: () => ({ version: '0.2.24', isBusy: () => false, async stop() {} }),
    hubUrl: '',
    runtimeDir: tmpBoot,
    autoUpdate: false,
  });
  try {
    updaterBoot.start();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(updaterBoot.acceptedSeq, 100);
    assert.equal(updaterBoot.updateStatus.currentSeq, 100);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpBoot, 'current.json'), 'utf8'));
    assert.equal(persisted.acceptedSeq, 100);
    assert.ok(persisted.failedShas.includes('b'.repeat(64)));
  } finally {
    await updaterBoot.stop().catch(() => {});
    fs.rmSync(tmpBoot, { recursive: true, force: true });
  }

  // 2. Cross-zlib baseline match via uncompressedSha256 stays up-to-date across repeated non-304 polls
  const tmpZlib = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zlib-seq-'));
  const manifest = {
    format: DSH_PLUGIN_MANIFEST_FORMAT,
    version: '0.2.24',
    minShellVersion: '0.2.24',
    seq: 100,
    sha256: '2'.repeat(64), // differs from baseline gzip sha256
    uncompressedSha256: '9'.repeat(64), // matches baseline uncompressedSha256
    bundlePath: '/releases/dsh-plugin/bundle.bin',
  };
  const updaterZlib = new DshHotUpdater({
    ctx: createTrackingCtx(),
    shellVersion: '0.2.24',
    startBaselineRuntime: () => ({ version: '0.2.24', isBusy: () => false, async stop() {} }),
    hubUrl: 'https://hub.example.com',
    runtimeDir: tmpZlib,
    baselineBundle: { sha256: '1'.repeat(64), uncompressedSha256: '9'.repeat(64) },
    autoUpdate: true,
    initialCheckDelayMs: 0,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(manifest) }),
  });
  try {
    updaterZlib.start();
    const p1 = await updaterZlib.checkForUpdate({ force: true });
    assert.equal(p1.reason, 'up-to-date');
    assert.equal(updaterZlib.acceptedSeq, 100);
    const p2 = await updaterZlib.checkForUpdate({ force: true });
    assert.equal(p2.reason, 'up-to-date', 'repeated poll on cross-zlib baseline must not false-trigger rollback-detected');
  } finally {
    await updaterZlib.stop().catch(() => {});
    fs.rmSync(tmpZlib, { recursive: true, force: true });
  }
});



