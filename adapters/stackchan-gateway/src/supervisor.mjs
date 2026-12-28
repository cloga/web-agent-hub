import crypto from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GATEWAY_DIR = path.resolve(__dirname, '..');
const DEFAULT_STATE_DIR = path.join(os.homedir(), '.web-agent-hub', 'stackchan-gateway-runtime');
const SHA256_RE = /^[0-9a-f]{64}$/i;

function isSafeRelativePath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || rel.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.length > 0 && parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

function readPackageVersion(dir, fallback = '0.1.0') {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return String(pkg.version || fallback).trim() || fallback;
  } catch {
    return fallback;
  }
}

export function unpackGatewayBundle(bundleBuffer, targetDir) {
  if (!Buffer.isBuffer(bundleBuffer) && !(bundleBuffer instanceof Uint8Array)) {
    throw new Error('Bundle must be a Buffer or Uint8Array');
  }
  const rawBuf = Buffer.isBuffer(bundleBuffer) ? bundleBuffer : Buffer.from(bundleBuffer);
  const jsonBuf = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b ? zlib.gunzipSync(rawBuf) : rawBuf;
  let payload;
  try { payload = JSON.parse(jsonBuf.toString('utf8')); } catch { throw new Error('Invalid bundle JSON payload'); }
  if (!payload || typeof payload !== 'object' || !payload.files || typeof payload.files !== 'object' || Array.isArray(payload.files)) {
    throw new Error('Bundle missing files map');
  }
  const resolvedTarget = path.resolve(targetDir);
  const entries = Object.entries(payload.files);
  if (entries.length === 0) throw new Error('Bundle contains no files');

  for (const [relPath, content] of entries) {
    if (!isSafeRelativePath(relPath)) throw new Error(`Unsafe bundle path rejected: ${relPath}`);
    const dest = path.resolve(resolvedTarget, relPath);
    if (!dest.startsWith(`${resolvedTarget}${path.sep}`)) throw new Error(`Bundle path escapes target directory: ${relPath}`);
    if (typeof content !== 'string') throw new Error(`Bundle file content must be a string: ${relPath}`);
  }

  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  const stagingDir = `${resolvedTarget}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const [relPath, content] of entries) {
      const dest = path.resolve(stagingDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
    }
    if (fs.existsSync(resolvedTarget)) fs.rmSync(resolvedTarget, { recursive: true, force: true });
    fs.renameSync(stagingDir, resolvedTarget);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
  return { targetDir: resolvedTarget, version: String(payload.version || '').trim(), fileCount: entries.length };
}

export function createGatewaySupervisor({
  manifestUrl = '', currentDir = DEFAULT_GATEWAY_DIR, stateDir = DEFAULT_STATE_DIR,
  currentVersion = '', currentSha = '', pollIntervalMs = 5 * 60_000, crashWindowMs = 10_000,
  otaDrainTimeoutMs = 120_000,
  fetchImpl = globalThis.fetch, spawnImpl = null, env = process.env, logger = console,
} = {}) {
  const spawnFn = spawnImpl || nodeSpawn;
  const resolvedManifestUrl = String(manifestUrl || '').trim();
  const resolvedStateDir = path.resolve(stateDir);

  let activeDir = path.resolve(currentDir);
  let activeSha = String(currentSha || '').trim().toLowerCase();
  let activeVersion = String(currentVersion || readPackageVersion(activeDir)).trim();
  let previousDir = '', previousSha = '', previousVersion = '', failedSha = '';
  let pendingUpgrade = false, stopping = false, swapping = false, checking = false;
  let child = null, spawnedAt = 0, pollTimer = null, restartTimer = null;
  let activeOtaDownloads = 0;
  const otaDrainWaiters = new Set();
  const resolveOtaDrainWaiters = () => {
    for (const fn of [...otaDrainWaiters]) { otaDrainWaiters.delete(fn); try { fn(); } catch {} }
  };
  const waitForOtaDrain = () => {
    if (activeOtaDownloads <= 0 || !child) return Promise.resolve();
    const waitMs = Math.max(100, Number(otaDrainTimeoutMs) || 120_000);
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t); otaDrainWaiters.delete(finish); resolve(); } };
      otaDrainWaiters.add(finish);
      const t = setTimeout(finish, waitMs);
      t.unref?.();
    });
  };

  const updateStatus = {
    state: 'idle', currentVersion: activeVersion, currentSha: activeSha,
    lastCheckedAt: null, lastUpdatedAt: null, lastError: null, failedSha: '',
  };
  const syncStatus = (patch = {}) => Object.assign(updateStatus, { currentVersion: activeVersion, currentSha: activeSha, failedSha, ...patch });

  function spawnChild() {
    if (stopping) return null;
    const entry = path.join(activeDir, 'src', 'index.mjs');
    const childEnv = {
      ...env,
      STACKCHAN_SUPERVISED: '1',
      STACKCHAN_BUNDLE_SHA: activeSha,
      STACKCHAN_UPDATE_STATUS: JSON.stringify(updateStatus),
    };
    const proc = spawnFn(process.execPath, [entry], { cwd: activeDir, env: childEnv, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    child = proc;
    spawnedAt = Date.now();

    proc.on?.('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'trigger_update') void checkForUpdate();
      else if (msg.type === 'ota_transfer_state') {
        activeOtaDownloads = Math.max(0, Math.floor(Number(msg.activeDownloads) || 0));
        if (activeOtaDownloads === 0) resolveOtaDrainWaiters();
      }
    });

    proc.on?.('exit', (code, signal) => {
      if (child === proc) { child = null; activeOtaDownloads = 0; resolveOtaDrainWaiters(); }
      if (stopping || swapping) return;
      const uptimeMs = Date.now() - spawnedAt;
      if (pendingUpgrade && code !== 0 && uptimeMs < crashWindowMs && previousDir) {
        failedSha = activeSha;
        activeDir = previousDir; activeSha = previousSha; activeVersion = previousVersion;
        previousDir = ''; previousSha = ''; previousVersion = ''; pendingUpgrade = false;
        syncStatus({ state: 'rolled_back', lastError: `New release crashed (code=${code}, signal=${signal || 'none'}) within ${crashWindowMs}ms; rolled back` });
        logger.warn?.(`[stackchan-supervisor] ${updateStatus.lastError}`);
        spawnChild();
        return;
      }
      if (pendingUpgrade && uptimeMs >= crashWindowMs) pendingUpgrade = false;
      restartTimer = setTimeout(() => { restartTimer = null; if (!stopping && !child) spawnChild(); }, 1000);
      restartTimer.unref?.();
    });
    return proc;
  }

  async function stopChildGracefully(timeoutMs = 5000) {
    const proc = child;
    if (!proc) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(killTimer); resolve(); } };
      proc.once?.('exit', finish);
      const killTimer = setTimeout(() => { try { proc.kill?.('SIGKILL'); } catch {} finish(); }, timeoutMs);
      killTimer.unref?.();
      try { proc.kill?.('SIGTERM'); } catch { finish(); }
    });
    if (child === proc) child = null;
  }

  async function checkForUpdate() {
    if (!resolvedManifestUrl) return { ok: false, skipped: true, reason: 'no_manifest_url' };
    if (checking) return { ok: false, skipped: true, reason: 'in_flight' };
    checking = true;
    syncStatus({ lastCheckedAt: new Date().toISOString() });
    try {
      const manifestRes = await fetchImpl(resolvedManifestUrl, { headers: { Accept: 'application/json' } });
      if (!manifestRes.ok) throw new Error(`Manifest fetch failed with HTTP ${manifestRes.status}`);
      const manifest = await manifestRes.json();
      const remoteSha = String(manifest?.sha256 || '').trim().toLowerCase();
      if (!SHA256_RE.test(remoteSha)) throw new Error('Manifest missing valid sha256');
      if (remoteSha === activeSha) {
        syncStatus({ state: 'up_to_date', lastError: null });
        return { ok: true, updated: false, reason: 'up_to_date', sha256: remoteSha };
      }
      if (failedSha && remoteSha === failedSha) return { ok: true, updated: false, reason: 'skipped_failed_sha', sha256: remoteSha };

      const bundleUrl = new URL(String(manifest.bundleUrl || 'bundle.bin'), resolvedManifestUrl).toString();
      const bundleRes = await fetchImpl(bundleUrl);
      if (!bundleRes.ok) throw new Error(`Bundle fetch failed with HTTP ${bundleRes.status}`);
      const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());
      const actualSha = crypto.createHash('sha256').update(bundleBuf).digest('hex');
      if (actualSha !== remoteSha) {
        syncStatus({ state: 'error', lastError: 'Bundle SHA-256 mismatch' });
        return { ok: false, updated: false, error: 'Bundle SHA-256 mismatch', expected: remoteSha, actual: actualSha };
      }

      const releaseDir = path.join(resolvedStateDir, 'releases', remoteSha.slice(0, 12));
      unpackGatewayBundle(bundleBuf, releaseDir);
      if (activeOtaDownloads > 0) {
        logger.log?.(`[stackchan-supervisor] deferring hot-update swap while ${activeOtaDownloads} OTA download(s) are in progress...`);
        await waitForOtaDrain();
      }
      if (stopping) return { ok: false, updated: false, reason: 'stopping' };
      previousDir = activeDir; previousSha = activeSha; previousVersion = activeVersion;
      activeDir = releaseDir; activeSha = remoteSha; activeVersion = String(manifest.version || activeVersion).trim();
      pendingUpgrade = true;
      syncStatus({ state: 'updated', lastUpdatedAt: new Date().toISOString(), lastError: null });

      swapping = true;
      try { await stopChildGracefully(); } finally { swapping = false; }
      if (!stopping) spawnChild();
      return { ok: true, updated: true, version: activeVersion, sha256: activeSha, activeDir };
    } catch (err) {
      const message = err?.message || String(err);
      syncStatus({ state: 'error', lastError: message });
      logger.warn?.(`[stackchan-supervisor] update check failed: ${message}`);
      return { ok: false, updated: false, error: message };
    } finally {
      checking = false;
    }
  }

  function start() {
    stopping = false;
    if (!child) spawnChild();
    if (resolvedManifestUrl && !pollTimer && pollIntervalMs > 0) {
      pollTimer = setInterval(() => { void checkForUpdate(); }, Math.max(1000, Number(pollIntervalMs) || 300_000));
      pollTimer.unref?.();
    }
    return getState();
  }

  async function stop() {
    stopping = true;
    resolveOtaDrainWaiters();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    await stopChildGracefully();
  }

  const getState = () => ({ activeDir, activeSha, activeVersion, failedSha, pendingUpgrade, updateStatus: { ...updateStatus } });
  return { start, stop, checkForUpdate, getState };
}

function resolveManifestUrlFromEnv(env = process.env) {
  const explicit = String(env.STACKCHAN_MANIFEST_URL || '').trim();
  if (explicit) return explicit;
  const hubUrl = String(env.HUB_URL || '').trim().replace(/\/+$/, '');
  return hubUrl ? `${hubUrl}/releases/stackchan-gateway/manifest.json` : '';
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const supervisor = createGatewaySupervisor({
    manifestUrl: resolveManifestUrlFromEnv(process.env),
    currentDir: DEFAULT_GATEWAY_DIR,
    stateDir: process.env.STACKCHAN_STATE_DIR || DEFAULT_STATE_DIR,
    pollIntervalMs: Number(process.env.STACKCHAN_POLL_INTERVAL_MS || 5 * 60_000),
  });
  supervisor.start();
  const shutdown = async () => {
    await supervisor.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
