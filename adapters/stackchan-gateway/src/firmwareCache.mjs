import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FIRMWARE_MANIFEST_URL = 'https://github.com/cloga/web-agent-hub/releases/download/stackchan-firmware-latest/firmware-manifest.json';
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;
const ESP32_IMAGE_MAGIC = 0xe9;
const VERSION_RE = /^\d+(?:\.\d+){1,4}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isAllowedFirmwareUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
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
  };
}

export function createFirmwareCache({
  manifestUrl = DEFAULT_FIRMWARE_MANIFEST_URL,
  cacheDir = path.join(os.homedir(), '.web-agent-hub', 'stackchan-firmware'),
  pollIntervalMs = 30 * 60 * 1000,
  retryIntervalMs = 60_000,
  timeoutMs = 30_000,
  downloadTimeoutMs = 180_000,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const rawUrl = String(manifestUrl ?? '').trim();
  const disabled = !rawUrl || rawUrl.toLowerCase() === 'off' || rawUrl.toLowerCase() === 'false' || rawUrl === '0';
  const resolvedUrl = disabled ? '' : rawUrl;
  const binPath = path.join(cacheDir, 'stackchan-app.bin');
  const metaPath = path.join(cacheDir, 'manifest.json');

  let cached = null;
  let timer = null;
  let retryTimer = null;
  let started = false;
  let inFlight = false;

  function loadExistingFromDisk() {
    try {
      if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const version = String(meta?.version || '').trim();
      const sha256 = String(meta?.sha256 || '').trim().toLowerCase();
      if (!VERSION_RE.test(version) || !SHA256_RE.test(sha256)) return null;
      const buf = fs.readFileSync(binPath);
      if (buf.length < 32 || buf.length > MAX_FIRMWARE_BYTES || buf[0] !== ESP32_IMAGE_MAGIC) return null;
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha !== sha256) return null;
      return { version, sha256, size: buf.length, filePath: binPath };
    } catch {
      return null;
    }
  }

  cached = loadExistingFromDisk();

  async function fetchWithTimeout(url, reqTimeoutMs = timeoutMs) {
    const ms = Math.max(2000, Number(reqTimeoutMs) || 30_000);
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(new Error(`Firmware fetch timed out after ${ms}ms`)), ms);
    t.unref?.();
    try {
      return await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
    } finally {
      clearTimeout(t);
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

  async function refresh() {
    if (disabled || typeof fetchImpl !== 'function') return { ok: false, skipped: true };
    if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    inFlight = true;
    let succeeded = false;
    try {
      const mRes = await fetchWithTimeout(resolvedUrl, timeoutMs);
      if (!mRes.ok) return { ok: false, status: mRes.status };
      const rawManifest = await mRes.json();
      const manifest = sanitizeFirmwareManifest(rawManifest, resolvedUrl);
      if (!manifest) return { ok: false, error: 'invalid_manifest' };

      if (cached && cached.version === manifest.version && cached.sha256 === manifest.sha256 && fs.existsSync(binPath)) {
        succeeded = true;
        return { ok: true, upToDate: true, cached };
      }

      const bRes = await fetchWithTimeout(manifest.url, downloadTimeoutMs);
      if (!bRes.ok) return { ok: false, status: bRes.status, stage: 'download' };
      const buf = Buffer.from(await bRes.arrayBuffer());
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
      const tmpBin = `${binPath}.tmp.${process.pid}`;
      const tmpMeta = `${metaPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpBin, buf);
      fs.renameSync(tmpBin, binPath);
      fs.writeFileSync(tmpMeta, JSON.stringify({
        version: manifest.version,
        sha256: manifest.sha256,
        size: buf.length,
        cachedAt: new Date().toISOString(),
      }, null, 2));
      fs.renameSync(tmpMeta, metaPath);

      cached = { version: manifest.version, sha256: manifest.sha256, size: buf.length, filePath: binPath };
      succeeded = true;
      logger?.log?.(`[stackchan-firmware] cached v${cached.version} (${cached.size} bytes, sha256=${cached.sha256.slice(0, 12)})`);
      return { ok: true, updated: true, cached };
    } catch (err) {
      logger?.warn?.(`[stackchan-firmware] refresh failed: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      inFlight = false;
      if (succeeded) clearRetryTimer();
      else scheduleFastRetry();
    }
  }

  function start() {
    if (disabled || timer) return false;
    started = true;
    void refresh();
    const period = Math.max(60_000, Number(pollIntervalMs) || 30 * 60 * 1000);
    timer = setInterval(() => { void refresh(); }, period);
    timer.unref?.();
    return true;
  }

  function stop() {
    started = false;
    clearRetryTimer();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    enabled: !disabled,
    getCachedFirmware: () => (cached ? { ...cached } : null),
    refresh,
    start,
    stop,
  };
}
