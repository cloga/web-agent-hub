import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildHubFirmwareManifestUrl, createFirmwareCache, DEFAULT_FIRMWARE_MANIFEST_URL } from '../src/firmwareCache.mjs';
import { loadConfigFromEnv } from '../src/index.mjs';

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

test('Hub-first primary URL sends X-Hub-Host-Token only to Hub origin and skips fallback on success', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-hub-first-'));
  const hubUrl = 'https://hub.example.test///';
  const hubManifestUrl = buildHubFirmwareManifestUrl(hubUrl);
  assert.equal(hubManifestUrl, 'https://hub.example.test/api/devices/firmware/manifest');
  assert.equal(buildHubFirmwareManifestUrl(''), '');
  assert.equal(buildHubFirmwareManifestUrl('ftp://hub.example.test'), '');

  const requests = [];
  const cache = createFirmwareCache({
    cacheDir,
    manifestUrl: hubManifestUrl,
    fallbackManifestUrls: [DEFAULT_FIRMWARE_MANIFEST_URL],
    hubUrl,
    hubHostToken: 'host-secret-token',
    logger,
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, headers: init.headers || null });
      if (url === hubManifestUrl) return { ok: true, json: async () => manifest };
      if (url === 'https://hub.example.test/api/devices/firmware/app.bin') return { ok: true, arrayBuffer: async () => bin };
      assert.fail(`unexpected URL requested: ${url}`);
    },
  });
  try {
    const res = await cache.refresh();
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.manifestUrl, hubManifestUrl);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], {
      url: hubManifestUrl,
      headers: { 'X-Hub-Host-Token': 'host-secret-token' },
    });
    assert.deepEqual(requests[1], {
      url: 'https://hub.example.test/api/devices/firmware/app.bin',
      headers: { 'X-Hub-Host-Token': 'host-secret-token' },
    });
    assert.equal(cache.getCachedFirmware().sha256, manifest.sha256);
  } finally {
    cache.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('Hub primary 502 or timeout falls back to GitHub Release without leaking X-Hub-Host-Token and avoids thrashing on restart', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-hub-fallback-'));
  const hubUrl = 'https://hub.example.test';
  const hubManifestUrl = buildHubFirmwareManifestUrl(hubUrl);
  const ghManifestUrl = DEFAULT_FIRMWARE_MANIFEST_URL;
  const ghBinUrl = new URL(manifest.appFile, ghManifestUrl).toString();
  const requests = [];
  const warnings = [];
  let hubMode = '502';

  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, headers: init.headers || null });
    if (url === hubManifestUrl) {
      if (hubMode === '502') return { ok: false, status: 502 };
      if (init.signal?.aborted) return Promise.reject(init.signal.reason);
      return new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error('mock timeout keepalive expired')), 5_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(init.signal.reason);
        }, { once: true });
      });
    }
    if (url === ghManifestUrl) return { ok: true, json: async () => manifest };
    if (url === ghBinUrl) return { ok: true, arrayBuffer: async () => bin };
    assert.fail(`unexpected URL requested: ${url}`);
  };

  const cache = createFirmwareCache({
    cacheDir,
    manifestUrl: hubManifestUrl,
    fallbackManifestUrls: [ghManifestUrl, ghManifestUrl, ''],
    hubUrl,
    hubHostToken: 'host-secret-token',
    timeoutMs: 30,
    logger: { log() {}, warn: (msg) => warnings.push(msg) },
    fetchImpl,
  });
  try {
    const res502 = await cache.refresh();
    assert.equal(res502.ok, true);
    assert.equal(res502.manifestUrl, ghManifestUrl);
    assert.equal(warnings.length, 1);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0].headers, { 'X-Hub-Host-Token': 'host-secret-token' });
    assert.equal(requests[1].url, ghManifestUrl);
    assert.equal(requests[1].headers, null, 'must never leak host token to GitHub manifest URL');
    assert.equal(requests[2].url, ghBinUrl);
    assert.equal(requests[2].headers, null, 'must never leak host token to GitHub binary URL');

    // Persisted manifestUrl from fallback must be considered fresh on restart
    const restarted = createFirmwareCache({
      cacheDir,
      manifestUrl: hubManifestUrl,
      fallbackManifestUrls: [ghManifestUrl],
      hubUrl,
      hubHostToken: 'host-secret-token',
      logger,
      fetchImpl: async () => { assert.fail('fresh fallback cache must not re-fetch on restart'); },
    });
    restarted.start();
    assert.equal(restarted.getCachedFirmware().sha256, manifest.sha256);
    restarted.stop();

    // Timeout on Hub primary also falls back cleanly and verifies upToDate without leaking token
    hubMode = 'timeout';
    requests.length = 0;
    const resTimeout = await cache.refresh();
    assert.equal(resTimeout.ok, true);
    assert.equal(resTimeout.upToDate, true);
    assert.equal(resTimeout.manifestUrl, ghManifestUrl);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].headers, { 'X-Hub-Host-Token': 'host-secret-token' });
    assert.equal(requests[1].url, ghManifestUrl);
    assert.equal(requests[1].headers, null, 'must never leak host token on timeout fallback');
  } finally {
    cache.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('cross-origin 302 redirect from Hub to external CDN strips X-Hub-Host-Token and rejects disallowed redirect schemes', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-redirect-'));
  const hubUrl = 'https://hub.example.test';
  const hubManifestUrl = buildHubFirmwareManifestUrl(hubUrl);
  const hubBinUrl = 'https://hub.example.test/api/devices/firmware/app.bin';
  const cdnBinUrl = 'https://cdn.example.net/stackchan-app.bin';
  const requests = [];
  let redirectBodyCancelled = 0;

  const cache = createFirmwareCache({
    cacheDir,
    manifestUrl: hubManifestUrl,
    hubUrl,
    hubHostToken: 'host-secret-token',
    logger,
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, redirect: init.redirect, headers: init.headers || null });
      if (url === hubManifestUrl) return { ok: true, status: 200, json: async () => manifest };
      if (url === hubBinUrl) {
        return {
          ok: false,
          status: 302,
          headers: new Headers({ Location: cdnBinUrl }),
          body: { cancel: async () => { redirectBodyCancelled += 1; } },
        };
      }
      if (url === cdnBinUrl) return { ok: true, status: 200, arrayBuffer: async () => bin };
      assert.fail(`unexpected URL requested: ${url}`);
    },
  });
  try {
    const res = await cache.refresh();
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(redirectBodyCancelled, 1, 'redirect response body must be cancelled before following');
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0], {
      url: hubManifestUrl,
      redirect: 'manual',
      headers: { 'X-Hub-Host-Token': 'host-secret-token' },
    });
    assert.deepEqual(requests[1], {
      url: hubBinUrl,
      redirect: 'manual',
      headers: { 'X-Hub-Host-Token': 'host-secret-token' },
    });
    assert.deepEqual(requests[2], {
      url: cdnBinUrl,
      redirect: 'manual',
      headers: null,
    });
    assert.equal(cache.getCachedFirmware().sha256, manifest.sha256);

    const badCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-cache-bad-redirect-'));
    try {
      const badCache = createFirmwareCache({
        cacheDir: badCacheDir,
        manifestUrl: hubManifestUrl,
        hubUrl,
        hubHostToken: 'host-secret-token',
        logger,
        fetchImpl: async (url) => {
          if (url === hubManifestUrl) {
            return { ok: false, status: 302, headers: new Headers({ Location: 'file:///etc/passwd' }) };
          }
          assert.fail(`must not follow disallowed redirect URL: ${url}`);
        },
      });
      const badRes = await badCache.refresh();
      assert.equal(badRes.ok, false);
      assert.match(badRes.error, /Disallowed firmware redirect URL/);
      badCache.stop();
    } finally {
      fs.rmSync(badCacheDir, { recursive: true, force: true });
    }
  } finally {
    cache.stop();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('loadConfigFromEnv selects Hub firmware proxy with GitHub fallback, respects overrides, and falls back without Hub creds', () => {
  const hubDefault = loadConfigFromEnv({
    HUB_URL: 'https://hub.example.test/',
    HUB_HOST_TOKEN: 'secret-token',
  });
  assert.equal(hubDefault.firmwareManifestUrl, 'https://hub.example.test/api/devices/firmware/manifest');
  assert.deepEqual(hubDefault.firmwareFallbackManifestUrls, [DEFAULT_FIRMWARE_MANIFEST_URL]);

  const explicitUrl = loadConfigFromEnv({
    HUB_URL: 'https://hub.example.test',
    HUB_HOST_TOKEN: 'secret-token',
    STACKCHAN_FIRMWARE_MANIFEST_URL: 'https://custom.example.test/manifest.json',
  });
  assert.equal(explicitUrl.firmwareManifestUrl, 'https://custom.example.test/manifest.json');
  assert.deepEqual(explicitUrl.firmwareFallbackManifestUrls, []);

  const disabled = loadConfigFromEnv({
    HUB_URL: 'https://hub.example.test',
    HUB_HOST_TOKEN: 'secret-token',
    STACKCHAN_FIRMWARE_MANIFEST_URL: 'off',
  });
  assert.equal(disabled.firmwareManifestUrl, 'off');
  assert.deepEqual(disabled.firmwareFallbackManifestUrls, []);

  const noToken = loadConfigFromEnv({
    HUB_URL: 'https://hub.example.test',
  });
  assert.equal(noToken.firmwareManifestUrl, DEFAULT_FIRMWARE_MANIFEST_URL);
  assert.deepEqual(noToken.firmwareFallbackManifestUrls, []);

  const noHub = loadConfigFromEnv({});
  assert.equal(noHub.firmwareManifestUrl, DEFAULT_FIRMWARE_MANIFEST_URL);
  assert.deepEqual(noHub.firmwareFallbackManifestUrls, []);
});
