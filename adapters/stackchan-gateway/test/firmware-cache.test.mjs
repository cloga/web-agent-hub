import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFirmwareCache } from '../src/firmwareCache.mjs';

const manifestUrl = 'https://firmware.example.test/manifest.json';
const bin = Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(127, 3)]);
const manifest = { version: '1.2.3', sha256: crypto.createHash('sha256').update(bin).digest('hex'), appFile: 'app.bin' };
const logger = { log() {}, warn() {} };

test('Blue-Green caches coordinate refresh ownership and reuse fresh verified metadata on promotion', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-cutover-'));
  let releaseManifest;
  let calls = 0;
  const gate = new Promise((resolve) => { releaseManifest = resolve; });
  const fetchImpl = async (url) => {
    calls += 1;
    if (url === manifestUrl) {
      await gate;
      return { ok: true, json: async () => manifest };
    }
    return { ok: true, arrayBuffer: async () => bin };
  };
  const blue = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger });
  const green = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger });
  try {
    const refreshing = blue.refresh();
    const competing = await green.refresh();
    assert.equal(competing.reason, 'refresh_locked');
    assert.equal(calls, 1, 'standby must not duplicate the metadata request');
    releaseManifest();
    assert.equal((await refreshing).ok, true);
    assert.equal(calls, 2);

    const promoted = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger });
    promoted.start({ deferInitialRefresh: true });
    assert.equal(promoted.getCachedFirmware().sha256, manifest.sha256);
    assert.equal(calls, 2, 'promotion reuses cache without starting another metadata request');
    promoted.stop();

    const restarted = createFirmwareCache({ cacheDir, manifestUrl, fetchImpl, logger });
    restarted.start();
    assert.equal(calls, 2, 'ordinary restart also reuses recently verified metadata');
    restarted.stop();
  } finally {
    releaseManifest();
    blue.stop();
    green.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('stale promotion defers initial refresh instead of fetching synchronously at cutover', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-defer-'));
  let calls = 0;
  const cache = createFirmwareCache({
    cacheDir,
    manifestUrl,
    retryIntervalMs: 80,
    fetchImpl: async (url) => {
      calls += 1;
      return url === manifestUrl ? { ok: true, json: async () => manifest } : { ok: true, arrayBuffer: async () => bin };
    },
    logger,
  });
  try {
    cache.start({ deferInitialRefresh: true });
    assert.equal(calls, 0, 'cutover promotion must defer initial fetch when cache is empty/stale');
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(calls, 2, 'deferred refresh runs after retry delay');
    assert.equal(cache.getCachedFirmware().version, manifest.version);
  } finally {
    cache.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('metadata timeout covers stalled response body, releases lease, and retirement abort is not a refresh failure', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-timeout-'));
  const warnings = [];
  const stalledFetch = async (_url, { signal }) => ({
    ok: true,
    json: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const cache = createFirmwareCache({
    cacheDir,
    manifestUrl,
    timeoutMs: 30,
    fetchImpl: stalledFetch,
    logger: { warn: (msg) => warnings.push(msg) },
  });
  try {
    const startedAt = Date.now();
    const refreshing = cache.refresh();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const result = await refreshing;
    assert.match(result.error, /timed out after 30ms/);
    assert.ok(Date.now() - startedAt < 1000);
    assert.equal(fs.existsSync(path.join(cacheDir, 'refresh.lock')), false);
    assert.equal(warnings.length, 1);

    const cancelled = cache.refresh();
    await new Promise((resolve) => setTimeout(resolve, 5));
    cache.stop();
    assert.deepEqual(await cancelled, { ok: false, skipped: true, reason: 'stopped' });
    assert.equal(warnings.length, 1, 'normal retirement must not log an intentional abort as refresh failure');
    assert.equal(fs.existsSync(path.join(cacheDir, 'refresh.lock')), false);

    const recovery = createFirmwareCache({
      cacheDir,
      manifestUrl,
      logger,
      fetchImpl: async (url) => (url === manifestUrl ? { ok: true, json: async () => manifest } : { ok: true, arrayBuffer: async () => bin }),
    });
    assert.equal((await recovery.refresh()).ok, true);
  } finally {
    cache.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('a dead refresh owner is recovered locally without allowing concurrent live owners', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-dead-owner-'));
  fs.writeFileSync(path.join(cacheDir, 'refresh.lock'), JSON.stringify({ pid: 2147483647 }));
  try {
    const cache = createFirmwareCache({
      cacheDir,
      manifestUrl,
      logger,
      fetchImpl: async (url) => (url === manifestUrl ? { ok: true, json: async () => manifest } : { ok: true, arrayBuffer: async () => bin }),
    });
    assert.equal((await cache.refresh()).ok, true);
    assert.equal(fs.existsSync(path.join(cacheDir, 'refresh.lock')), false);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('incomplete refresh locks from a crashed writer recover after their short write lease', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-incomplete-'));
  const lockPath = path.join(cacheDir, 'refresh.lock');
  fs.writeFileSync(lockPath, '');
  fs.writeFileSync(`${lockPath}.recovery`, '');
  const stale = new Date(Date.now() - 10_000);
  fs.utimesSync(lockPath, stale, stale);
  fs.utimesSync(`${lockPath}.recovery`, stale, stale);
  try {
    const cache = createFirmwareCache({
      cacheDir,
      manifestUrl,
      logger,
      fetchImpl: async (url) => (url === manifestUrl ? { ok: true, json: async () => manifest } : { ok: true, arrayBuffer: async () => bin }),
    });
    assert.equal((await cache.refresh()).ok, true);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.recovery`), false);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('promotion reloads verified shared bytes refreshed after standby construction and avoids redundant disk reads when unchanged', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-promotion-'));
  let release = manifest;
  let bytes = bin;
  let reader;
  const origReadFileSync = fs.readFileSync;
  try {
    const writer = createFirmwareCache({
      cacheDir,
      manifestUrl,
      logger,
      fetchImpl: async (url) => (url === manifestUrl ? { ok: true, json: async () => release } : { ok: true, arrayBuffer: async () => bytes }),
    });
    assert.equal((await writer.refresh()).ok, true);
    reader = createFirmwareCache({ cacheDir, manifestUrl, logger, fetchImpl: async () => { assert.fail('fresh promotion must not fetch'); } });
    bytes = Buffer.from(bin);
    bytes[1] = 42;
    release = { ...manifest, version: '1.2.4', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    assert.equal((await writer.refresh()).ok, true);
    reader.start({ deferInitialRefresh: true });
    assert.equal(reader.getCachedFirmware().version, release.version);
    assert.equal(reader.getCachedFirmware().sha256, release.sha256);

    // Repeated polls (e.g. 5s heartbeats / /health) must NOT re-read or re-hash the firmware binary
    let binReads = 0;
    const binPath = path.join(cacheDir, 'stackchan-app.bin');
    fs.readFileSync = function spyRead(p, ...args) {
      if (String(p) === binPath) binReads += 1;
      return origReadFileSync.call(fs, p, ...args);
    };
    for (let i = 0; i < 10; i += 1) {
      assert.equal(reader.getCachedFirmware().sha256, release.sha256);
    }
    assert.equal(binReads, 0, 'unchanged stat fingerprint must skip synchronous firmware binary read/SHA-256');
    fs.readFileSync = origReadFileSync;
    assert.deepEqual(fs.readFileSync(reader.getCachedFirmware().filePath), bytes);
  } finally {
    fs.readFileSync = origReadFileSync;
    reader?.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
