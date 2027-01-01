'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, beforeEach } = require('node:test');
const { MemoryStore } = require('../src/lib/store');
const {
  DEFAULT_FIRMWARE_MANIFEST_URL,
  MANIFEST_CACHE_TTL_MS,
  REFRESH_COOLDOWN_MS,
  isSafeFirmwareUrl,
  handleDeviceFirmwareManifest,
  handleDeviceFirmwareBinary,
  _resetFirmwareProxyCacheForTests,
} = require('../src/functions/deviceFirmware');

const HOST_TOKEN = 'test-stackchan-host-token-12345';
const TEST_ENV = Object.freeze({
  HUB_HOST_TOKENS_JSON: JSON.stringify({ 'stackchan-home': HOST_TOKEN }),
});

function makeValidFirmwareBuffer(size = 1024, fillByte = 0x42) {
  const buf = Buffer.alloc(size, fillByte);
  buf[0] = 0xe9; // ESP32 image magic
  return buf;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeRequest({ token = '', url = 'https://hub.example/api/devices/firmware/manifest', query = null } = {}) {
  const headers = {};
  if (token) headers['x-hub-host-token'] = token;
  return { headers, url, ...(query ? { query } : {}) };
}

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'application/json']]),
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

function makeBinaryResponse(buf, { status = 200, contentLength = null } = {}) {
  const headers = new Map([['content-type', 'application/octet-stream']]);
  if (contentLength !== null) headers.set('content-length', String(contentLength));
  else headers.set('content-length', String(buf.length));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    body: { cancel: async () => {} },
  };
}

beforeEach(() => {
  _resetFirmwareProxyCacheForTests();
});

test('returns 401 without valid host token for both manifest and binary endpoints', async () => {
  const store = new MemoryStore();
  let fetchCalled = 0;
  const fetchImpl = async () => {
    fetchCalled += 1;
    throw new Error('fetch should not be called');
  };

  for (const handler of [handleDeviceFirmwareManifest, handleDeviceFirmwareBinary]) {
    const noToken = await handler(makeRequest(), { store, env: TEST_ENV, fetchImpl });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.jsonBody.error, 'Unauthorized');

    const badToken = await handler(makeRequest({ token: 'wrong-token' }), { store, env: TEST_ENV, fetchImpl });
    assert.equal(badToken.status, 401);
    assert.equal(badToken.jsonBody.error, 'Unauthorized');
  }
  assert.equal(fetchCalled, 0);
});

test('fetches, validates, caches manifest, preserves provenance, and aligns with firmwareCache.mjs', async () => {
  const { sanitizeFirmwareManifest } = await import('../../adapters/stackchan-gateway/src/firmwareCache.mjs');
  const store = new MemoryStore();
  const fwBuf = makeValidFirmwareBuffer(2048, 0x33);
  const sha = sha256Hex(fwBuf);
  let nowMs = 1_700_000_000_000;
  let fetchCount = 0;
  const requestedUrls = [];

  const upstreamManifest = {
    version: '1.2.3',
    sha256: sha.toUpperCase(),
    size: fwBuf.length,
    appFile: 'stackchan-app.bin',
    url: 'https://github.com/cloga/web-agent-hub/releases/download/stackchan-firmware-latest/stackchan-app.bin',
    sourceCommit: 'ABCDEF1234567',
    upstreamSha: '0123456789abcdef',
    builtAt: '2026-12-31T23:59:59Z',
    enabledPatches: {
      voiceprintGate: true,
      wakeWordV2: false,
      __proto__: true,
      'bad-key': true,
      nonBool: 'yes',
    },
  };

  const fetchImpl = async (url) => {
    fetchCount += 1;
    requestedUrls.push(url);
    return makeJsonResponse(upstreamManifest);
  };

  const res1 = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN }),
    { store, env: TEST_ENV, fetchImpl, now: () => nowMs },
  );
  assert.equal(res1.status, 200);
  assert.equal(fetchCount, 1);
  assert.equal(requestedUrls[0], DEFAULT_FIRMWARE_MANIFEST_URL);
  assert.equal(res1.jsonBody.version, '1.2.3');
  assert.equal(res1.jsonBody.sha256, sha);
  assert.equal(res1.jsonBody.size, fwBuf.length);
  assert.equal(res1.jsonBody.appFile, 'app.bin');
  assert.equal('url' in res1.jsonBody, false);
  assert.equal(res1.jsonBody.sourceCommit, 'abcdef1234567');
  assert.equal(res1.jsonBody.upstreamSha, '0123456789abcdef');
  assert.equal(res1.jsonBody.builtAt, '2026-12-31T23:59:59Z');
  assert.deepEqual(res1.jsonBody.enabledPatches, { voiceprintGate: true, wakeWordV2: false });

  // Verify exact contract alignment with firmwareCache.mjs
  const hubManifestUrl = 'https://hub.example/api/devices/firmware/manifest';
  const sanitized = sanitizeFirmwareManifest(res1.jsonBody, hubManifestUrl);
  assert.ok(sanitized);
  assert.equal(sanitized.url, 'https://hub.example/api/devices/firmware/app.bin');
  assert.equal(sanitized.version, '1.2.3');
  assert.equal(sanitized.sha256, sha);
  assert.equal(sanitized.sourceCommit, 'abcdef1234567');
  assert.deepEqual(sanitized.enabledPatches, { voiceprintGate: true, wakeWordV2: false });

  // Second request within TTL hits in-memory cache
  nowMs += 10_000;
  const res2 = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN }),
    { store, env: TEST_ENV, fetchImpl, now: () => nowMs },
  );
  assert.equal(res2.status, 200);
  assert.equal(fetchCount, 1);

  // ?refresh=1 within cooldown (30s) still uses cache
  const res3 = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN, url: 'https://hub.example/api/devices/firmware/manifest?refresh=1' }),
    { store, env: TEST_ENV, fetchImpl, now: () => nowMs },
  );
  assert.equal(res3.status, 200);
  assert.equal(fetchCount, 1);

  // ?refresh=1 after cooldown bypasses TTL and re-fetches
  nowMs += REFRESH_COOLDOWN_MS;
  const res4 = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN, url: 'https://hub.example/api/devices/firmware/manifest?refresh=1' }),
    { store, env: TEST_ENV, fetchImpl, now: () => nowMs },
  );
  assert.equal(res4.status, 200);
  assert.equal(fetchCount, 2);

  // Normal request after TTL expires re-fetches
  nowMs += MANIFEST_CACHE_TTL_MS + 1;
  const res5 = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN }),
    { store, env: TEST_ENV, fetchImpl, now: () => nowMs },
  );
  assert.equal(res5.status, 200);
  assert.equal(fetchCount, 3);
});

test('fetches binary, verifies ESP32 magic and SHA-256, and serves from in-memory cache on second request', async () => {
  const store = new MemoryStore();
  const fwBuf = makeValidFirmwareBuffer(4096, 0x5a);
  const sha = sha256Hex(fwBuf);
  let manifestFetches = 0;
  let binaryFetches = 0;

  const customManifestUrl = 'https://releases.example.com/stackchan/firmware-manifest.json';
  const expectedBinUrl = 'https://releases.example.com/stackchan/stackchan-app.bin';
  const env = { ...TEST_ENV, STACKCHAN_FIRMWARE_MANIFEST_URL: customManifestUrl };

  const fetchImpl = async (url) => {
    if (url === customManifestUrl) {
      manifestFetches += 1;
      return makeJsonResponse({
        version: '2.0.1',
        sha256: sha,
        size: fwBuf.length,
        appFile: 'stackchan-app.bin',
      });
    }
    if (url === expectedBinUrl) {
      binaryFetches += 1;
      return makeBinaryResponse(fwBuf);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res1 = await handleDeviceFirmwareBinary(
    makeRequest({ token: HOST_TOKEN, url: 'https://hub.example/api/devices/firmware/app.bin' }),
    { store, env, fetchImpl },
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers['Content-Type'], 'application/octet-stream');
  assert.equal(res1.headers['Content-Length'], String(fwBuf.length));
  assert.equal(res1.headers['X-Firmware-Version'], '2.0.1');
  assert.equal(res1.headers['X-Firmware-Sha256'], sha);
  assert.equal(res1.headers['Cache-Control'], 'private, max-age=300');
  assert.equal(Buffer.isBuffer(res1.body), true);
  assert.equal(Buffer.compare(res1.body, fwBuf), 0);
  assert.equal(manifestFetches, 1);
  assert.equal(binaryFetches, 1);

  // Second request hits both manifest and binary caches
  const res2 = await handleDeviceFirmwareBinary(
    makeRequest({ token: HOST_TOKEN, url: 'https://hub.example/api/devices/firmware/app.bin' }),
    { store, env, fetchImpl },
  );
  assert.equal(res2.status, 200);
  assert.equal(Buffer.compare(res2.body, fwBuf), 0);
  assert.equal(manifestFetches, 1);
  assert.equal(binaryFetches, 1);
});

test('returns 502 when upstream binary has corrupted SHA-256, invalid ESP32 magic, or oversized payload', async () => {
  const store = new MemoryStore();
  const validBuf = makeValidFirmwareBuffer(512, 0x11);
  const validSha = sha256Hex(validBuf);

  // 1. Corrupted SHA-256
  {
    const corruptedBuf = Buffer.from(validBuf);
    corruptedBuf[10] ^= 0xff;
    const fetchImpl = async (url) => (
      url.endsWith('.json')
        ? makeJsonResponse({ version: '1.0.0', sha256: validSha, size: validBuf.length, appFile: 'app.bin' })
        : makeBinaryResponse(corruptedBuf)
    );
    const res = await handleDeviceFirmwareBinary(makeRequest({ token: HOST_TOKEN }), { store, env: TEST_ENV, fetchImpl });
    assert.equal(res.status, 502);
    assert.match(res.jsonBody.error, /SHA-256/i);
  }

  // 2. Invalid ESP32 magic byte (even if SHA-256 matches)
  _resetFirmwareProxyCacheForTests();
  {
    const badMagicBuf = Buffer.alloc(512, 0x22);
    badMagicBuf[0] = 0x00;
    const badMagicSha = sha256Hex(badMagicBuf);
    const fetchImpl = async (url) => (
      url.endsWith('.json')
        ? makeJsonResponse({ version: '1.0.1', sha256: badMagicSha, size: badMagicBuf.length, appFile: 'app.bin' })
        : makeBinaryResponse(badMagicBuf)
    );
    const res = await handleDeviceFirmwareBinary(makeRequest({ token: HOST_TOKEN }), { store, env: TEST_ENV, fetchImpl });
    assert.equal(res.status, 502);
    assert.match(res.jsonBody.error, /magic/i);
  }

  // 3. Oversized binary (Content-Length > 8 MiB)
  _resetFirmwareProxyCacheForTests();
  {
    const fetchImpl = async (url) => (
      url.endsWith('.json')
        ? makeJsonResponse({ version: '1.0.2', sha256: validSha, size: validBuf.length, appFile: 'app.bin' })
        : makeBinaryResponse(validBuf, { contentLength: 8 * 1024 * 1024 + 1 })
    );
    const res = await handleDeviceFirmwareBinary(makeRequest({ token: HOST_TOKEN }), { store, env: TEST_ENV, fetchImpl });
    assert.equal(res.status, 502);
    assert.match(res.jsonBody.error, /maximum allowed size/i);
  }

  // 4. Oversized actual buffer (> 8 MiB without Content-Length header)
  _resetFirmwareProxyCacheForTests();
  {
    const oversizedBuf = Buffer.alloc(8 * 1024 * 1024 + 1, 0xe9);
    const fetchImpl = async (url) => (
      url.endsWith('.json')
        ? makeJsonResponse({ version: '1.0.3', sha256: validSha, size: validBuf.length, appFile: 'app.bin' })
        : {
          ok: true,
          status: 200,
          headers: new Map(),
          arrayBuffer: async () => oversizedBuf.buffer.slice(oversizedBuf.byteOffset, oversizedBuf.byteOffset + oversizedBuf.byteLength),
        }
    );
    const res = await handleDeviceFirmwareBinary(makeRequest({ token: HOST_TOKEN }), { store, env: TEST_ENV, fetchImpl });
    assert.equal(res.status, 502);
    assert.match(res.jsonBody.error, /invalid size/i);
  }
});

test('rejects unsafe/private firmware URLs and malformed upstream manifests with 502', async () => {
  const store = new MemoryStore();
  for (const badUrl of [
    'http://127.0.0.1/firmware.json',
    'http://localhost:8080/firmware.json',
    'http://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/firmware.json',
    'https://192.168.1.50/firmware.json',
    'https://user:pass@github.com/firmware.json',
    'file:///etc/passwd',
    'ftp://github.com/firmware.json',
  ]) {
    assert.equal(isSafeFirmwareUrl(badUrl), false, `expected unsafe: ${badUrl}`);
  }
  assert.equal(isSafeFirmwareUrl(DEFAULT_FIRMWARE_MANIFEST_URL), true);

  const badEnv = { ...TEST_ENV, STACKCHAN_FIRMWARE_MANIFEST_URL: 'http://169.254.169.254/latest/meta-data' };
  const resUnsafe = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN }),
    { store, env: badEnv, fetchImpl: async () => { throw new Error('should not fetch'); } },
  );
  assert.equal(resUnsafe.status, 502);

  // Malformed manifest (invalid version / size)
  const resBadManifest = await handleDeviceFirmwareManifest(
    makeRequest({ token: HOST_TOKEN }),
    {
      store,
      env: TEST_ENV,
      fetchImpl: async () => makeJsonResponse({ version: 'not-a-semver', sha256: 'a'.repeat(64), size: 10, appFile: 'app.bin' }),
    },
  );
  assert.equal(resBadManifest.status, 502);
});
