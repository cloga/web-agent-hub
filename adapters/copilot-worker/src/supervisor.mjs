import crypto from 'node:crypto';
import { execFile as execFileCb, spawn as spawnCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { matchesBaselineBundle } from '../../shared/releaseBundle.mjs';
import {
  normalizeReleaseSeq,
  pollReleaseManifest,
  resolveTrustedPublicKeys,
  scheduleDelayedReleasePrune,
} from '../../shared/releaseSignature.mjs';
import { fetchWithRetry, http1Fetch } from '../../shared/http1Fetch.mjs';
import { createUpgradeHealthTracker } from '../../shared/upgradeHealth.mjs';
import { createSupervisorMemoryWatchdog } from './memoryWatchdog.mjs';
import { buildCopilotWorkerBundle } from './releaseBundle.mjs';
import { isSafeRelativePath, mutateRuntimePointer } from './runtimePointer.mjs';

const execFileAsync = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_WORKER_ENTRY = path.join(__dirname, 'index.mjs');
const DEFAULT_RUNTIME_DIR = path.join(os.homedir(), '.copilot', 'web-agent-hub-runtime');
export const SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1;

function supportsSupervisorDelegation(entry) {
  const source = fs.readFileSync(entry, 'utf8');
  return /^export const SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1;\r?$/m.test(source);
}

async function defaultExecGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 60000,
    windowsHide: true,
  });
  return String(stdout || '').trim();
}

function readLocalPackageVersion(repoRoot) {
  try {
    const pkgPath = path.join(repoRoot, 'adapters', 'copilot-worker', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg.version || '').trim();
  } catch {
    return '';
  }
}

function resolveManifestUrl({ manifestUrl = '', hubUrl = '' } = {}) {
  const explicit = String(manifestUrl || '').trim();
  if (explicit) return explicit;
  const cleanHub = String(hubUrl || '').trim().replace(/\/+$/, '');
  if (!cleanHub) return '';
  return `${cleanHub}/releases/copilot-worker/manifest.json`;
}

function resolveBundleUrl(manifestUrl, manifest) {
  const raw = String((manifest && (manifest.bundleUrl || manifest.bundlePath)) || '').trim();
  if (!raw) throw new Error('Release manifest missing bundleUrl/bundlePath');
  if (/^https?:\/\//i.test(raw)) return raw;
  return new URL(raw, manifestUrl).toString();
}

export class CopilotWorkerSupervisor {
  constructor({
    repoRoot = DEFAULT_REPO_ROOT,
    workerEntry = DEFAULT_WORKER_ENTRY,
    runtimeDir = DEFAULT_RUNTIME_DIR,
    updateMode = '',
    manifestUrl = '',
    hubUrl = '',
    branch = 'main',
    autoUpdate = true,
    byTurnDrain = true,
    drainPollIntervalMs = 60_000,
    drainStallTimeoutMs = 45 * 60_000,
    drainMaxMissedProbes = 3,
    drainExitGraceMs = 5_000,
    drainHardCapMs,
    checkIntervalMs = 5 * 60 * 1000,
    initialCheckDelayMs = 15000,
    restartBaseDelayMs = 3000,
    restartMaxDelayMs = 30000,
    ipcTimeoutMs = 5000,
    ipcAttempts = 3,
    ipcRetryDelaysMs = [300, 800],
    activeSessionsMaxAgeMs = 60000,
    shutdownTimeoutMs = 15000,
    rollbackCrashThreshold = 3,
    rollbackWindowMs = 15000,
    env = process.env,
    selfPath = fileURLToPath(import.meta.url),
    exitImpl = (code) => process.exit(code),
    spawnImpl = spawnCb,
    execGit = null,
    fetchImpl = null,
    releasePublicKeys = null,
    pruneDelayMs = 60_000,
    memoryWatchdogIntervalMs,
    memoryWatchdogLimitMb,
    memoryWatchdogStrikes,
    readProcessMemoryBytesImpl,
    logger = console,
  } = {}) {
    this.repoRoot = (env && env.COPILOT_WORKER_REPO_ROOT) || repoRoot;
    this.selfPath = path.resolve(selfPath);
    this.selfSha256 = crypto.createHash('sha256').update(fs.readFileSync(this.selfPath)).digest('hex');
    this.supervisorVersion = readLocalPackageVersion(path.resolve(path.dirname(this.selfPath), '..', '..', '..'));
    this.exitImpl = exitImpl;
    this.workerEntry = workerEntry;
    this.runtimeDir = runtimeDir;
    this.branch = String(branch || 'main').trim() || 'main';
    this.autoUpdate = Boolean(autoUpdate);
    this.byTurnDrain = Boolean(byTurnDrain);
    this.drainPollIntervalMs = Math.max(1, Number(drainPollIntervalMs) || 60_000);
    this.drainStallTimeoutMs = Math.max(1, Number(drainStallTimeoutMs) || 45 * 60_000);
    this.drainMaxMissedProbes = Math.max(1, Math.floor(Number(drainMaxMissedProbes) || 3));
    this.drainExitGraceMs = Math.max(0, drainExitGraceMs);
    this.drainHardCapMs = Number(drainHardCapMs ?? env?.COPILOT_WORKER_DRAIN_HARD_CAP_MS ?? 0);
    if (!Number.isSafeInteger(this.drainHardCapMs) || this.drainHardCapMs < 0) {
      throw new RangeError('COPILOT_WORKER_DRAIN_HARD_CAP_MS must be a non-negative integer');
    }
    this.checkIntervalMs = Math.max(10000, Number(checkIntervalMs) || 300000);
    this.initialCheckDelayMs = Math.max(0, Number(initialCheckDelayMs) || 0);
    this.restartBaseDelayMs = Math.max(500, Number(restartBaseDelayMs) || 3000);
    this.restartMaxDelayMs = Math.max(this.restartBaseDelayMs, Number(restartMaxDelayMs) || 30000);
    this.ipcTimeoutMs = Math.max(1, Number(ipcTimeoutMs) || 5000);
    this.ipcAttempts = Math.min(10, Math.max(1, Math.trunc(Number(ipcAttempts) || 3)));
    this.ipcRetryDelaysMs = ipcRetryDelaysMs.map((ms) => Math.min(5000, Math.max(0, Number(ms) || 0)));
    this.activeSessionsMaxAgeMs = Math.min(60000, Math.max(1, Number(activeSessionsMaxAgeMs) || 60000));
    this.shutdownTimeoutMs = Math.max(1000, Number(shutdownTimeoutMs) || 15000);
    this.rollbackCrashThreshold = Math.max(1, Number(rollbackCrashThreshold) || 3);
    this.rollbackWindowMs = Math.max(1000, Number(rollbackWindowMs) || 15000);
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.execGit = execGit || defaultExecGit;
    this.fetchImpl = fetchImpl || http1Fetch;
    this.trustedReleaseKeys = resolveTrustedPublicKeys({ extraKeys: releasePublicKeys, env });
    this.pruneDelayMs = Math.max(0, Number(pruneDelayMs) || 0);
    this.manifestEtag = '';
    this.pruneHandle = null;
    this.logger = logger;
    this.memoryWatchdog = createSupervisorMemoryWatchdog(this, {
      intervalMs: memoryWatchdogIntervalMs,
      limitMb: memoryWatchdogLimitMb,
      strikes: memoryWatchdogStrikes,
      readMemoryBytes: readProcessMemoryBytesImpl,
      env,
      logger: this.logger,
    });

    const derivedManifest = resolveManifestUrl({
      manifestUrl: manifestUrl || env?.COPILOT_WORKER_RELEASE_URL || env?.COPILOT_HUB_RELEASE_MANIFEST_URL || '',
      hubUrl: hubUrl || env?.COPILOT_HUB_URL || env?.HUB_URL || env?.DSH_HUB_URL || '',
    });
    this.manifestUrl = derivedManifest;

    const explicitArgMode = String(updateMode || '').trim().toLowerCase();
    const envMode = String((env && env.COPILOT_WORKER_UPDATE_MODE) || '').trim().toLowerCase();
    if (explicitArgMode === 'http' || explicitArgMode === 'git') {
      this.updateMode = explicitArgMode;
    } else if (execGit && !manifestUrl && !fetchImpl) {
      // Backwards compatibility for callers/tests injecting custom execGit
      this.updateMode = 'git';
    } else if (envMode === 'http' || envMode === 'git') {
      this.updateMode = envMode;
    } else if (this.manifestUrl && typeof this.fetchImpl === 'function') {
      this.updateMode = 'http';
    } else {
      this.updateMode = 'git';
    }

    this.child = null;
    this.activeSessionsSnapshot = null;
    this.drainingChildren = new Map(); // child -> { sessionIds: string[], timer }
    this.stopped = false;
    this.restartingForUpdate = false;
    this.checkingUpdate = false;
    this.consecutiveFailures = 0;
    this.updateTimer = null;
    this.initialCheckTimer = null;
    this.restartTimer = null;
    this.supervisorUpgradeTimer = null;
    this.pendingSupervisorUpgrade = null;
    this.retrySupervisorUpgradeRequested = false;
    this.failedSupervisorReleaseDir = (env && env.COPILOT_SUPERVISOR_FAILED_RELEASE_DIR) || '';
    this.performingSupervisorUpgrade = false;
    this.spawnedVersion = '';
    this.spawnedGitSha = '';
    this._spawnedGitShaPromise = null;

    const ptr = this._readRuntimePointer();
    this.upgradeHealth = createUpgradeHealthTracker({ statePath: path.join(this.runtimeDir, 'upgrade-health.json') });
    this._activeUpgradeStage = 'check'; this._attemptStartedInCheck = false;
    this.updateStatus = {
      managed: true, mode: this.updateMode,
      currentVersion: (ptr && ptr.version) || readLocalPackageVersion(this.repoRoot) || '',
      currentSha: (ptr && ptr.sha256) ? String(ptr.sha256).slice(0, 12) : '',
      latestVersion: '', lastCheckedAt: '', lastResult: 'idle', lastError: '',
      supervisorVersion: this.supervisorVersion, supervisorSha: this.selfSha256.slice(0, 12),
      supervisorAutoUpdateCapable: Boolean(env && env.COPILOT_SUPERVISOR_TRAMPOLINE_VERSION),
      pendingSupervisorUpgrade: false,
      signatureStatus: this.trustedReleaseKeys.length > 0 ? 'pinned' : 'unpinned',
      currentSeq: normalizeReleaseSeq(ptr?.acceptedSeq || ptr?.seq) || 0,
      upgradeHealth: this.upgradeHealth.getSnapshot(),
    };
  }

  _pointerPath() {
    return path.join(this.runtimeDir, 'current.json');
  }

  _readRuntimePointer() {
    try {
      const raw = fs.readFileSync(this._pointerPath(), 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  _writeRuntimePointer(update) {
    return mutateRuntimePointer(this.runtimeDir, (pointer) => typeof update === 'function' ? update(pointer) : update);
  }

  _resolveActiveSpawnTarget() {
    if (this.updateMode === 'http') {
      const ptr = this._readRuntimePointer();
      if (ptr && ptr.activeReleaseDir && ptr.entry) {
        const candidate = path.join(ptr.activeReleaseDir, ptr.entry);
        if (fs.existsSync(candidate)) {
          return {
            entry: candidate,
            cwd: ptr.activeReleaseDir,
            version: ptr.version || '',
            sha256: ptr.sha256 || '',
            isRuntimeRelease: true,
          };
        }
      }
    }
    return {
      entry: this.workerEntry,
      cwd: this.repoRoot,
      version: readLocalPackageVersion(this.repoRoot) || '',
      sha256: '',
      isRuntimeRelease: false,
    };
  }

  _linkHostNodeModules(releaseDir) {
    const srcNm = path.join(this.repoRoot, 'adapters', 'copilot-worker', 'node_modules');
    const dstNm = path.join(releaseDir, 'adapters', 'copilot-worker', 'node_modules');
    if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return;
    try {
      fs.mkdirSync(path.dirname(dstNm), { recursive: true });
      fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // The SDK loader also resolves NODE_PATH explicitly when the link is unavailable.
    }
  }

  _pushStatusToChild(child = this.child) {
    this.updateStatus.upgradeHealth = this.upgradeHealth.getSnapshot();
    if (!child || !child.connected || typeof child.send !== 'function') return;
    try { child.send({ type: 'supervisor-status', updateStatus: { ...this.updateStatus } }); } catch {}
  }

  start() {
    this.stopped = false;
    this._spawnWorker();
    this._scheduleUpdateChecks();
    this.memoryWatchdog.start();
  }

  _scheduleUpdateChecks() {
    if (this.autoUpdate) {
      if (this.initialCheckDelayMs > 0) {
        this.initialCheckTimer = setTimeout(() => {
          this.initialCheckTimer = null;
          this.checkForUpdate().catch((err) => {
            this.logger.warn('[copilot-supervisor] initial update check failed:', err?.message || err);
          });
        }, this.initialCheckDelayMs);
        if (typeof this.initialCheckTimer.unref === 'function') this.initialCheckTimer.unref();
      }
      this.updateTimer = setInterval(() => {
        this.checkForUpdate().catch((err) => {
          this.logger.warn('[copilot-supervisor] update check failed:', err?.message || err);
        });
      }, this.checkIntervalMs);
      if (typeof this.updateTimer.unref === 'function') this.updateTimer.unref();
    }
  }

  async stop({ drainCurrent = false } = {}) {
    this.stopped = true;
    this.memoryWatchdog.stop();
    this.upgradeHealth.clearCommitWindow();
    if (this.initialCheckTimer) { clearTimeout(this.initialCheckTimer); this.initialCheckTimer = null; }
    if (this.updateTimer) { clearInterval(this.updateTimer); this.updateTimer = null; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    if (this.supervisorUpgradeTimer) {
      clearInterval(this.supervisorUpgradeTimer);
      this.supervisorUpgradeTimer = null;
    }
    if (this.pruneHandle) {
      this.pruneHandle.cancel();
      this.pruneHandle = null;
    }
    if (this.child) {
      await this._stopChildGracefully(this.child, { drain: drainCurrent });
    }
    if (this.drainingChildren.size > 0) {
      const entries = Array.from(this.drainingChildren.entries());
      this.drainingChildren.clear();
      await Promise.allSettled(entries.map(([c, info]) => {
        clearTimeout(info.timer);
        return info.stopping || this._stopChildGracefully(c);
      }));
    }
  }

  _getAllDrainingSessionIds() {
    const out = new Set();
    for (const info of this.drainingChildren.values()) {
      for (const sid of (info && info.sessionIds) || []) {
        if (sid) out.add(String(sid));
      }
    }
    return Array.from(out);
  }

  _pushDrainingSessionsToChild(child = this.child) {
    if (!child || !child.connected || typeof child.send !== 'function') return;
    try {
      child.send({ type: 'draining-sessions', sessionIds: this._getAllDrainingSessionIds() });
    } catch {}
  }

  _drainChild(oldChild, sessionIds = [], snapshotAt = 0) {
    if (!oldChild || oldChild.exitCode != null || oldChild.signalCode != null) return;
    if (this.child === oldChild) this.child = null;
    const cleanSids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).filter(Boolean).map(String)));
    const lastAt = Number.isFinite(snapshotAt) && snapshotAt > 0 ? snapshotAt : 0;
    const info = { sessionIds: cleanSids, lastAt, startedAt: Date.now(), misses: 0, idleSince: null, timer: null };
    this.drainingChildren.set(oldChild, info);
    if (oldChild.connected && typeof oldChild.send === 'function') {
      try {
        oldChild.send({ type: 'drain' });
      } catch (error) {
        this.logger.warn('[copilot-supervisor] could not send drain request:', error.message);
      }
    }
    this._scheduleDrainProbe(oldChild, info);
  }

  _scheduleDrainProbe(child, info) {
    if (this.stopped || this.drainingChildren.get(child) !== info) return;
    const until = (start, budget) => start + budget - Date.now();
    const delay = Math.min(this.drainPollIntervalMs,
      this.drainHardCapMs ? until(info.startedAt, this.drainHardCapMs) : Infinity,
      info.idleSince !== null ? until(info.idleSince, this.drainExitGraceMs) : Infinity);
    info.timer = setTimeout(async () => {
      const current = () => !this.stopped && this.drainingChildren.get(child) === info;
      if (!current()) return;
      const capExceeded = () => this.drainHardCapMs > 0 && until(info.startedAt, this.drainHardCapMs) <= 0;
      let reason = capExceeded() ? 'operator hard cap' : '';
      if (!reason) {
        let status;
        try {
          status = await this.queryWorkerStatus(child);
        } catch (error) {
          this.logger.warn('[copilot-supervisor] drain status probe failed:', error.message);
        }
        if (!current()) return;
        if (!status || !Number.isSafeInteger(status.activeTurns) || status.activeTurns < 0) {
          info.idleSince = null;
          if (++info.misses >= this.drainMaxMissedProbes) reason = 'consecutive IPC probe failures';
        } else {
          info.misses = 0;
          if (status.activeTurns === 0 && status.queuedTurns === 0) {
            info.idleSince ??= Date.now();
            if (until(info.idleSince, this.drainExitGraceMs) <= 0) reason = 'drained past exit grace';
          } else {
            info.idleSince = null;
            // Legacy workers cannot report approvals/tools; missing diagnostics are not proof of stall.
            if (status.activeTurns > 0 && status.hasLiveProgress === false
              && !(status.awaitingApprovalCount > 0 || status.inFlightToolCount > 0)
              && (status.activeTurns === 1 ? status.maxIdleMs >= this.drainStallTimeoutMs
                : status.turns?.length === status.activeTurns
                  && status.turns.every((turn) => turn.idleMs >= this.drainStallTimeoutMs))) {
              reason = 'all active turns stalled';
            }
          }
        }
        if (capExceeded()) reason = 'operator hard cap';
      }
      if (!reason) return this._scheduleDrainProbe(child, info);
      this.logger.info(`[copilot-supervisor] stopping draining worker: ${reason}`);
      info.stopping = this._stopChildGracefully(child).catch((error) => {
        this.logger.warn('[copilot-supervisor] failed to stop draining worker:', error.message);
      });
    }, Math.max(1, delay));
    info.timer.unref?.();
  }

  _rollbackRuntimeRelease(expectedReleaseDir = null) {
    let next;
    try {
      next = this._writeRuntimePointer((ptr) => {
        if (!ptr || (expectedReleaseDir && ptr.activeReleaseDir !== expectedReleaseDir)
          || !ptr.previousReleaseDir || !isSafeRelativePath(ptr.previousEntry)) return null;
        const prevCandidate = path.join(ptr.previousReleaseDir, ptr.previousEntry);
        if (!fs.existsSync(prevCandidate)) return null;
        const failedShas = [...new Set([
          ...(Array.isArray(ptr.failedShas) ? ptr.failedShas : []),
          String(ptr.sha256 || '').trim().toLowerCase(),
        ].filter(Boolean))].slice(-20);
        const restoredSeq = normalizeReleaseSeq(ptr.previousSeq) || 0;
        const restoredAcceptedSeq = normalizeReleaseSeq(ptr.previousAcceptedSeq || ptr.previousSeq) || 0;
        return {
          activeReleaseDir: ptr.previousReleaseDir,
          version: ptr.previousVersion || '',
          sha256: ptr.previousSha256 || '',
          seq: restoredSeq,
          acceptedSeq: restoredAcceptedSeq,
          failedShas,
          entry: ptr.previousEntry,
          supervisorEntry: ptr.previousSupervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs',
          previousSupervisorEntry: ptr.supervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs',
          ...(ptr.failedSupervisorReleaseDir ? { failedSupervisorReleaseDir: ptr.failedSupervisorReleaseDir } : {}),
          rolledBackFrom: ptr.version || '',
          updatedAt: new Date().toISOString(),
        };
      });
    } catch (error) {
      this.logger.error('[copilot-supervisor] worker rollback deferred:', error.message);
      return false;
    }
    if (!next) return false;
    this.manifestEtag = '';
    this.updateStatus.currentVersion = next.version || this.updateStatus.currentVersion;
    this.updateStatus.currentSha = next.sha256 ? String(next.sha256).slice(0, 12) : '';
    this.updateStatus.currentSeq = next.acceptedSeq || 0;
    this.updateStatus.lastResult = 'rolled-back';
    this.updateStatus.lastError = `新版本 v${next.rolledBackFrom || '?'} 连续启动失败，已自动回滚到 v${next.version || '上一版本'}`;
    this.upgradeHealth.recordRollback({ stage: 'health', errorCode: 'EARLY_EXIT', restoredVersion: next.version || '' });
    this.logger.error(`[copilot-supervisor] ${this.updateStatus.lastError}`);
    return true;
  }

  _spawnWorker() {
    if (this.stopped) return;
    const target = this._resolveActiveSpawnTarget();
    if (target.isRuntimeRelease) this._linkHostNodeModules(target.cwd);
    if (this.updateMode === 'http') {
      this.baselineBundle = null;
      if (!target.isRuntimeRelease && path.resolve(target.entry) === path.join(this.repoRoot, 'adapters', 'copilot-worker', 'src', 'index.mjs')) {
        try {
          const { sha256, uncompressedSha256 } = buildCopilotWorkerBundle(this.repoRoot);
          this.baselineBundle = { sha256, uncompressedSha256 };
        } catch (error) {
          this.logger.warn('[copilot-supervisor] Cannot fingerprint baseline worker:', error.message);
        }
      }
      this.updateStatus.currentSha = (target.sha256 || this.baselineBundle?.sha256 || '').slice(0, 12);
    }
    const hostNodeModules = path.join(this.repoRoot, 'adapters', 'copilot-worker', 'node_modules');
    const mergedNodePath = [hostNodeModules, this.env && this.env.NODE_PATH].filter(Boolean).join(path.delimiter);
    const drainingSids = this._getAllDrainingSessionIds();
    const childEnv = {
      ...this.env,
      ...(fs.existsSync(hostNodeModules) ? { NODE_PATH: mergedNodePath } : {}),
      COPILOT_WORKER_SUPERVISOR_MODE: this.updateMode,
      COPILOT_WORKER_RUNTIME_MODE: target.isRuntimeRelease ? 'http-release' : 'local-checkout',
      COPILOT_WORKER_AUTO_UPDATE: this.autoUpdate ? '1' : '0',
    };
    if (drainingSids.length > 0) {
      childEnv.COPILOT_WORKER_DRAINING_SESSIONS = drainingSids.join(',');
    } else {
      delete childEnv.COPILOT_WORKER_DRAINING_SESSIONS;
    }

    const child = this.spawnImpl(process.execPath, [target.entry], {
      cwd: target.cwd,
      env: childEnv,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      windowsHide: true,
    });
    if (child && target.isRuntimeRelease) child.__releaseDir = target.cwd;
    this.child = child;
    this.activeSessionsSnapshot = null;
    const spawnedAt = Date.now();
    this.spawnedVersion = target.version || readLocalPackageVersion(this.repoRoot) || '';
    this.spawnedGitSha = '';
    if (target.version) this.updateStatus.currentVersion = target.version;
    if (this.updateMode === 'git') {
      const capturePromise = Promise.resolve()
        .then(() => this.execGit(['rev-parse', 'HEAD'], this.repoRoot))
        .then((sha) => {
          const clean = String(sha || '').trim();
          if (this.child === child && clean) {
            this.spawnedGitSha = clean;
            this.updateStatus.currentSha = clean.slice(0, 12);
            this._pushStatusToChild(child);
          }
          return clean;
        })
        .catch(() => '');
      this._spawnedGitShaPromise = capturePromise;
    } else {
      this._spawnedGitShaPromise = null;
    }
    this.upgradeHealth.clearCommitWindow();
    if (target.isRuntimeRelease) {
      this.upgradeHealth.armCommitWindow({
        delayMs: this.rollbackWindowMs, targetVersion: target.version, targetSha: target.sha256,
        isStillActive: () => !this.stopped && this.child === child,
        onCommitted: () => this._pushStatusToChild(child),
      });
    }
    this._pushStatusToChild(child);

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'active-sessions') {
        const valid = Number.isInteger(msg.activeTurns) && msg.activeTurns >= 0
          && Number.isInteger(msg.queuedTurns) && msg.queuedTurns >= 0
          && Number.isFinite(msg.at) && msg.at <= Date.now()
          && Array.isArray(msg.sessionIds) && msg.sessionIds.every((sid) => typeof sid === 'string' && sid)
          && Array.isArray(msg.turns)
          && msg.turns.length === msg.activeTurns
          && msg.turns.every((turn) => turn && typeof turn.sessionId === 'string' && msg.sessionIds.includes(turn.sessionId))
          && (!(msg.activeTurns || msg.queuedTurns) || msg.sessionIds.length > 0);
        if (!valid) return;
        if (this.child === child) {
          if (this.activeSessionsSnapshot?.child === child && this.activeSessionsSnapshot.status.at > msg.at) return;
          this.activeSessionsSnapshot = { child, status: msg };
          if (msg.activeTurns === 0 && msg.queuedTurns === 0) this._retrySupervisorUpgrade();
        } else {
          const draining = this.drainingChildren.get(child);
          if (draining) {
            if (draining.lastAt && msg.at < draining.lastAt) return;
            draining.lastAt = msg.at;
            const nextSids = [...new Set(msg.sessionIds)];
            const prevSids = draining.sessionIds;
            draining.sessionIds = nextSids;
            const changed = prevSids.length !== nextSids.length
              || prevSids.some((sid, idx) => sid !== nextSids[idx]);
            if (changed) {
              this._pushDrainingSessionsToChild();
            }
          }
        }
        return;
      }
      if (msg.type === 'trigger-update') {
        this.checkForUpdate().catch((err) => {
          this.logger.warn('[copilot-supervisor] remote trigger-update failed:', err?.message || err);
        });
      }
    });

    child.on('exit', (code, signal) => {
      const drainingInfo = this.drainingChildren.get(child);
      if (drainingInfo) {
        if (drainingInfo.timer) clearTimeout(drainingInfo.timer);
        this.drainingChildren.delete(child);
        this._pushDrainingSessionsToChild();
        if (this.drainingChildren.size === 0) this._retrySupervisorUpgrade();
        return;
      }
      if (this.child === child) {
        this.upgradeHealth.clearCommitWindow();
        this.child = null; this.activeSessionsSnapshot = null;
      }
      else return;
      if (this.stopped) return;

      if (this.restartingForUpdate) {
        this.restartingForUpdate = false;
        this.consecutiveFailures = 0;
        this.logger.info('[copilot-supervisor] starting updated copilot-worker...');
        this._spawnWorker();
        return;
      }

      const uptimeMs = Date.now() - spawnedAt;
      if (uptimeMs > Math.max(60000, this.rollbackWindowMs)) {
        this.consecutiveFailures = 0;
      } else {
        this.consecutiveFailures += 1;
      }

      if (
        this.updateMode === 'http'
        && target.isRuntimeRelease
        && uptimeMs <= this.rollbackWindowMs
        && this.consecutiveFailures >= this.rollbackCrashThreshold
      ) {
        if (this._rollbackRuntimeRelease(target.cwd)) {
          this.consecutiveFailures = 0;
          this._spawnWorker();
          return;
        }
      }

      const delay = Math.min(
        this.restartMaxDelayMs,
        this.restartBaseDelayMs * Math.pow(2, Math.max(0, this.consecutiveFailures - 1)),
      );
      this.logger.warn(
        `[copilot-supervisor] worker exited (code=${code}, signal=${signal}); restarting in ${delay}ms`,
      );
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this._spawnWorker();
      }, delay);
    });

    child.on('error', (err) => {
      this.logger.error('[copilot-supervisor] worker spawn error:', err?.message || err);
    });
  }

  async queryWorkerStatus(child = this.child) {
    for (let attempt = 0; attempt < this.ipcAttempts; attempt += 1) {
      if (!child?.connected) return null;
      const status = await this._queryWorkerStatusOnce(child);
      if (status) return status;
      if (attempt + 1 < this.ipcAttempts && child.connected) {
        const delay = this.ipcRetryDelaysMs[Math.min(attempt, this.ipcRetryDelaysMs.length - 1)] || 0;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return null;
  }

  _freshActiveSessions(child) {
    const cached = this.activeSessionsSnapshot;
    if (!this.byTurnDrain || !child?.connected || child !== this.child || cached?.child !== child) return null;
    const ageMs = Date.now() - cached.status.at;
    return ageMs >= 0 && ageMs < this.activeSessionsMaxAgeMs ? cached.status : null;
  }

  _queryWorkerStatusOnce(child) {
    if (!child || !child.connected || typeof child.send !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof child.off === 'function') child.off('message', onMsg);
        else if (typeof child.removeListener === 'function') child.removeListener('message', onMsg);
        resolve(val);
      };
      const onMsg = (msg) => {
        if (msg && msg.type === 'status') done({ ...msg, at: Date.now() });
      };
      const timer = setTimeout(() => done(null), this.ipcTimeoutMs);
      child.on('message', onMsg);
      try {
        child.send({ type: 'status' }, (err) => {
          if (err) done(null);
        });
      } catch {
        done(null);
      }
    });
  }

  _stopChildGracefully(child, { drain = false } = {}) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        child.removeListener('exit', onExit);
        if (err) reject(err);
        else resolve();
      };
      const onExit = () => finish();
      child.once('exit', onExit);
      // A late-admitted turn must finish even if the earlier idle response raced it.
      const killTimer = drain ? null : setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        finish();
      }, this.shutdownTimeoutMs);

      if (child.connected && typeof child.send === 'function') {
        try {
          child.send({ type: drain ? 'drain' : 'graceful-shutdown' }, (err) => {
            if (err && drain) finish(err);
          });
          return;
        } catch (err) {
          if (drain) { finish(err); return; }
        }
      }
      if (drain) { finish(new Error('Cannot safely drain worker: IPC disconnected')); return; }
      try { child.kill('SIGTERM'); } catch {}
    });
  }

  async _checkWorkerIdle(meta = {}) {
    if (!this.child) return { idle: true };
    const st = await this.queryWorkerStatus(this.child);
    if (!st) {
      this.logger.warn('[copilot-supervisor] unable to verify worker idle state; deferring update.');
      return { idle: false, result: { status: 'deferred', reason: 'status-unavailable', ...meta } };
    }
    if ((st.activeTurns || 0) > 0 || (st.queuedTurns || 0) > 0) {
      const turns = Array.isArray(st.turns) ? st.turns : [];
      const turnIds = turns.map((t) => t && t.turnId).filter(Boolean).slice(0, 5);
      const maxActiveMs = Number(st.maxActiveMs) || 0;
      const maxIdleMs = Number(st.maxIdleMs) || 0;
      const diagParts = [];
      if (maxActiveMs > 0) diagParts.push(`maxActive=${Math.round(maxActiveMs / 1000)}s`);
      if (maxIdleMs > 0) diagParts.push(`maxIdle=${Math.round(maxIdleMs / 1000)}s`);
      if (turnIds.length > 0) diagParts.push(`turnIds=${turnIds.join(',')}`);
      const diagSuffix = diagParts.length > 0 ? ` (${diagParts.join(', ')})` : '';
      this.logger.info(
        `[copilot-supervisor] update ready, deferring while activeTurns=${st.activeTurns}, queuedTurns=${st.queuedTurns}${diagSuffix}.`,
      );
      return {
        idle: false,
        result: {
          status: 'deferred',
          reason: 'active-turns',
          activeTurns: st.activeTurns || 0,
          queuedTurns: st.queuedTurns || 0,
          ...(maxActiveMs > 0 ? { maxActiveMs } : {}),
          ...(maxIdleMs > 0 ? { maxIdleMs } : {}),
          ...(turnIds.length > 0 ? { turnIds } : {}),
          ...meta,
        },
      };
    }
    return { idle: true };
  }

  async _checkForHttpUpdate() {
    if (!this.manifestUrl || typeof this.fetchImpl !== 'function') {
      return { status: 'error', reason: 'manifest-url-missing' };
    }
    const ptr = this._readRuntimePointer();
    const currentSha = String((ptr && ptr.sha256) || '').trim().toLowerCase();
    const currentVer = String((ptr && ptr.version) || this.updateStatus.currentVersion || '').trim();
    const acceptedSeq = normalizeReleaseSeq(ptr?.acceptedSeq || ptr?.seq) || 0;
    const failedShas = new Set(Array.isArray(ptr?.failedShas) ? ptr.failedShas.map((s) => String(s || '').toLowerCase()).filter(Boolean) : []);

    const fetched = await pollReleaseManifest({
      fetchImpl: this.fetchImpl,
      manifestUrl: this.manifestUrl,
      etag: this.manifestEtag,
      trustedKeys: this.trustedReleaseKeys,
      acceptedSeq,
      resolveActiveSha: (m, rSha) => currentSha || (!ptr?.activeReleaseDir && currentVer === String(m?.version || '').trim() && matchesBaselineBundle(this.baselineBundle, { ...m, sha256: rSha }) ? rSha : ''),
    });
    if (!fetched.ok) {
      this.manifestEtag = '';
      if (fetched.status === 'signature-missing' || fetched.status === 'signature-invalid' || fetched.status === 'unknown-key') {
        this.updateStatus.signatureStatus = fetched.status;
      }
      if (fetched.reason === 'rollback-detected' || fetched.reason === 'invalid-seq') {
        this.logger.warn(`[copilot-supervisor] rejected manifest: ${fetched.error}`);
      }
      return { status: 'error', reason: fetched.reason || 'manifest-fetch-failed', error: fetched.error };
    }
    if (fetched.notModified) {
      this.manifestEtag = fetched.etag || this.manifestEtag;
      return { status: 'up-to-date', notModified: true, version: currentVer, sha256: currentSha };
    }
    const { manifest, remoteSha, seqCheck } = fetched;
    this.updateStatus.signatureStatus = fetched.signature?.status || (this.trustedReleaseKeys.length > 0 ? 'verified' : 'unpinned');
    const remoteVersion = String((manifest && manifest.version) || '').trim();
    if (!remoteVersion || !/^[0-9a-f]{64}$/.test(remoteSha)) {
      this.manifestEtag = '';
      return { status: 'error', reason: 'invalid-manifest' };
    }
    this.updateStatus.latestVersion = remoteVersion;

    if (failedShas.has(remoteSha)) {
      this.manifestEtag = fetched.etag || '';
      return { status: 'skipped', reason: 'previously-failed', version: remoteVersion, sha256: remoteSha };
    }

    const baselineMatches = !currentSha && !ptr?.activeReleaseDir && currentVer === remoteVersion
      && matchesBaselineBundle(this.baselineBundle, { ...manifest, sha256: remoteSha });
    if (currentSha === remoteSha || baselineMatches) {
      if (baselineMatches) this.updateStatus.currentSha = remoteSha.slice(0, 12);
      if (seqCheck.seq > acceptedSeq && ptr?.activeReleaseDir) {
        this._writeRuntimePointer((prevPtr) => (prevPtr?.sha256 === currentSha ? { ...prevPtr, seq: seqCheck.seq, acceptedSeq: seqCheck.seq } : null));
        this.updateStatus.currentSeq = seqCheck.seq;
      }
      this.manifestEtag = fetched.etag || '';
      return { status: 'up-to-date', version: currentVer || remoteVersion, sha256: remoteSha };
    }
    this.manifestEtag = '';
    this._attemptStartedInCheck = true;
    this.upgradeHealth.beginAttempt({ fromVersion: currentVer, toVersion: remoteVersion, fromSha: currentSha, toSha: remoteSha, stage: 'download' });
    this._activeUpgradeStage = 'download';

    let workerStatus = null;
    let statusFromCache = false;
    const statusChild = this.child;
    if (statusChild) {
      workerStatus = await this.queryWorkerStatus(statusChild);
      if (!workerStatus) {
        workerStatus = this._freshActiveSessions(statusChild);
        statusFromCache = Boolean(workerStatus);
        if (statusFromCache) {
          this.logger.warn('[copilot-supervisor] status IPC retries exhausted; using fresh current-worker active-sessions snapshot for by-turn drain.');
        }
      }
      if (!workerStatus) {
        this.logger.warn('[copilot-supervisor] unable to verify worker status; deferring update.');
        this.upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
        return { status: 'deferred', reason: 'status-unavailable', from: currentVer, to: remoteVersion };
      }
      const busy = (workerStatus.activeTurns || 0) > 0 || (workerStatus.queuedTurns || 0) > 0;
      if (busy && (!this.byTurnDrain || !this.child.connected)) {
        const idleCheck = await this._checkWorkerIdle({ from: currentVer, to: remoteVersion });
        if (!idleCheck.idle) { this.upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' }); return idleCheck.result; }
      }
    }

    const remoteUncompressedSha = String((manifest && manifest.uncompressedSha256) || '').trim().toLowerCase();
    const bundleUrl = resolveBundleUrl(this.manifestUrl, manifest);
    const bundleRes = await fetchWithRetry(this.fetchImpl, `${bundleUrl}${bundleUrl.includes('?') ? '&' : '?'}_t=${Date.now()}`, { headers: { 'Accept-Encoding': 'identity' } });
    const rawBuffer = Buffer.from(await bundleRes.arrayBuffer());
    this.upgradeHealth.recordStage('download', 'succeeded'); this._activeUpgradeStage = 'verify';
    const actualSha = crypto.createHash('sha256').update(rawBuffer).digest('hex');
    const isGzip = rawBuffer.length >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b;
    let jsonText = '';
    if (actualSha === remoteSha && isGzip) {
      jsonText = zlib.gunzipSync(rawBuffer).toString('utf8');
    } else if (!isGzip && /^[0-9a-f]{64}$/.test(remoteUncompressedSha) && actualSha === remoteUncompressedSha) {
      jsonText = rawBuffer.toString('utf8');
    } else {
      this.upgradeHealth.recordStage('verify', 'failed', { errorCode: 'SHA_MISMATCH' });
      return { status: 'error', reason: 'sha256-mismatch', expected: remoteSha, actual: actualSha };
    }
    this.upgradeHealth.recordStage('verify', 'succeeded'); this._activeUpgradeStage = 'stage'; this.upgradeHealth.recordStage('stage', 'in_progress');
    const bundle = JSON.parse(jsonText);
    if (!bundle || typeof bundle.files !== 'object' || !bundle.entry || !isSafeRelativePath(bundle.entry)) {
      this.upgradeHealth.recordStage('stage', 'failed', { errorCode: 'MANIFEST_INVALID' }); return { status: 'error', reason: 'invalid-bundle' };
    }
    const supervisorEntry = manifest.supervisorEntry || bundle.supervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs';
    if (!isSafeRelativePath(supervisorEntry)) {
      this.upgradeHealth.recordStage('stage', 'failed', { errorCode: 'MANIFEST_INVALID' }); return { status: 'error', reason: 'invalid-supervisor-entry' };
    }

    const releasesRoot = path.join(this.runtimeDir, 'releases');
    fs.mkdirSync(releasesRoot, { recursive: true });
    const safeVer = remoteVersion.replace(/[^0-9A-Za-z._-]/g, '_');
    const releaseDir = path.join(releasesRoot, `v${safeVer}-${remoteSha.slice(0, 8)}`);
    if (!fs.existsSync(path.join(releaseDir, bundle.entry))) {
      const tmpDir = path.join(releasesRoot, `.tmp-${process.pid}-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        for (const [rel, content] of Object.entries(bundle.files)) {
          if (!isSafeRelativePath(rel) || typeof content !== 'string') {
            throw new Error(`Unsafe or invalid bundle file entry: ${rel}`);
          }
          const dest = path.join(tmpDir, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, content, 'utf8');
        }
        if (fs.existsSync(releaseDir)) {
          fs.rmSync(releaseDir, { recursive: true, force: true });
        }
        fs.renameSync(tmpDir, releaseDir);
      } catch (err) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
    }

    this._linkHostNodeModules(releaseDir);
    this.upgradeHealth.recordStage('stage', 'succeeded'); this._activeUpgradeStage = 'apply';

    if (this.child !== statusChild) {
      this.upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
      return { status: 'deferred', reason: 'status-unavailable', from: currentVer, to: remoteVersion };
    }
    if (statusFromCache) {
      workerStatus = this._freshActiveSessions(statusChild);
      if (!workerStatus) {
        this.upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
        return { status: 'deferred', reason: 'status-unavailable', from: currentVer, to: remoteVersion };
      }
    } else {
      const latestSnapshot = this._freshActiveSessions(statusChild);
      if (latestSnapshot && latestSnapshot.at >= workerStatus.at) {
        workerStatus = {
          ...latestSnapshot,
          sessionIds: [...new Set([
            ...(workerStatus.sessionIds || []),
            ...(workerStatus.turns || []).map((turn) => turn?.sessionId),
            ...latestSnapshot.sessionIds,
          ].filter(Boolean))],
        };
        statusFromCache = true;
      }
    }
    const nextSeq = seqCheck.seq || acceptedSeq;
    const nextPtr = this._writeRuntimePointer((prevPtr) => {
      if (JSON.stringify(prevPtr) !== JSON.stringify(ptr)) return null;
      return {
        activeReleaseDir: releaseDir,
        version: remoteVersion,
        sha256: remoteSha,
        seq: nextSeq,
        acceptedSeq: nextSeq,
        ...(Array.isArray(prevPtr?.failedShas) && prevPtr.failedShas.length ? { failedShas: prevPtr.failedShas.slice(-20) } : {}),
        entry: bundle.entry,
        supervisorEntry,
        ...(prevPtr && prevPtr.failedSupervisorReleaseDir ? { failedSupervisorReleaseDir: prevPtr.failedSupervisorReleaseDir } : {}),
        ...(prevPtr && prevPtr.activeReleaseDir && prevPtr.activeReleaseDir !== releaseDir
          ? {
              previousReleaseDir: prevPtr.activeReleaseDir,
              previousVersion: prevPtr.version || '',
              previousSha256: prevPtr.sha256 || '',
              previousSeq: normalizeReleaseSeq(prevPtr.seq) || 0,
              previousAcceptedSeq: normalizeReleaseSeq(prevPtr.acceptedSeq || prevPtr.seq) || 0,
              previousEntry: prevPtr.entry || '',
              previousSupervisorEntry: prevPtr.supervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs',
            }
          : {}),
        updatedAt: new Date().toISOString(),
      };
    });
    if (!nextPtr) {
      this.upgradeHealth.recordStage('apply', 'deferred', { errorCode: 'BUSY_DEFERRED' });
      return { status: 'deferred', reason: 'runtime-pointer-changed', from: currentVer, to: remoteVersion };
    }
    this.manifestEtag = fetched.etag || '';
    this.updateStatus.currentSeq = nextSeq;
    if (this.pruneHandle) this.pruneHandle.cancel();
    this.pruneHandle = scheduleDelayedReleasePrune({
      releasesDir: releasesRoot,
      keepDirs: [releaseDir, nextPtr.previousReleaseDir],
      getKeepDirs: () => {
        const livePtr = this._readRuntimePointer();
        return [releaseDir, livePtr?.activeReleaseDir || '', livePtr?.previousReleaseDir || '', ...Array.from(this.drainingChildren.keys()).map((c) => c?.__releaseDir || '')];
      },
      delayMs: this.pruneDelayMs,
      logger: this.logger,
    });
    this.upgradeHealth.recordStage('apply', 'succeeded');
    this._activeUpgradeStage = 'handoff';
    this.logger.info(`[copilot-supervisor] applying HTTP release v${remoteVersion} (${remoteSha.slice(0, 8)}) -> ${releaseDir}`);
    const isBusy = Boolean(workerStatus && ((workerStatus.activeTurns || 0) > 0 || (workerStatus.queuedTurns || 0) > 0));
    let drained = false;
    if (this.child && (isBusy || statusFromCache) && this.byTurnDrain && this.child.connected) {
      this.upgradeHealth.recordStage('drain', 'in_progress');
      const turns = Array.isArray(workerStatus.turns) ? workerStatus.turns : [];
      const latestSnapshot = this._freshActiveSessions(this.child);
      const drainingSessionIds = [...new Set([...(workerStatus.sessionIds || []), ...turns.map((t) => t && t.sessionId), ...(latestSnapshot?.sessionIds || [])].filter(Boolean))];
      this.logger.info(`[copilot-supervisor] draining old worker (${workerStatus.activeTurns || 0} active turns) while spawning v${remoteVersion} immediately.`);
      const snapshotAt = Math.max(Number(workerStatus?.at) || 0, Number(latestSnapshot?.at) || 0);
      this._drainChild(this.child, drainingSessionIds, snapshotAt);
      drained = true;
      this.upgradeHealth.recordStage('handoff', 'in_progress');
      if (!this.stopped) this._spawnWorker();
    } else if (this.child) {
      this.upgradeHealth.recordStage('handoff', 'in_progress');
      this.restartingForUpdate = true;
      await this._stopChildGracefully(this.child);
    } else if (!this.stopped) {
      this.upgradeHealth.recordStage('handoff', 'in_progress');
      this._spawnWorker();
    }
    return {
      status: 'updated',
      mode: 'http',
      drained,
      from: currentVer,
      to: remoteVersion,
      sha256: remoteSha,
      ...(drained ? { drainingTurns: workerStatus.activeTurns || 0 } : {}),
    };
  }

  async _checkForGitUpdate() {
    if (this._spawnedGitShaPromise) {
      await this._spawnedGitShaPromise;
    }
    await this.execGit(['fetch', 'origin', this.branch, '--quiet'], this.repoRoot);
    const localSha = await this.execGit(['rev-parse', 'HEAD'], this.repoRoot);
    const remoteSha = await this.execGit(['rev-parse', `origin/${this.branch}`], this.repoRoot);
    const diskVersion = readLocalPackageVersion(this.repoRoot);

    const needsPull = Boolean(remoteSha && localSha !== remoteSha);
    const shaDrifted = Boolean(this.child && this.spawnedGitSha && localSha && this.spawnedGitSha !== localSha);
    const versionDrifted = Boolean(this.child && this.spawnedVersion && diskVersion && this.spawnedVersion !== diskVersion);
    const needsLocalRestart = !needsPull && (shaDrifted || versionDrifted);

    if (!needsPull && !needsLocalRestart) {
      return { status: 'up-to-date', sha: localSha, ...(diskVersion ? { version: diskVersion } : {}) };
    }

    const dirty = await this.execGit(['status', '--porcelain', '--untracked-files=no'], this.repoRoot);
    if (dirty) {
      this.logger.warn('[copilot-supervisor] update available but working tree is dirty; skipping auto-update.');
      return { status: 'skipped', reason: 'dirty-worktree', localSha, remoteSha };
    }

    const fromRef = needsLocalRestart ? (this.spawnedGitSha || this.spawnedVersion || localSha) : localSha;
    const toRef = needsPull ? remoteSha : (localSha || diskVersion);
    const idleCheck = await this._checkWorkerIdle({ localSha, remoteSha, from: fromRef, to: toRef });
    if (!idleCheck.idle) return idleCheck.result;

    if (needsPull) {
      this.logger.info(
        `[copilot-supervisor] applying update ${localSha.slice(0, 7)} -> ${remoteSha.slice(0, 7)} (fast-forward)...`,
      );
      await this.execGit(['pull', '--ff-only', 'origin', this.branch], this.repoRoot);
    } else {
      const driftDetail = shaDrifted
        ? `HEAD ${this.spawnedGitSha.slice(0, 7)} -> ${localSha.slice(0, 7)}`
        : `version ${this.spawnedVersion} -> ${diskVersion}`;
      this.logger.info(
        `[copilot-supervisor] detected running worker drift (${driftDetail}); restarting worker to load updated code...`,
      );
    }

    if (this.child) {
      this.restartingForUpdate = true;
      await this._stopChildGracefully(this.child);
    } else if (!this.stopped) {
      this._spawnWorker();
    }
    const updatedVersion = readLocalPackageVersion(this.repoRoot) || diskVersion;
    return {
      status: 'updated',
      mode: 'git',
      reason: needsLocalRestart ? 'local-drift' : 'remote-pull',
      from: fromRef,
      to: toRef,
      ...(updatedVersion ? { version: updatedVersion } : {}),
    };
  }

  async checkForUpdate() {
    if (this.stopped || this.checkingUpdate || this.performingSupervisorUpgrade) return { status: 'skipped', reason: 'busy-or-stopped' };
    this.checkingUpdate = true;
    this._activeUpgradeStage = 'check'; this._attemptStartedInCheck = false;
    try {
      const result = this.updateMode === 'http'
        ? await this._checkForHttpUpdate()
        : await this._checkForGitUpdate();
      this.updateStatus.lastCheckedAt = new Date().toISOString();
      this.updateStatus.lastResult = result.status || 'unknown';
      this.updateStatus.lastError = result.status === 'error' || result.status === 'skipped' || result.status === 'deferred'
        ? String(result.reason || '')
        : '';
      if (result.status === 'updated') {
        if (result.version) {
          this.updateStatus.currentVersion = result.version;
        } else if (result.to && result.mode === 'http') {
          this.updateStatus.currentVersion = result.to;
        }
        if (result.sha256) {
          this.updateStatus.currentSha = String(result.sha256).slice(0, 12);
        } else if (result.mode === 'git' && result.to) {
          this.updateStatus.currentSha = String(result.to).slice(0, 12);
        }
      }
      this._pushStatusToChild();
      return result;
    } catch (err) {
      if (this._attemptStartedInCheck) this.upgradeHealth.recordError(this._activeUpgradeStage || 'check', err);
      this.updateStatus.lastCheckedAt = new Date().toISOString();
      this.updateStatus.lastResult = 'error';
      this.updateStatus.lastError = String((err && err.message) || err || 'update failed').slice(0, 200);
      this._pushStatusToChild();
      return { status: 'error', reason: this.updateStatus.lastError };
    } finally {
      this.checkingUpdate = false;
      if (!this.stopped) {
        try {
          this._detectSupervisorUpgrade();
          await this._tryPerformSupervisorUpgrade();
        } catch (err) {
          this.logger.error('[copilot-supervisor] supervisor upgrade failed:', err?.message || err);
          this.updateStatus.lastError = String(err?.message || err).slice(0, 200);
          this._pushStatusToChild();
        }
      }
    }
  }

  _detectSupervisorUpgrade() {
    let targetPath = this.selfPath;
    let targetVersion = readLocalPackageVersion(path.resolve(path.dirname(this.selfPath), '..', '..', '..'));
    if (this.updateMode === 'http') {
      const ptr = this._readRuntimePointer();
      const entry = ptr?.supervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs';
      if (!ptr?.activeReleaseDir || ptr.activeReleaseDir === ptr.failedSupervisorReleaseDir
        || ptr.activeReleaseDir === this.failedSupervisorReleaseDir || !isSafeRelativePath(entry)) {
        this._setPendingSupervisorUpgrade(null);
        return;
      }
      targetPath = path.resolve(ptr.activeReleaseDir, entry);
      targetVersion = ptr.version || '';
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      this._setPendingSupervisorUpgrade(null);
      return;
    }
    if (this.updateMode === 'http' && !supportsSupervisorDelegation(targetPath)) {
      this._setPendingSupervisorUpgrade(null);
      return;
    }
    const targetSha = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
    this._setPendingSupervisorUpgrade(targetSha === this.selfSha256 ? null : { targetPath, targetVersion, targetSha });
  }

  _setPendingSupervisorUpgrade(pending) {
    this.pendingSupervisorUpgrade = pending;
    this.updateStatus.pendingSupervisorUpgrade = Boolean(pending);
    if (pending && !this.supervisorUpgradeTimer && !this.stopped) {
      this.supervisorUpgradeTimer = setInterval(() => this._retrySupervisorUpgrade(), 10000);
      this.supervisorUpgradeTimer.unref();
      this.logger.info(`[copilot-supervisor] supervisor upgrade pending -> ${pending.targetVersion || pending.targetSha.slice(0, 12)}; waiting for all workers to become idle.`);
    } else if (!pending && this.supervisorUpgradeTimer) {
      clearInterval(this.supervisorUpgradeTimer);
      this.supervisorUpgradeTimer = null;
    }
    this._pushStatusToChild();
  }

  _retrySupervisorUpgrade() {
    if (!this.pendingSupervisorUpgrade) return;
    if (this.performingSupervisorUpgrade) {
      this.retrySupervisorUpgradeRequested = true;
      return;
    }
    this._tryPerformSupervisorUpgrade().catch((err) => {
      this.logger.error('[copilot-supervisor] supervisor handover failed:', err?.message || err);
    });
  }

  async _tryPerformSupervisorUpgrade() {
    if (!this.pendingSupervisorUpgrade || !this.updateStatus.supervisorAutoUpdateCapable
      || this.stopped || this.checkingUpdate || this.performingSupervisorUpgrade || this.drainingChildren.size !== 0) return false;
    this.performingSupervisorUpgrade = true;
    try {
      const child = this.child;
      const beforeQuery = this.activeSessionsSnapshot;
      if (child) {
        const status = await this.queryWorkerStatus(child);
        if (!status || status.activeTurns !== 0 || status.queuedTurns !== 0) return false;
      }
      if (this.updateMode === 'git'
        && await this.execGit(['status', '--porcelain', '--untracked-files=no'], this.repoRoot)) {
        this.logger.warn('[copilot-supervisor] working tree is dirty; deferring supervisor handover.');
        return false;
      }
      if (this.stopped || this.checkingUpdate || this.child !== child || this.drainingChildren.size !== 0) return false;
      const latest = this.activeSessionsSnapshot;
      if (latest !== beforeQuery && latest?.child === child
        && (latest.status.activeTurns !== 0 || latest.status.queuedTurns !== 0)) return false;
      // Re-resolve the pointer/hash after the asynchronous status query (rollback may have changed it).
      this._detectSupervisorUpgrade();
      if (!this.pendingSupervisorUpgrade) return false;
      this.stopped = true;
      try {
        await this.stop({ drainCurrent: true });
      } catch (err) {
        this.stopped = false;
        if (!this.child) this._spawnWorker();
        this._scheduleUpdateChecks();
        this._setPendingSupervisorUpgrade(this.pendingSupervisorUpgrade);
        throw err;
      }
      this.logger.info(`[copilot-supervisor] all workers idle; handing supervisor over to ${this.pendingSupervisorUpgrade.targetPath} (exit ${EXIT_CODE_SUPERVISOR_RESTART}).`);
      this.exitImpl(EXIT_CODE_SUPERVISOR_RESTART);
      return true;
    } finally {
      this.performingSupervisorUpgrade = false;
      if (this.retrySupervisorUpgradeRequested) {
        this.retrySupervisorUpgradeRequested = false;
        if (!this.stopped) this._retrySupervisorUpgrade();
      }
    }
  }
}

export const EXIT_CODE_SUPERVISOR_RESTART = 75;

export class SupervisorTrampoline {
  constructor({
    env = process.env,
    repoRoot = env.COPILOT_WORKER_REPO_ROOT || DEFAULT_REPO_ROOT,
    runtimeDir = env.COPILOT_WORKER_RUNTIME_DIR || DEFAULT_RUNTIME_DIR,
    spawnImpl = spawnCb,
    exitImpl = (code) => process.exit(code),
    now = Date.now,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    restartBaseDelayMs = 1000,
    restartMaxDelayMs = 30000,
    restartStormThreshold = 5,
    restartStormWindowMs = 60000,
    restartStormDelayMs = 10000,
    rollbackCrashThreshold = 3,
    rollbackWindowMs = 15000,
    logger = console,
  } = {}) {
    Object.assign(this, {
      env, repoRoot, runtimeDir, spawnImpl, exitImpl, now, setTimeoutImpl, clearTimeoutImpl,
      restartBaseDelayMs, restartMaxDelayMs, restartStormThreshold, restartStormWindowMs,
      restartStormDelayMs, rollbackCrashThreshold, rollbackWindowMs, logger,
    });
    this.child = null;
    this.stopped = false;
    this.restartTimer = null;
    this.restartRequests = [];
    this.failures = 0;
    this.shortCrashes = 0;
    this.crashReleaseDir = '';
    this.exited = false;
    this.failedSupervisorReleaseDir = '';
  }

  _readPointer() {
    try {
      const pointer = JSON.parse(fs.readFileSync(path.join(this.runtimeDir, 'current.json'), 'utf8'));
      return pointer && typeof pointer === 'object' && !Array.isArray(pointer) ? pointer : null;
    } catch {
      return null;
    }
  }

  _releaseEntry(releaseDir, entry = 'adapters/copilot-worker/src/supervisor.mjs') {
    if (typeof releaseDir !== 'string' || !path.isAbsolute(releaseDir) || !isSafeRelativePath(entry)) return null;
    try {
      const candidate = path.join(releaseDir, ...entry.split(/[\\/]+/));
      const relative = path.relative(fs.realpathSync(releaseDir), fs.realpathSync(candidate));
      if (!isSafeRelativePath(relative) || !fs.statSync(candidate).isFile()) return null;
      return candidate;
    } catch {
      return null;
    }
  }

  _resolveTarget() {
    const pointer = this._readPointer();
    if (String(this.env.COPILOT_WORKER_UPDATE_MODE || '').trim().toLowerCase() !== 'git' &&
        pointer && pointer.activeReleaseDir !== pointer.failedSupervisorReleaseDir
        && pointer.activeReleaseDir !== this.failedSupervisorReleaseDir) {
      const entry = this._releaseEntry(pointer.activeReleaseDir, pointer.supervisorEntry);
      if (entry && supportsSupervisorDelegation(entry)) {
        return { entry, cwd: pointer.activeReleaseDir, releaseDir: pointer.activeReleaseDir };
      }
      if (entry) this.logger.warn('[copilot-trampoline] release supervisor lacks delegation protocol v1; using local supervisor.');
    }
    return { entry: fileURLToPath(import.meta.url), cwd: this.repoRoot, releaseDir: '' };
  }

  _rollback(failedReleaseDir) {
    this.failedSupervisorReleaseDir = failedReleaseDir;
    try {
      const next = mutateRuntimePointer(this.runtimeDir, (pointer) => {
        if (!pointer || pointer.activeReleaseDir !== failedReleaseDir) return null;
        const previousSupervisor = this._releaseEntry(pointer.previousReleaseDir, pointer.previousSupervisorEntry);
        const previousWorker = this._releaseEntry(pointer.previousReleaseDir, pointer.previousEntry || '');
        const usable = pointer.previousReleaseDir !== failedReleaseDir && previousSupervisor && previousWorker
          && supportsSupervisorDelegation(previousSupervisor);
        const failedShas = [...new Set([
          ...(Array.isArray(pointer.failedShas) ? pointer.failedShas : []),
          String(pointer.sha256 || '').trim().toLowerCase(),
        ].filter(Boolean))].slice(-20);
        return {
          ...pointer,
          ...(failedShas.length ? { failedShas } : {}),
          ...(usable ? {
            activeReleaseDir: pointer.previousReleaseDir,
            supervisorEntry: pointer.previousSupervisorEntry || 'adapters/copilot-worker/src/supervisor.mjs',
            entry: pointer.previousEntry,
            version: pointer.previousVersion || '',
            sha256: pointer.previousSha256 || '',
            seq: normalizeReleaseSeq(pointer.previousSeq) || 0,
            acceptedSeq: normalizeReleaseSeq(pointer.previousAcceptedSeq || pointer.previousSeq) || 0,
            rolledBackFrom: pointer.version || '',
          } : {}),
          failedSupervisorReleaseDir: failedReleaseDir,
          updatedAt: new Date(this.now()).toISOString(),
        };
      });
      if (next) {
        createUpgradeHealthTracker({ statePath: path.join(this.runtimeDir, 'upgrade-health.json') })
          .recordRollback({ stage: 'handoff', errorCode: 'EARLY_EXIT', restoredVersion: next.version || '' });
        this.logger.warn(`[copilot-trampoline] supervisor release failed; ${next.activeReleaseDir !== failedReleaseDir ? 'rolled back' : 'using local supervisor'}: ${failedReleaseDir}`);
      }
    } catch (error) {
      this.logger.warn(`[copilot-trampoline] could not persist supervisor rollback: ${error.message}`);
    }
  }

  _exit(code) {
    if (this.exited) return;
    this.exited = true;
    this.stopped = true;
    this.resolveStop?.();
    this.exitImpl(code);
  }

  _scheduleRestart(delay) {
    if (this.stopped) return;
    if (delay === 0) {
      this._spawn();
      return;
    }
    this.restartTimer = this.setTimeoutImpl(() => {
      this.restartTimer = null;
      if (!this.stopped) this._spawn();
    }, delay);
  }

  _spawn() {
    if (this.stopped) return;
    const target = this._resolveTarget();
    const started = this.now();
    let settled = false;
    let child;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      if (this.child === child) this.child = null;
      if (this.stopped) {
        this._exit(0);
        return;
      }
      if (code === 0 && !signal) {
        this._exit(0);
        return;
      }
      if (code === EXIT_CODE_SUPERVISOR_RESTART && !signal) {
        this.failures = 0;
        this.shortCrashes = 0;
        const time = this.now();
        this.restartRequests = this.restartRequests.filter((at) => time - at < this.restartStormWindowMs);
        this.restartRequests.push(time);
        const storm = this.restartRequests.length >= this.restartStormThreshold;
        if (storm) this.logger.warn('[copilot-trampoline] supervisor restart storm; backing off before retry.');
        this._scheduleRestart(storm ? this.restartStormDelayMs : 0);
        return;
      }
      const shortLived = this.now() - started <= this.rollbackWindowMs;
      this.failures = shortLived ? this.failures + 1 : 1;
      this.shortCrashes = shortLived && target.releaseDir === this.crashReleaseDir ? this.shortCrashes + 1 : (shortLived ? 1 : 0);
      this.crashReleaseDir = target.releaseDir;
      if (target.releaseDir && this.shortCrashes >= this.rollbackCrashThreshold) {
        this._rollback(target.releaseDir);
        this.shortCrashes = 0;
      }
      this._scheduleRestart(Math.min(this.restartMaxDelayMs, this.restartBaseDelayMs * 2 ** Math.min(this.failures - 1, 20)));
    };
    try {
      child = this.spawnImpl(process.execPath, [target.entry], {
        cwd: target.cwd,
        env: {
          ...this.env,
          COPILOT_WORKER_REPO_ROOT: this.env.COPILOT_WORKER_REPO_ROOT || this.repoRoot,
          COPILOT_WORKER_RUNTIME_DIR: this.runtimeDir,
          COPILOT_SUPERVISOR_DELEGATED: '1',
          COPILOT_SUPERVISOR_TRAMPOLINE_VERSION: '1',
          COPILOT_SUPERVISOR_FAILED_RELEASE_DIR: this.failedSupervisorReleaseDir,
        },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        windowsHide: true,
      });
      this.child = child;
      child.once('error', () => finish(null, 'spawn-error'));
      child.once('exit', finish);
    } catch {
      finish(null, 'spawn-error');
    }
  }

  start() {
    if (!this.child && !this.restartTimer && !this.stopped) this._spawn();
    return this;
  }

  stop(signal = 'SIGTERM') {
    if (this.stopPromise) return this.stopPromise;
    if (this.exited) return Promise.resolve();
    this.stopped = true;
    this.stopPromise = new Promise((resolve) => { this.resolveStop = resolve; });
    if (this.restartTimer) {
      this.clearTimeoutImpl(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.child) {
      this._exit(0);
      return this.stopPromise;
    }
    const child = this.child;
    const kill = () => {
      if (this.child === child) {
        try { child.kill(signal); } catch {}
      }
    };
    if (child.connected && typeof child.send === 'function') {
      try {
        child.send({ type: 'supervisor.shutdown', signal }, (error) => { if (error) kill(); });
      } catch {
        kill();
      }
    } else {
      kill();
    }
    return this.stopPromise;
  }
}

export function createSupervisorFromEnv(env = process.env, overrides = {}) {
  return new CopilotWorkerSupervisor({
    branch: env.COPILOT_WORKER_UPDATE_BRANCH || 'main',
    updateMode: env.COPILOT_WORKER_UPDATE_MODE || '',
    runtimeDir: env.COPILOT_WORKER_RUNTIME_DIR || DEFAULT_RUNTIME_DIR,
    autoUpdate: env.COPILOT_WORKER_AUTO_UPDATE !== '0',
    checkIntervalMs: Number(env.COPILOT_WORKER_UPDATE_INTERVAL_MS || 300000),
    env,
    ...overrides,
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain && process.env.NODE_ENV !== 'test') {
  const delegated = process.env.COPILOT_SUPERVISOR_DELEGATED === '1';
  const supervisor = delegated
    ? createSupervisorFromEnv(process.env)
    : new SupervisorTrampoline({ env: process.env });
  supervisor.start();
  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    supervisor.stop(signal).finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (delegated) {
    process.on('message', (message) => {
      if (message?.type === 'supervisor.shutdown') shutdown(message.signal || 'SIGTERM');
    });
    process.on('disconnect', () => shutdown('SIGTERM'));
  }
}
