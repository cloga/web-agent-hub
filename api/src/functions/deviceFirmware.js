'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const { app } = require('@azure/functions');
const { authenticateHostRequestAsync } = require('../lib/auth');
const { getStore } = require('../lib/store');

const DEFAULT_FIRMWARE_MANIFEST_URL = 'https://github.com/cloga/web-agent-hub/releases/download/stackchan-firmware-latest/firmware-manifest.json';
const MIN_FIRMWARE_BYTES = 32;
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;
const ESP32_IMAGE_MAGIC = 0xe9;
const MANIFEST_CACHE_TTL_MS = 300_000;
const REFRESH_COOLDOWN_MS = 30_000;
const MANIFEST_FETCH_TIMEOUT_MS = 20_000;
const BINARY_FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const VERSION_RE = /^\d+(?:\.\d+){1,4}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const PATCH_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

let manifestCache = null; // { manifestUrl, fetchedAt, manifest, upstreamBinaryUrl }
let binaryCache = null; // { sha256, version, buffer }
let inFlightManifest = null; // { manifestUrl, promise }
let inFlightBinary = null; // { sha256, promise }

function _resetFirmwareProxyCacheForTests() {
  manifestCache = null;
  binaryCache = null;
  inFlightManifest = null;
  inFlightBinary = null;
}

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') {
    return String(request.query.get(key) || '').trim();
  }
  if (request?.query && typeof request.query === 'object') {
    return String(request.query[key] || '').trim();
  }
  if (typeof request?.url === 'string') {
    try {
      return String(new URL(request.url, 'http://localhost').searchParams.get(key) || '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

function isPrivateOrBlockedHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (ipVersion === 6) {
    const normalized = host.toLowerCase();
    if (normalized === '::1' || normalized === '::' || normalized.startsWith('::ffff:')) return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80:')) return true;
    return false;
  }

  return false;
}

function isSafeFirmwareUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    if (isPrivateOrBlockedHostname(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizeCommitSha(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return COMMIT_SHA_RE.test(clean) ? clean : '';
}

function sanitizeEnabledPatches(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 64) break;
    if (!PATCH_KEY_RE.test(k) || FORBIDDEN_PATCH_KEYS.has(k) || typeof v !== 'boolean') continue;
    out[k] = v;
    count += 1;
  }
  return count > 0 ? out : null;
}

function sanitizeBuiltAt(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean.length > 40) return '';
  return Number.isFinite(Date.parse(clean)) ? clean : '';
}

function validateUpstreamManifest(raw, manifestUrl) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Upstream firmware manifest must be a JSON object.' };
  }
  const version = String(raw.version || '').trim();
  if (!VERSION_RE.test(version)) {
    return { ok: false, error: 'Upstream firmware manifest has invalid version.' };
  }
  const sha256Raw = String(raw.sha256 || '').trim();
  if (!SHA256_RE.test(sha256Raw)) {
    return { ok: false, error: 'Upstream firmware manifest has invalid sha256.' };
  }
  const sha256 = sha256Raw.toLowerCase();

  const sizeNum = Number(raw.size);
  if (!Number.isInteger(sizeNum) || sizeNum < MIN_FIRMWARE_BYTES || sizeNum > MAX_FIRMWARE_BYTES) {
    return { ok: false, error: 'Upstream firmware manifest has invalid size.' };
  }

  let upstreamBinaryUrl = String(raw.url || raw.downloadUrl || '').trim();
  if (!upstreamBinaryUrl && raw.appFile) {
    try {
      upstreamBinaryUrl = new URL(String(raw.appFile).trim(), manifestUrl).toString();
    } catch {
      upstreamBinaryUrl = '';
    }
  }
  if (!isSafeFirmwareUrl(upstreamBinaryUrl)) {
    return { ok: false, error: 'Upstream firmware manifest has invalid binary URL.' };
  }

  const sourceCommit = sanitizeCommitSha(raw.sourceCommit);
  const upstreamSha = sanitizeCommitSha(raw.upstreamSha);
  const builtAt = sanitizeBuiltAt(raw.builtAt);
  const enabledPatches = sanitizeEnabledPatches(raw.enabledPatches);

  const manifest = {
    version,
    sha256,
    size: sizeNum,
    appFile: 'app.bin',
    ...(sourceCommit ? { sourceCommit } : {}),
    ...(upstreamSha ? { upstreamSha } : {}),
    ...(builtAt ? { builtAt } : {}),
    ...(enabledPatches ? { enabledPatches } : {}),
  };

  return { ok: true, manifest, upstreamBinaryUrl };
}

function cloneManifest(manifest) {
  return {
    ...manifest,
    ...(manifest.enabledPatches ? { enabledPatches: { ...manifest.enabledPatches } } : {}),
  };
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const direct = headers.get(name);
    if (direct !== undefined && direct !== null) return String(direct).trim();
    const lower = headers.get(name.toLowerCase());
    if (lower !== undefined && lower !== null) return String(lower).trim();
    const title = headers.get(name[0].toUpperCase() + name.slice(1).toLowerCase());
    if (title !== undefined && title !== null) return String(title).trim();
    return '';
  }
  if (typeof headers === 'object') {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
  }
  return '';
}

async function cancelResponseBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    // ignore body cancel errors
  }
}

async function fetchWithTimeout(url, timeoutMs, fetchImpl, readBody) {
  const controller = new AbortController();
  let timedOut = false;
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});

  const onAbort = () => {
    const reason = controller.signal.reason instanceof Error
      ? controller.signal.reason
      : new Error(String(controller.signal.reason || `Upstream firmware request timed out after ${timeoutMs}ms`));
    rejectAbort(reason);
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Upstream firmware request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  let activeRes = null;
  try {
    const run = async () => {
      let currentUrl = url;
      let hops = 0;

      while (true) {
        if (!isSafeFirmwareUrl(currentUrl)) {
          throw new Error('Upstream firmware URL is blocked or invalid.');
        }

        const res = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        });
        activeRes = res;

        if (res && REDIRECT_STATUSES.has(res.status)) {
          const location = getHeader(res.headers, 'location');
          if (location) {
            await cancelResponseBody(res);
            activeRes = null;

            if (hops >= MAX_REDIRECT_HOPS) {
              throw new Error(`Upstream firmware request exceeded maximum redirects (${MAX_REDIRECT_HOPS}).`);
            }

            let nextUrl;
            try {
              nextUrl = new URL(location, currentUrl).toString();
            } catch {
              throw new Error('Upstream firmware redirect Location header is invalid.');
            }

            if (!isSafeFirmwareUrl(nextUrl)) {
              throw new Error('Upstream firmware redirect target URL is blocked or invalid.');
            }

            currentUrl = nextUrl;
            hops += 1;
            continue;
          }
        }

        if (typeof readBody === 'function') {
          return await readBody(res, currentUrl);
        }
        return res;
      }
    };

    const runPromise = run();
    runPromise.catch(() => {});
    return await Promise.race([runPromise, abortPromise]);
  } catch (err) {
    await cancelResponseBody(activeRes);
    if (timedOut && err?.name === 'AbortError') {
      throw new Error(`Upstream firmware request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

async function loadManifest({
  manifestUrl,
  forceRefresh = false,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = MANIFEST_FETCH_TIMEOUT_MS,
}) {
  if (!isSafeFirmwareUrl(manifestUrl)) {
    return { ok: false, status: 502, error: 'Configured firmware manifest URL is invalid.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 502, error: 'Fetch implementation is unavailable.' };
  }

  const currentMs = now();
  if (manifestCache && manifestCache.manifestUrl === manifestUrl) {
    const ageMs = currentMs - manifestCache.fetchedAt;
    const withinTtl = ageMs >= 0 && ageMs < MANIFEST_CACHE_TTL_MS;
    const withinRefreshCooldown = ageMs >= 0 && ageMs < REFRESH_COOLDOWN_MS;
    if ((withinTtl && !forceRefresh) || (forceRefresh && withinRefreshCooldown)) {
      return {
        ok: true,
        cached: true,
        manifest: cloneManifest(manifestCache.manifest),
        upstreamBinaryUrl: manifestCache.upstreamBinaryUrl,
      };
    }
  }

  if (inFlightManifest && inFlightManifest.manifestUrl === manifestUrl) {
    return inFlightManifest.promise;
  }

  const promise = (async () => {
    let fetched;
    try {
      fetched = await fetchWithTimeout(manifestUrl, timeoutMs, fetchImpl, async (res) => {
        if (!res || !res.ok) {
          await cancelResponseBody(res);
          return { ok: false, status: 502, error: `Upstream firmware manifest returned HTTP ${res?.status || 'error'}.` };
        }
        let raw;
        try {
          raw = await res.json();
        } catch (err) {
          if (err?.name === 'AbortError' || /timed out/i.test(String(err?.message || ''))) {
            throw err;
          }
          return { ok: false, status: 502, error: 'Upstream firmware manifest is not valid JSON.' };
        }
        return { ok: true, raw };
      });
    } catch (err) {
      return { ok: false, status: 502, error: `Failed to fetch upstream firmware manifest: ${err?.message || err}` };
    }
    if (!fetched.ok) {
      return fetched;
    }

    const validated = validateUpstreamManifest(fetched.raw, manifestUrl);
    if (!validated.ok) {
      return { ok: false, status: 502, error: validated.error };
    }

    manifestCache = {
      manifestUrl,
      fetchedAt: now(),
      manifest: validated.manifest,
      upstreamBinaryUrl: validated.upstreamBinaryUrl,
    };

    return {
      ok: true,
      cached: false,
      manifest: cloneManifest(validated.manifest),
      upstreamBinaryUrl: validated.upstreamBinaryUrl,
    };
  })();

  inFlightManifest = { manifestUrl, promise };
  try {
    return await promise;
  } finally {
    if (inFlightManifest?.promise === promise) {
      inFlightManifest = null;
    }
  }
}

async function loadBinary({
  manifest,
  upstreamBinaryUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = BINARY_FETCH_TIMEOUT_MS,
}) {
  if (binaryCache && binaryCache.sha256 === manifest.sha256) {
    return { ok: true, cached: true, buffer: binaryCache.buffer };
  }
  if (!isSafeFirmwareUrl(upstreamBinaryUrl)) {
    return { ok: false, status: 502, error: 'Upstream firmware binary URL is invalid.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 502, error: 'Fetch implementation is unavailable.' };
  }

  if (inFlightBinary && inFlightBinary.sha256 === manifest.sha256) {
    return inFlightBinary.promise;
  }

  const promise = (async () => {
    let fetched;
    try {
      fetched = await fetchWithTimeout(upstreamBinaryUrl, timeoutMs, fetchImpl, async (res) => {
        if (!res || !res.ok) {
          await cancelResponseBody(res);
          return { ok: false, status: 502, error: `Upstream firmware binary returned HTTP ${res?.status || 'error'}.` };
        }

        const declaredLength = Number(getHeader(res.headers, 'content-length') || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_FIRMWARE_BYTES) {
          await cancelResponseBody(res);
          return { ok: false, status: 502, error: 'Upstream firmware binary exceeds maximum allowed size.' };
        }

        let arrayBuf;
        try {
          arrayBuf = await res.arrayBuffer();
        } catch (err) {
          if (err?.name === 'AbortError' || /timed out/i.test(String(err?.message || ''))) {
            throw err;
          }
          return { ok: false, status: 502, error: `Failed to read upstream firmware binary: ${err?.message || err}` };
        }
        return { ok: true, arrayBuf };
      });
    } catch (err) {
      return { ok: false, status: 502, error: `Failed to fetch upstream firmware binary: ${err?.message || err}` };
    }
    if (!fetched.ok) {
      return fetched;
    }

    const buf = Buffer.from(fetched.arrayBuf);
    if (buf.length < MIN_FIRMWARE_BYTES || buf.length > MAX_FIRMWARE_BYTES) {
      return { ok: false, status: 502, error: 'Upstream firmware binary has invalid size.' };
    }
    if (buf[0] !== ESP32_IMAGE_MAGIC) {
      return { ok: false, status: 502, error: 'Upstream firmware binary failed ESP32 image magic check.' };
    }
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualSha !== manifest.sha256) {
      return { ok: false, status: 502, error: 'Upstream firmware binary SHA-256 mismatch.' };
    }

    binaryCache = {
      sha256: manifest.sha256,
      version: manifest.version,
      buffer: buf,
    };

    return { ok: true, cached: false, buffer: buf };
  })();

  inFlightBinary = { sha256: manifest.sha256, promise };
  try {
    return await promise;
  } finally {
    if (inFlightBinary?.promise === promise) {
      inFlightBinary = null;
    }
  }
}

async function handleDeviceFirmwareManifest(request, options = {}) {
  const env = options.env || process.env;
  const store = options.store || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }

  const manifestUrl = String(env.STACKCHAN_FIRMWARE_MANIFEST_URL || '').trim() || DEFAULT_FIRMWARE_MANIFEST_URL;
  const refreshParam = readQueryParam(request, 'refresh').toLowerCase();
  const forceRefresh = refreshParam === '1' || refreshParam === 'true';

  const result = await loadManifest({
    manifestUrl,
    forceRefresh,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    now: options.now || Date.now,
    timeoutMs: options.manifestFetchTimeoutMs ?? options.fetchTimeoutMs ?? MANIFEST_FETCH_TIMEOUT_MS,
  });
  if (!result.ok) {
    return { status: result.status || 502, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'private, max-age=60' },
    jsonBody: result.manifest,
  };
}

async function handleDeviceFirmwareBinary(request, options = {}) {
  const env = options.env || process.env;
  const store = options.store || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }

  const manifestUrl = String(env.STACKCHAN_FIRMWARE_MANIFEST_URL || '').trim() || DEFAULT_FIRMWARE_MANIFEST_URL;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;

  const manifestResult = await loadManifest({
    manifestUrl,
    forceRefresh: false,
    fetchImpl,
    now,
    timeoutMs: options.manifestFetchTimeoutMs ?? options.fetchTimeoutMs ?? MANIFEST_FETCH_TIMEOUT_MS,
  });
  if (!manifestResult.ok) {
    return { status: manifestResult.status || 502, headers: NO_STORE_HEADERS, jsonBody: { error: manifestResult.error } };
  }

  const binResult = await loadBinary({
    manifest: manifestResult.manifest,
    upstreamBinaryUrl: manifestResult.upstreamBinaryUrl,
    fetchImpl,
    timeoutMs: options.binaryFetchTimeoutMs ?? options.fetchTimeoutMs ?? BINARY_FETCH_TIMEOUT_MS,
  });
  if (!binResult.ok) {
    return { status: binResult.status || 502, headers: NO_STORE_HEADERS, jsonBody: { error: binResult.error } };
  }

  return {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(binResult.buffer.length),
      'X-Firmware-Version': manifestResult.manifest.version,
      'X-Firmware-Sha256': manifestResult.manifest.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=300',
    },
    body: binResult.buffer,
  };
}

app.http('getDeviceFirmwareManifest', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices/firmware/manifest',
  handler: (request) => handleDeviceFirmwareManifest(request),
});

app.http('getDeviceFirmwareBinary', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices/firmware/app.bin',
  handler: (request) => handleDeviceFirmwareBinary(request),
});

module.exports = {
  DEFAULT_FIRMWARE_MANIFEST_URL,
  MANIFEST_CACHE_TTL_MS,
  REFRESH_COOLDOWN_MS,
  MAX_REDIRECT_HOPS,
  isSafeFirmwareUrl,
  validateUpstreamManifest,
  handleDeviceFirmwareManifest,
  handleDeviceFirmwareBinary,
  _resetFirmwareProxyCacheForTests,
};
