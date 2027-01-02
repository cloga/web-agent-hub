import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isSafeRelativePath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || rel.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.length > 0 && parts.every((p) => p !== '' && p !== '.' && p !== '..');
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

export function readPackageVersion(dir, fallback = '0.1.0') {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return String(pkg.version || fallback).trim() || fallback;
  } catch {
    return fallback;
  }
}

function isPathInside(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function loadPersistedActiveRelease(resolvedStateDir) {
  const activeStateFile = path.join(resolvedStateDir, 'active.json');
  try {
    if (!fs.existsSync(activeStateFile)) return null;
    const raw = JSON.parse(fs.readFileSync(activeStateFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.activeDir !== 'string' || !raw.activeDir.trim()) return null;
    const candidateDir = path.resolve(raw.activeDir);
    if (!isPathInside(resolvedStateDir, candidateDir)) return null;
    const entryPath = path.join(candidateDir, 'src', 'index.mjs');
    if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) return null;
    const realStateDir = fs.realpathSync(resolvedStateDir);
    const realCandidateDir = fs.realpathSync(candidateDir);
    const realEntryPath = fs.realpathSync(entryPath);
    if (!isPathInside(realStateDir, realCandidateDir) || !isPathInside(realCandidateDir, realEntryPath)) return null;
    const rawSha = String(raw.activeSha || '').trim().toLowerCase();
    const activeSha = SHA256_RE.test(rawSha) ? rawSha : '';
    const activeVersion = String(raw.activeVersion || readPackageVersion(candidateDir)).trim();
    const activeSeq = Number.isSafeInteger(raw.activeSeq) && raw.activeSeq > 0 ? raw.activeSeq : 0;
    const acceptedSeq = Number.isSafeInteger(raw.acceptedSeq) && raw.acceptedSeq > 0 ? raw.acceptedSeq : activeSeq;
    return { activeDir: candidateDir, activeSha, activeVersion, activeSeq, acceptedSeq };
  } catch {
    return null;
  }
}

export function persistActiveReleaseFile(resolvedStateDir, activeStateFile, { activeDir, activeSha, activeVersion, activeSeq, acceptedSeq }, logger = console) {
  let tmpFile = '';
  try {
    fs.mkdirSync(resolvedStateDir, { recursive: true });
    const payload = JSON.stringify({
      activeDir, activeSha, activeVersion, activeSeq, acceptedSeq,
      updatedAt: new Date().toISOString(),
    }, null, 2);
    tmpFile = `${activeStateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, activeStateFile);
  } catch (err) {
    if (tmpFile) { try { fs.rmSync(tmpFile, { force: true }); } catch {} }
    logger.warn?.(`[stackchan-supervisor] failed to persist active.json: ${err?.message || err}`);
  }
}

export const DEVICE_STATE_CONTROL_PATHS = new Set([
  '/control/music',
  '/control/vision-watch',
  '/control/vision-watch/start',
  '/control/vision-watch/control',
  '/control/doa',
  '/control/tv/play',
]);
export const FORWARDABLE_CONTROL_PATHS = new Set([
  '/control/speak',
  '/control/photo',
  '/control/show-image',
  '/control/move-head',
  '/control/led',
  '/control/volume',
  '/control/emote',
  '/control/mode',
  '/control/camera/stream',
  ...DEVICE_STATE_CONTROL_PATHS,
]);
const ALLOWED_RETIRE_POLICIES = new Set(['preserve', 'idle_migrate', 'restart']);
const DEFAULT_RETIRE_IDLE_MIGRATE_MS = 30_000;
const MAX_RETIRE_IDLE_MIGRATE_MS = 24 * 60 * 60_000;

export function normalizeRetirePolicy(raw = 'idle_migrate') {
  const clean = String(raw ?? 'idle_migrate').trim().toLowerCase() || 'idle_migrate';
  if (!ALLOWED_RETIRE_POLICIES.has(clean)) {
    throw new Error('retirePolicy must be preserve, idle_migrate, or restart');
  }
  return clean;
}

export function resolveRetireIdleMigrateMs(raw, fallback = DEFAULT_RETIRE_IDLE_MIGRATE_MS) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 100
    ? Math.min(MAX_RETIRE_IDLE_MIGRATE_MS, Math.floor(parsed))
    : fallback;
}

export function buildRollingUpdatePayload(edgeProxy, retirement) {
  const stats = edgeProxy.getStats();
  const drainingPort = retirement.hasChild() ? retirement.getPort() : 0;
  const drainingHwCount = drainingPort > 0
    ? (stats.hardwareTunnelPorts || []).filter((p) => p === drainingPort).length
    : 0;
  // Keep HTTP frame reads routable even if the retiring child owns no hardware sockets.
  const retiring = drainingPort > 0
    ? { host: '127.0.0.1', port: drainingPort }
    : null;
  const drainingBackend = drainingHwCount > 0 ? retiring : null;
  edgeProxy.setDrainingTarget?.(retiring);
  return {
    cutovers: stats.cutovers,
    lastCutoverAt: stats.lastCutoverAt,
    devices: stats.devices,
    retirement: retirement.getState(),
    drainingBackend,
  };
}

export function createRollingStatusController(initialUpdateStatus = null, initialRelayLifecycle = null) {
  let liveUpdateStatus = initialUpdateStatus && typeof initialUpdateStatus === 'object' && !Array.isArray(initialUpdateStatus)
    ? { ...initialUpdateStatus }
    : initialUpdateStatus;
  let liveRelayLifecycle = initialRelayLifecycle && typeof initialRelayLifecycle === 'object' && !Array.isArray(initialRelayLifecycle)
    ? { ...initialRelayLifecycle }
    : null;
  let rollingUpdate = liveUpdateStatus?.rollingUpdate && typeof liveUpdateStatus.rollingUpdate === 'object' && !Array.isArray(liveUpdateStatus.rollingUpdate)
    ? liveUpdateStatus.rollingUpdate
    : null;
  let lastSeq = 0;

  function apply(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const hasSeq = Number.isSafeInteger(msg.seq) && msg.seq > 0;
    if (hasSeq) {
      if (msg.seq < lastSeq) return false;
      if (msg.seq === lastSeq && msg.type === 'rolling_state') return false;
      lastSeq = msg.seq;
    }
    if (msg.updateStatus && typeof msg.updateStatus === 'object' && !Array.isArray(msg.updateStatus)) {
      liveUpdateStatus = { ...msg.updateStatus };
      if (msg.rollingUpdate === undefined && msg.updateStatus.rollingUpdate && typeof msg.updateStatus.rollingUpdate === 'object' && !Array.isArray(msg.updateStatus.rollingUpdate)) {
        rollingUpdate = msg.updateStatus.rollingUpdate;
      }
    }
    if (msg.relayLifecycle && typeof msg.relayLifecycle === 'object' && !Array.isArray(msg.relayLifecycle)) {
      liveRelayLifecycle = { ...msg.relayLifecycle };
    }
    if (msg.rollingUpdate !== undefined) {
      rollingUpdate = msg.rollingUpdate && typeof msg.rollingUpdate === 'object' && !Array.isArray(msg.rollingUpdate)
        ? msg.rollingUpdate
        : null;
    }
    return true;
  }

  function getUpdateStatus() {
    if (!rollingUpdate) return liveUpdateStatus;
    return {
      ...(liveUpdateStatus && typeof liveUpdateStatus === 'object' ? liveUpdateStatus : {}),
      rollingUpdate: {
        ...rollingUpdate,
        devices: Array.isArray(rollingUpdate.devices)
          ? rollingUpdate.devices.map((info) => ({
            ...info,
            disconnectedMs: info.connected ? 0 : (info.disconnectedAtMs > 0 ? Math.max(0, Date.now() - info.disconnectedAtMs) : 0),
          }))
          : [],
      },
    };
  }

  function getPreservedDevices() {
    return Array.isArray(rollingUpdate?.devices)
      ? rollingUpdate.devices.filter((info) => info && info.connected && info.status === 'preserved')
      : [];
  }

  function getDrainingBackend() {
    return rollingUpdate?.drainingBackend || null;
  }

  function getRelayLifecycle() {
    return liveRelayLifecycle ? { ...liveRelayLifecycle } : null;
  }

  return {
    apply,
    getUpdateStatus,
    getPreservedDevices,
    getDrainingBackend,
    getRelayLifecycle,
    getLastSeq: () => lastSeq,
  };
}

export function sanitizeRollingUpdateSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const devices = Array.isArray(raw.devices)
    ? raw.devices.slice(0, 64).map((d) => {
      if (!d || typeof d !== 'object') return null;
      const deviceId = String(d.deviceId || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 64);
      if (!deviceId) return null;
      return {
        deviceId,
        connected: Boolean(d.connected),
        status: String(d.status || (d.connected ? 'online' : 'reconnecting')).slice(0, 24),
        ...(Number.isInteger(Number(d.port)) && Number(d.port) > 0 ? { port: Number(d.port) } : {}),
        reconnectCount: Math.max(0, Math.floor(Number(d.reconnectCount) || 0)),
        disconnectedMs: Math.max(0, Math.floor(Number(d.disconnectedMs) || 0)),
        lastDisconnectDurationMs: d.lastDisconnectDurationMs !== null && d.lastDisconnectDurationMs !== undefined
          ? Math.max(0, Math.floor(Number(d.lastDisconnectDurationMs) || 0))
          : null,
        ...(d.connectedAt ? { connectedAt: String(d.connectedAt).slice(0, 40) } : {}),
        ...(d.disconnectedAt ? { disconnectedAt: String(d.disconnectedAt).slice(0, 40) } : {}),
      };
    }).filter(Boolean)
    : [];
  const retirement = raw.retirement && typeof raw.retirement === 'object' && !Array.isArray(raw.retirement)
    ? {
      state: String(raw.retirement.state || '').slice(0, 24),
      ...(Number.isInteger(Number(raw.retirement.port)) && Number(raw.retirement.port) > 0 ? { port: Number(raw.retirement.port) } : {}),
      ...(raw.retirement.startedAt ? { startedAt: String(raw.retirement.startedAt).slice(0, 40) } : {}),
      ...(raw.retirement.deadlineAt ? { deadlineAt: String(raw.retirement.deadlineAt).slice(0, 40) } : {}),
      ...(raw.retirement.finishedAt ? { finishedAt: String(raw.retirement.finishedAt).slice(0, 40) } : {}),
      ...(raw.retirement.policy ? { policy: String(raw.retirement.policy).slice(0, 24) } : {}),
      connectedDevices: Math.max(0, Math.floor(Number(raw.retirement.connectedDevices) || 0)),
    }
    : null;
  return {
    cutovers: Math.max(0, Math.floor(Number(raw.cutovers) || 0)),
    ...(raw.lastCutoverAt ? { lastCutoverAt: String(raw.lastCutoverAt).slice(0, 40) } : {}),
    retirement,
    devices,
  };
}

export function queryGatewayActivity(proc, { timeoutMs = 600, otaDownloads = 0 } = {}) {
  const fallback = () => ({ supported: false, busy: otaDownloads > 0, reasons: otaDownloads > 0 ? ['ota_download'] : [] });
  if (proc?.exitCode != null || proc?.signalCode != null) {
    return Promise.resolve({ supported: true, exited: true, busy: false, reasons: [], connectedDevices: 0 });
  }
  if (!proc || typeof proc.send !== 'function' || proc.connected === false) return Promise.resolve(fallback());
  const requestId = crypto.randomBytes(6).toString('hex');
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.off?.('message', onMsg);
      proc.off?.('exit', onExit);
      resolve(res);
    };
    const onMsg = (msg) => {
      if (!msg || typeof msg !== 'object' || msg.type !== 'activity_state') return;
      if (msg.requestId && msg.requestId !== requestId) return;
      const reasons = Array.isArray(msg.reasons) ? msg.reasons.map(String) : [];
      finish({
        supported: true,
        busy: Boolean(msg.busy || otaDownloads > 0),
        reasons,
        connectedDevices: Math.max(0, Math.floor(Number(msg.connectedDevices) || 0)),
      });
    };
    const onExit = () => finish({ supported: true, exited: true, busy: false, reasons: [], connectedDevices: 0 });
    proc.on?.('message', onMsg);
    proc.once?.('exit', onExit);
    const timer = setTimeout(() => finish(fallback()), Math.max(50, Number(timeoutMs) || 600));
    timer.unref?.();
    if (proc.connected === false) { finish(fallback()); return; }
    try { proc.send({ type: 'query_activity', requestId }, (err) => { if (err) finish(fallback()); }); }
    catch { finish(fallback()); }
  });
}

export function mergePreservedConnectedDevices(localDevices = [], preservedDevices = [], { defaultPipelineMode = 'agent' } = {}) {
  const local = Array.isArray(localDevices) ? localDevices : [];
  const preserved = Array.isArray(preservedDevices) ? preservedDevices : [];
  if (preserved.length === 0) return local;
  const seen = new Set(local.map((d) => String(d?.deviceId || '').trim()).filter(Boolean));
  const out = [...local];
  for (const d of preserved) {
    const deviceId = String(d?.deviceId || '').trim();
    if (!deviceId || !d.connected || d.status !== 'preserved' || seen.has(deviceId)) continue;
    seen.add(deviceId);
    out.push({
      deviceId,
      mode: 'auto',
      pipelineMode: defaultPipelineMode,
      pipelineModeOverride: null,
      listening: false,
      protocolVersion: null,
      usesStackChanFrames: null,
      firmwareVersion: '',
      supportedEmotions: [],
      audioFormat: '',
      audioSampleRate: 16000,
      audioFrameDurationMs: 60,
      transportRoute: 'lan',
      uplinkFrames: 0,
      downlinkPackets: 0,
      lastVadReason: '',
      lastSeenAt: d.connectedAt || new Date().toISOString(),
      preservedOnDrainingChild: true,
      backendPort: Number(d.port) || 0,
    });
  }
  return out;
}

export async function forwardControlToDrainingChild({
  drainingBackend,
  controlPath,
  payload = {},
  method = 'POST',
  query,
  controlToken = '',
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
  logger = null,
} = {}) {
  if (!drainingBackend || typeof drainingBackend !== 'object' || typeof fetchImpl !== 'function') return null;
  if (!FORWARDABLE_CONTROL_PATHS.has(controlPath)) return null;
  if (method !== 'POST' && method !== 'GET') return null;
  if (payload && typeof payload === 'object' && payload.__drainForwarded === true) return null;
  const host = String(drainingBackend.host || '127.0.0.1').trim();
  const port = Number(drainingBackend.port);
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const cleanPayload = {};
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [k, v] of Object.entries(payload)) {
      if (k === 'signal' || k === 'audio' || k === '__drainForwarded' || typeof v === 'function') continue;
      cleanPayload[k] = v;
    }
  }
  const safeTimeout = Math.max(200, Math.min(60_000, Number(timeoutMs) || 20_000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Draining child forward timed out after ${safeTimeout}ms`)), safeTimeout);
  timer.unref?.();
  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-stackchan-drain-forward': '1',
      ...(controlToken ? { Authorization: `Bearer ${controlToken}` } : {}),
    };
    const url = new URL(`http://127.0.0.1:${port}${controlPath}`);
    if (method === 'GET') url.search = new URLSearchParams(query).toString();
    const res = await fetchImpl(url.href, {
      method,
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(cleanPayload) } : {}),
      signal: controller.signal,
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  } catch (err) {
    logger?.warn?.(`[stackchan-gateway] draining child forward ${controlPath} failed: ${err?.message || err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createGatewayRetirement({
  timeoutMs,
  policy,
  pollIntervalMs,
  busyGraceMs = 30_000,
  idleMigrateMs = DEFAULT_RETIRE_IDLE_MIGRATE_MS,
  canMigrate = () => true,
  queryActivity,
  getConnectedCount,
  stopProc,
  onChange,
  logger,
}) {
  let child = null;
  let childPort = 0;
  let childMeta = null;
  let deadlineMs = 0;
  let hardDeadlineMs = 0;
  let idleSinceMs = 0;
  let timer = null;
  let state = null;
  let stopPromise = null;
  let exitListener = null;

  const isAlive = (proc) => Boolean(proc && proc.exitCode == null && proc.signalCode == null);

  function detachExit(proc) {
    if (proc && exitListener) {
      proc.off?.('exit', exitListener);
    }
    exitListener = null;
  }

  function finishProc(proc, nextState = 'retired') {
    if (child !== proc) return;
    detachExit(proc);
    child = null;
    childPort = 0;
    childMeta = null;
    deadlineMs = 0;
    hardDeadlineMs = 0;
    idleSinceMs = 0;
    if (timer) { clearTimeout(timer); timer = null; }
    state = { ...state, state: nextState, finishedAt: new Date().toISOString(), connectedDevices: 0 };
    onChange?.();
  }

  async function executeStop(proc, stateLabel) {
    if (child !== proc) return;
    if (timer) { clearTimeout(timer); timer = null; }
    if (stopPromise) {
      await stopPromise;
      return;
    }
    state.state = stateLabel;
    onChange?.();
    logger?.log?.(`[stackchan-supervisor] retiring previous child: ${stateLabel}, hardware=${state.connectedDevices}`);
    const stopping = Promise.resolve(stopProc(proc, { sendDrainFirst: true }));
    stopPromise = stopping;
    try {
      await stopping;
    } finally {
      if (stopPromise === stopping) stopPromise = null;
    }
    finishProc(proc, 'retired');
  }

  function start(proc, port, meta = {}) {
    if (!proc) return;
    if (child) throw new Error('Previous gateway child is still draining');
    child = proc;
    childPort = Number(port) || 0;
    childMeta = {
      releaseDir: String(meta?.releaseDir || ''),
      sha: String(meta?.sha || ''),
      version: String(meta?.version || ''),
    };
    const parsedTimeout = Number(timeoutMs);
    const safeTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 100 ? parsedTimeout : 30 * 60_000;
    const parsedGrace = Number(busyGraceMs);
    const safeBusyGraceMs = Math.min(
      safeTimeoutMs,
      Number.isFinite(parsedGrace) && parsedGrace >= 100 ? parsedGrace : 30_000,
    );
    const safeIdleMigrateMs = resolveRetireIdleMigrateMs(idleMigrateMs);
    const now = Date.now();
    deadlineMs = now + safeTimeoutMs;
    hardDeadlineMs = deadlineMs + safeBusyGraceMs;
    idleSinceMs = 0;
    const initialConnected = Math.max(0, Number(getConnectedCount(childPort)) || 0);
    state = {
      state: 'draining',
      port: childPort,
      startedAt: new Date(now).toISOString(),
      deadlineAt: new Date(deadlineMs).toISOString(),
      policy,
      connectedDevices: initialConnected,
    };
    if (typeof proc.send === 'function' && proc.connected !== false) {
      try {
        proc.send({ type: 'begin_retirement' }, (err) => {
          if (err) logger?.warn?.(`[stackchan-supervisor] retirement IPC failed: ${err?.message || err}`);
        });
      } catch (err) { logger?.warn?.(`[stackchan-supervisor] retirement IPC failed: ${err?.message || err}`); }
    }
    onChange?.();

    exitListener = () => finishProc(proc, 'retired');
    proc.once?.('exit', exitListener);

    const poll = async () => {
      timer = null;
      if (child !== proc || stopPromise) return;
      const activity = await queryActivity(proc);
      if (child !== proc || stopPromise) return;
      const prevState = state.state;
      const prevConnected = state.connectedDevices;
      const connectedDevices = Math.max(
        Math.max(0, Number(getConnectedCount(childPort)) || 0),
        Math.max(0, Number(activity.connectedDevices) || 0),
      );
      state.connectedDevices = connectedDevices;
      const nowMs = Date.now();
      const expired = nowMs >= deadlineMs;
      const idleAndEmpty = connectedDevices === 0 && !activity.busy && (activity.supported || expired);
      const forcedRestart = expired && policy === 'restart' && (!activity.busy || nowMs >= hardDeadlineMs);

      if (activity.supported && !activity.busy) {
        if (!idleSinceMs) idleSinceMs = nowMs;
      } else {
        idleSinceMs = 0;
      }
      const canIdleMigrate = !activity.exited
        && policy === 'idle_migrate'
        && connectedDevices > 0
        && idleSinceMs > 0
        && (nowMs - idleSinceMs) >= safeIdleMigrateMs
        && Boolean(canMigrate());

      if (activity.exited || idleAndEmpty || forcedRestart || canIdleMigrate) {
        const stateLabel = activity.exited || idleAndEmpty
          ? 'retiring'
          : (canIdleMigrate ? 'migrating' : (forcedRestart && connectedDevices > 0 ? 'restarting' : 'retiring'));
        await executeStop(proc, stateLabel);
        return;
      }

      state.state = expired ? 'retained' : 'draining';
      if (state.state !== prevState || state.connectedDevices !== prevConnected) {
        onChange?.();
      }
      timer = setTimeout(() => { void poll(); }, Math.max(20, Number(pollIntervalMs) || 500));
      timer.unref?.();
    };
    void poll();
  }

  function reclaimIfMatches({ releaseDir = '', sha = '' } = {}) {
    const proc = child;
    if (!proc || stopPromise || !isAlive(proc)) return null;
    if (releaseDir && childMeta?.releaseDir && childMeta.releaseDir !== releaseDir) return null;
    if (sha && childMeta?.sha && childMeta.sha !== sha) return null;
    const port = childPort;
    const meta = childMeta ? { ...childMeta } : {};
    detachExit(proc);
    if (timer) { clearTimeout(timer); timer = null; }
    child = null;
    childPort = 0;
    childMeta = null;
    deadlineMs = 0;
    hardDeadlineMs = 0;
    idleSinceMs = 0;
    state = state ? { ...state, state: 'reclaimed', finishedAt: new Date().toISOString() } : null;
    onChange?.();
    return { proc, port, ...meta };
  }

  async function retireNow() {
    const proc = child;
    if (!proc) return true;
    if (stopPromise) {
      await stopPromise;
      return !child;
    }
    const parsedGrace = Number(busyGraceMs);
    const graceCapMs = Math.min(
      Math.max(100, Number(timeoutMs) || 30_000),
      Number.isFinite(parsedGrace) && parsedGrace >= 100 ? parsedGrace : 30_000,
    );
    const graceEnd = Date.now() + graceCapMs;
    while (child === proc && !stopPromise && isAlive(proc)) {
      const activity = await queryActivity(proc);
      if (child !== proc || stopPromise) return !child;
      state.connectedDevices = Math.max(
        Math.max(0, Number(getConnectedCount(childPort)) || 0),
        Math.max(0, Number(activity.connectedDevices) || 0),
      );
      if (activity.exited) break;
      if ((policy === 'preserve' || policy === 'idle_migrate') && (!activity.supported || activity.busy)) return false;
      if (!activity.busy || Date.now() >= graceEnd) break;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.max(20, Number(pollIntervalMs) || 200));
        t.unref?.();
      });
    }
    if (child === proc) {
      const stopLabel = state.connectedDevices > 0
        ? (policy === 'idle_migrate' ? 'migrating' : 'restarting')
        : 'retiring';
      await executeStop(proc, stopLabel);
    }
    return !child;
  }

  async function stop() {
    if (timer) { clearTimeout(timer); timer = null; }
    const pendingStop = stopPromise;
    const proc = child;
    detachExit(proc);
    child = null;
    childPort = 0;
    childMeta = null;
    deadlineMs = 0;
    hardDeadlineMs = 0;
    idleSinceMs = 0;
    if (pendingStop) {
      await pendingStop;
      return;
    }
    if (proc) {
      await stopProc(proc, { sendDrainFirst: true });
      if (state && state.state !== 'retired') {
        state = { ...state, state: 'retired', finishedAt: new Date().toISOString(), connectedDevices: 0 };
      }
    }
  }

  return {
    start,
    stop,
    retireNow,
    reclaimIfMatches,
    hasChild: () => Boolean(child),
    getPort: () => childPort,
    getReleaseDir: () => childMeta?.releaseDir || '',
    isExpired: () => Boolean(child && deadlineMs > 0 && Date.now() >= deadlineMs),
    getState: () => (state ? { ...state } : null),
  };
}

export function activateStandbyChildIpc(proc, { activateTimeoutMs = 3000, extraPayload = {} } = {}) {
  if (!proc || typeof proc.send !== 'function') return Promise.resolve({ ok: true });
  if (proc.exitCode != null || proc.signalCode != null) {
    return Promise.resolve({ ok: false, error: 'Standby exited before activate' });
  }
  const waitMs = Math.max(100, Number(activateTimeoutMs) || 3000);
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.off?.('message', onMsg);
      proc.off?.('exit', onExit);
      resolve(res);
    };
    const onMsg = (msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'gateway_activated') finish({ ok: true });
    };
    const onExit = (code, signal) => finish({ ok: false, error: `Standby exited during activate (code=${code}, signal=${signal || 'none'})` });
    proc.on?.('message', onMsg);
    proc.once?.('exit', onExit);
    const timer = setTimeout(() => finish({ ok: false, error: `Standby activate timed out after ${waitMs}ms` }), waitMs);
    timer.unref?.();
    if (proc.connected === false) { finish({ ok: false, error: 'activate_ipc_closed' }); return; }
    try {
      proc.send({ type: 'activate', ...extraPayload }, (err) => {
        if (err) finish({ ok: false, error: err?.message || 'activate_ipc_failed' });
      });
    } catch (err) { finish({ ok: false, error: err?.message || 'activate_ipc_failed' }); }
  });
}
