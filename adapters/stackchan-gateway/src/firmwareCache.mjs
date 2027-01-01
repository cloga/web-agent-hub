import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FIRMWARE_MANIFEST_URL = 'https://github.com/cloga/web-agent-hub/releases/download/stackchan-firmware-latest/firmware-manifest.json';
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;
const ESP32_IMAGE_MAGIC = 0xe9;
const VERSION_RE = /^\d+(?:\.\d+){1,4}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const PATCH_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const STOPPED_REASON = 'Firmware refresh stopped';
const RECOVERY_LEASE_MS = 5000;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function sanitizeCommitSha(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return COMMIT_SHA_RE.test(clean) ? clean : '';
}

const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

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

function extractManifestProvenance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const sourceCommit = sanitizeCommitSha(raw.sourceCommit);
  const upstreamSha = sanitizeCommitSha(raw.upstreamSha);
  const builtAt = sanitizeBuiltAt(raw.builtAt);
  const enabledPatches = sanitizeEnabledPatches(raw.enabledPatches);
  return {
    ...(sourceCommit ? { sourceCommit } : {}),
    ...(upstreamSha ? { upstreamSha } : {}),
    ...(builtAt ? { builtAt } : {}),
    ...(enabledPatches ? { enabledPatches } : {}),
  };
}

function isAllowedFirmwareUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseUrlOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.origin : '';
  } catch {
    return '';
  }
}

export function buildHubFirmwareManifestUrl(hubUrl) {
  const clean = String(hubUrl ?? '').trim().replace(/\/+$/, '');
  if (!clean || !isAllowedFirmwareUrl(clean)) return '';
  return `${clean}/api/devices/firmware/manifest`;
}

export function sanitizeFirmwareManifest(raw, manifestUrl = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = String(raw.version || '').trim();
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!VERSION_RE.test(version) || !SHA256_RE.test(sha256)) return null;

  let downloadUrl = String(raw.url || raw.downloadUrl || '').trim();
  if (!downloadUrl && manifestUrl && raw.appFile) {
    try {
      downloadUrl = new URL(String(raw.appFile).trim(), manifestUrl).toString();
    } catch { downloadUrl = ''; }
  }
  if (!isAllowedFirmwareUrl(downloadUrl)) return null;

  const sizeNum = Number(raw.size);
  return {
    version,
    sha256,
    url: downloadUrl,
    ...(Number.isFinite(sizeNum) && sizeNum > 0 ? { size: Math.round(sizeNum) } : {}),
    ...extractManifestProvenance(raw),
  };
}

export function createFirmwareCache({
  manifestUrl = DEFAULT_FIRMWARE_MANIFEST_URL,
  fallbackManifestUrls = [],
  hubUrl = '',
  hubHostToken = '',
  cacheDir = path.join(os.homedir(), '.web-agent-hub', 'stackchan-firmware'),
  pollIntervalMs = 30 * 60 * 1000,
  retryIntervalMs = 60_000,
  timeoutMs = 60_000,
  downloadTimeoutMs = 180_000,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const rawUrl = String(manifestUrl ?? '').trim();
  const disabled = !rawUrl || rawUrl.toLowerCase() === 'off' || rawUrl.toLowerCase() === 'false' || rawUrl === '0';
  const resolvedUrl = disabled ? '' : rawUrl;
  const candidateUrls = [];
  if (!disabled) {
    const seen = new Set();
    const rawCandidates = [resolvedUrl, ...(Array.isArray(fallbackManifestUrls) ? fallbackManifestUrls : [])];
    for (const candidate of rawCandidates) {
      const clean = String(candidate ?? '').trim();
      if (!clean || !isAllowedFirmwareUrl(clean) || seen.has(clean)) continue;
      seen.add(clean);
      candidateUrls.push(clean);
    }
  }
  const hubOrigin = parseUrlOrigin(hubUrl);
  const cleanHubHostToken = String(hubHostToken || '').trim();
  const binPath = path.join(cacheDir, 'stackchan-app.bin');
  const metaPath = path.join(cacheDir, 'manifest.json');
  const lockPath = path.join(cacheDir, 'refresh.lock');
  const maxLockAgeMs = Math.max(
    (Number(downloadTimeoutMs) || 180_000) + (Number(timeoutMs) || 60_000) + 60_000,
    10 * 60_000,
  );

  let cached = null;
  let cachedMeta = null;
  let lastFingerprint = '';
  let timer = null;
  let retryTimer = null;
  let started = false;
  let inFlight = false;
  let stopEpoch = 0;
  const controllers = new Set();

  function statFingerprint() {
    try {
      const m = fs.statSync(metaPath);
      const b = fs.statSync(binPath);
      return `${m.ino}:${m.size}:${m.mtimeMs}|${b.ino}:${b.size}:${b.mtimeMs}`;
    } catch {
      return '';
    }
  }

  function loadExistingFromDisk() {
    try {
      const fp = statFingerprint();
      if (!fp) {
        cachedMeta = null;
        lastFingerprint = '';
        return null;
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const version = String(meta?.version || '').trim();
      const sha256 = String(meta?.sha256 || '').trim().toLowerCase();
      if (!VERSION_RE.test(version) || !SHA256_RE.test(sha256)) {
        cachedMeta = null;
        lastFingerprint = '';
        return null;
      }
      const buf = fs.readFileSync(binPath);
      if (buf.length < 32 || buf.length > MAX_FIRMWARE_BYTES || buf[0] !== ESP32_IMAGE_MAGIC) {
        cachedMeta = null;
        lastFingerprint = '';
        return null;
      }
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha !== sha256) {
        cachedMeta = null;
        lastFingerprint = '';
        return null;
      }
      lastFingerprint = fp;
      cachedMeta = {
        checkedAt: String(meta?.checkedAt || meta?.cachedAt || ''),
        manifestUrl: String(meta?.manifestUrl || ''),
      };
      return {
        version,
        sha256,
        size: buf.length,
        filePath: binPath,
        ...extractManifestProvenance(meta),
      };
    } catch {
      cachedMeta = null;
      lastFingerprint = '';
      return null;
    }
  }

  function getVerifiedCachedFirmware() {
    const fp = statFingerprint();
    if (!fp) {
      cached = null;
      cachedMeta = null;
      lastFingerprint = '';
      return null;
    }
    if (!cached || fp !== lastFingerprint) {
      cached = loadExistingFromDisk();
    }
    return cached
      ? { ...cached, ...(cached.enabledPatches ? { enabledPatches: { ...cached.enabledPatches } } : {}) }
      : null;
  }

  cached = loadExistingFromDisk();

  function buildRequestHeaders(url) {
    if (!hubOrigin || !cleanHubHostToken) return undefined;
    return parseUrlOrigin(url) === hubOrigin
      ? { 'X-Hub-Host-Token': cleanHubHostToken }
      : undefined;
  }

  function getRedirectLocation(res) {
    if (!res?.headers) return '';
    if (typeof res.headers.get === 'function') {
      return String(res.headers.get('location') || '').trim();
    }
    if (typeof res.headers === 'object') {
      for (const [k, v] of Object.entries(res.headers)) {
        if (k.toLowerCase() === 'location') return String(v || '').trim();
      }
    }
    return '';
  }

  async function fetchWithTimeout(url, reqTimeoutMs, readBody) {
    const ms = Math.max(10, Number(reqTimeoutMs) || 60_000);
    const controller = new AbortController();
    controllers.add(controller);
    const t = setTimeout(() => controller.abort(new Error(`Firmware fetch timed out after ${ms}ms`)), ms);
    t.unref?.();
    try {
      let currentUrl = url;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const headers = buildRequestHeaders(currentUrl);
        const res = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          ...(headers ? { headers } : {}),
          signal: controller.signal,
        });
        const status = Number(res?.status);
        const location = REDIRECT_STATUSES.has(status) ? getRedirectLocation(res) : '';
        if (location) {
          try { await res.body?.cancel?.(); } catch { /* ignore */ }
          controller.signal.throwIfAborted();
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new Error(`Too many firmware redirects (>${MAX_REDIRECT_HOPS})`);
          }
          let nextUrl = '';
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            nextUrl = '';
          }
          if (!isAllowedFirmwareUrl(nextUrl)) {
            throw new Error(`Disallowed firmware redirect URL: ${location}`);
          }
          currentUrl = nextUrl;
          continue;
        }
        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch { /* ignore */ }
          controller.signal.throwIfAborted();
          return { res, body: null };
        }
        const body = await readBody(res);
        controller.signal.throwIfAborted();
        return { res, body };
      }
      throw new Error(`Too many firmware redirects (>${MAX_REDIRECT_HOPS})`);
    } finally {
      clearTimeout(t);
      controllers.delete(controller);
    }
  }

  function acquireRefreshLock() {
    fs.mkdirSync(cacheDir, { recursive: true });
    const recoveryPath = `${lockPath}.recovery`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); }
        catch (writeErr) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
          throw writeErr;
        }
        fs.closeSync(fd);
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }

      let recoveryFd = null;
      try {
        recoveryFd = fs.openSync(recoveryPath, 'wx');
      } catch (recoveryErr) {
        if (recoveryErr.code !== 'EEXIST') throw recoveryErr;
        try {
          if (Date.now() - fs.statSync(recoveryPath).mtimeMs < RECOVERY_LEASE_MS) return false;
          logger?.warn?.('[stackchan-firmware] recovering expired refresh recovery lease');
          fs.rmSync(recoveryPath, { force: true });
          continue;
        } catch (statErr) {
          if (statErr.code === 'ENOENT') continue;
          throw statErr;
        }
      }

      try {
        let lock = null;
        let lockStat = null;
        try {
          lockStat = fs.statSync(lockPath);
          lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        } catch (readErr) {
          if (readErr.code === 'ENOENT') continue;
          if (!(readErr instanceof SyntaxError)) throw readErr;
          if (lockStat && Date.now() - lockStat.mtimeMs < RECOVERY_LEASE_MS) return false;
          logger?.warn?.('[stackchan-firmware] recovering incomplete refresh lock');
        }

        if (lock) {
          const lockAgeMs = lockStat ? Math.max(0, Date.now() - lockStat.mtimeMs) : 0;
          if (!Number.isInteger(lock.pid) || lock.pid <= 0) {
            if (lockAgeMs < RECOVERY_LEASE_MS) return false;
            logger?.warn?.('[stackchan-firmware] recovering invalid refresh lock owner');
          } else if (lockAgeMs > maxLockAgeMs) {
            logger?.warn?.(`[stackchan-firmware] recovering stale refresh lock (pid=${lock.pid}, age=${lockAgeMs}ms)`);
          } else {
            try {
              process.kill(lock.pid, 0);
              return false;
            } catch (probeErr) {
              if (probeErr.code === 'EPERM') return false;
              if (probeErr.code !== 'ESRCH') throw probeErr;
            }
          }
        }
        fs.rmSync(lockPath, { force: true });
      } finally {
        if (recoveryFd !== null) {
          try { fs.closeSync(recoveryFd); } catch { /* ignore */ }
        }
        try { fs.rmSync(recoveryPath, { force: true }); } catch { /* ignore */ }
      }
    }
    return false;
  }

  function persistCheckedAt(manifest = null, sourceUrl = resolvedUrl) {
    try {
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); }
      catch {
        if (cached) meta = { version: cached.version, sha256: cached.sha256, size: cached.size };
      }
      const checkedAt = new Date().toISOString();
      const provenance = manifest ? extractManifestProvenance(manifest) : {};
      const nextMeta = { ...meta, ...provenance, checkedAt, manifestUrl: sourceUrl };
      const tmpMeta = `${metaPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpMeta, JSON.stringify(nextMeta, null, 2));
      fs.renameSync(tmpMeta, metaPath);
      if (cached && Object.keys(provenance).length > 0) {
        cached = { ...cached, ...provenance };
      }
      lastFingerprint = statFingerprint();
      cachedMeta = { checkedAt, manifestUrl: sourceUrl };
    } catch (err) {
      logger?.warn?.(`[stackchan-firmware] failed to persist checkedAt: ${err?.message || err}`);
    }
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleFastRetry() {
    if (!started || disabled || retryTimer) return;
    const delay = Math.max(10, Number(retryIntervalMs) || 60_000);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (started) void refresh();
    }, delay);
    retryTimer.unref?.();
  }

  async function refreshFromCandidate(candidateUrl, myEpoch) {
    const { res: mRes, body: rawManifest } = await fetchWithTimeout(candidateUrl, timeoutMs, (res) => res.json());
    if (stopEpoch !== myEpoch) return { ok: false, skipped: true, reason: 'stopped' };
    if (!mRes.ok) return { ok: false, status: mRes.status };
    const manifest = sanitizeFirmwareManifest(rawManifest, candidateUrl);
    if (!manifest) return { ok: false, error: 'invalid_manifest' };

    if (cached && cached.version === manifest.version && cached.sha256 === manifest.sha256 && fs.existsSync(binPath)) {
      persistCheckedAt(manifest, candidateUrl);
      return { ok: true, upToDate: true, cached, manifestUrl: candidateUrl };
    }

    const { res: bRes, body: bin } = await fetchWithTimeout(manifest.url, downloadTimeoutMs, (res) => res.arrayBuffer());
    if (stopEpoch !== myEpoch) return { ok: false, skipped: true, reason: 'stopped' };
    if (!bRes.ok) return { ok: false, status: bRes.status, stage: 'download' };
    const buf = Buffer.from(bin);
    if (buf.length < 32 || buf.length > MAX_FIRMWARE_BYTES) {
      return { ok: false, error: 'invalid_firmware_size' };
    }
    if (buf[0] !== ESP32_IMAGE_MAGIC) {
      return { ok: false, error: 'invalid_esp32_magic' };
    }
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualSha !== manifest.sha256) {
      return { ok: false, error: 'sha256_mismatch' };
    }

    fs.mkdirSync(cacheDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const tmpBin = `${binPath}.tmp.${process.pid}`;
    const tmpMeta = `${metaPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpBin, buf);
    fs.renameSync(tmpBin, binPath);
    const provenance = extractManifestProvenance(manifest);
    fs.writeFileSync(tmpMeta, JSON.stringify({
      version: manifest.version,
      sha256: manifest.sha256,
      size: buf.length,
      ...provenance,
      cachedAt: nowIso,
      checkedAt: nowIso,
      manifestUrl: candidateUrl,
    }, null, 2));
    fs.renameSync(tmpMeta, metaPath);

    cached = { version: manifest.version, sha256: manifest.sha256, size: buf.length, filePath: binPath, ...provenance };
    lastFingerprint = statFingerprint();
    cachedMeta = { checkedAt: nowIso, manifestUrl: candidateUrl };
    logger?.log?.(`[stackchan-firmware] cached v${cached.version} (${cached.size} bytes, sha256=${cached.sha256.slice(0, 12)})`);
    return { ok: true, updated: true, cached, manifestUrl: candidateUrl };
  }

  async function refresh() {
    if (disabled || typeof fetchImpl !== 'function') return { ok: false, skipped: true };
    if (candidateUrls.length === 0) return { ok: false, error: 'invalid_manifest_url' };
    if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    inFlight = true;
    const myEpoch = stopEpoch;
    let succeeded = false;
    let locked = false;
    try {
      locked = acquireRefreshLock();
      if (!locked) return { ok: false, skipped: true, reason: 'refresh_locked' };
      if (stopEpoch !== myEpoch) return { ok: false, skipped: true, reason: 'stopped' };
      cached = loadExistingFromDisk();

      let lastFailure = { ok: false, error: 'refresh_failed' };
      for (let i = 0; i < candidateUrls.length; i += 1) {
        if (stopEpoch !== myEpoch) return { ok: false, skipped: true, reason: 'stopped' };
        const candidateUrl = candidateUrls[i];
        const hasFallback = i < candidateUrls.length - 1;
        try {
          const result = await refreshFromCandidate(candidateUrl, myEpoch);
          if (result.skipped && result.reason === 'stopped') return result;
          if (result.ok) {
            succeeded = true;
            return result;
          }
          lastFailure = result;
          if (hasFallback) {
            const detail = result.status ? `HTTP ${result.status}${result.stage ? ` (${result.stage})` : ''}` : (result.error || 'failed');
            logger?.warn?.(`[stackchan-firmware] source failed (${candidateUrl}): ${detail}; trying fallback`);
          }
        } catch (err) {
          if (err?.message === STOPPED_REASON || stopEpoch !== myEpoch) {
            return { ok: false, skipped: true, reason: 'stopped' };
          }
          const message = err?.message || String(err);
          lastFailure = { ok: false, error: message };
          if (hasFallback) {
            logger?.warn?.(`[stackchan-firmware] source failed (${candidateUrl}): ${message}; trying fallback`);
          } else {
            logger?.warn?.(`[stackchan-firmware] refresh failed: ${message}`);
          }
        }
      }
      return lastFailure;
    } catch (err) {
      if (err?.message === STOPPED_REASON) return { ok: false, skipped: true, reason: 'stopped' };
      logger?.warn?.(`[stackchan-firmware] refresh failed: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      inFlight = false;
      if (locked) {
        try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
      }
      if (succeeded) clearRetryTimer();
      else scheduleFastRetry();
    }
  }

  function start({ deferInitialRefresh = false } = {}) {
    if (disabled || timer) return false;
    started = true;
    const period = Math.max(60_000, Number(pollIntervalMs) || 30 * 60 * 1000);
    cached = loadExistingFromDisk();
    let fresh = false;
    if (cached && cachedMeta) {
      const checkedAtMs = Date.parse(cachedMeta.checkedAt || '');
      const ageMs = Date.now() - checkedAtMs;
      fresh = candidateUrls.includes(cachedMeta.manifestUrl) && Number.isFinite(checkedAtMs) && ageMs >= 0 && ageMs < period;
    }
    if (!deferInitialRefresh && !fresh) void refresh();
    else if (!fresh) scheduleFastRetry();
    timer = setInterval(() => { void refresh(); }, period);
    timer.unref?.();
    return true;
  }

  function stop() {
    started = false;
    stopEpoch += 1;
    for (const controller of controllers) controller.abort(new Error(STOPPED_REASON));
    clearRetryTimer();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    enabled: !disabled,
    getCachedFirmware: getVerifiedCachedFirmware,
    refresh,
    start,
    stop,
  };
}
