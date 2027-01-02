import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { matchesBaselineBundle } from '../../shared/releaseBundle.mjs';
import {
  normalizeReleaseSeq,
  pollReleaseManifest,
  resolveTrustedPublicKeys,
  scheduleDelayedReleasePrune,
} from '../../shared/releaseSignature.mjs';
import { http1Fetch } from '../../shared/http1Fetch.mjs';
import { normalizeShaSet, resolveReleaseManifestUrl } from '../../shared/updateManifest.mjs';
import { classifyUpgradeError, createUpgradeHealthTracker } from '../../shared/upgradeHealth.mjs';
import { disposeAgentHandles } from './agentHandles.mjs';
import {
  DSH_PLUGIN_BUNDLE_FORMAT, DSH_PLUGIN_MANIFEST_FORMAT,
  compareSemver, parseSemverTuple, readBaselineBundle, resolveBundleUrl, verifyAndExtractDshBundle,
} from './bundleExtract.mjs';
export { DSH_PLUGIN_BUNDLE_FORMAT, DSH_PLUGIN_MANIFEST_FORMAT, compareSemver, parseSemverTuple, verifyAndExtractDshBundle };
export const DEFAULT_RUNTIME_DIR = path.join(os.homedir(), '.dsh', 'web-agent-hub-runtime');
const DEFAULT_FETCH_TIMEOUT_MS = 30000;
const MAX_FAILED_SHAS = 20;

export function shouldEnableHotUpdate(config = {}, env = process.env) {
  if (typeof config.autoUpdate === 'boolean') return config.autoUpdate;
  const raw = String((env && env.DSH_HUB_AUTO_UPDATE) || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true;
  return true;
}

export function resolveManifestUrl({ hubUrl = '', manifestUrl = '', env = process.env } = {}) {
  return resolveReleaseManifestUrl({
    manifestUrl: manifestUrl || (env && env.DSH_HUB_RELEASE_MANIFEST_URL) || '',
    hubUrl,
    releaseName: 'dsh-plugin',
  });
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, headers = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(url, {
      ...(controller ? { signal: controller.signal } : {}),
      headers: { 'Cache-Control': 'no-cache', ...headers },
    });
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res ? res.status : 'ERR'} fetching ${url}`);
    }
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class DshHotUpdater {
  constructor({
    ctx,
    shellVersion,
    startBaselineRuntime,
    buildRuntimeOptions,
    hubUrl = '',
    manifestUrl = '',
    runtimeDir = DEFAULT_RUNTIME_DIR,
    autoUpdate = true,
    useExternalRuntime = true,
    byTurnDrain = true,
    checkIntervalMs = 5 * 60 * 1000,
    initialCheckDelayMs = 15000,
    idlePollIntervalMs = 5000,
    drainTimeoutMs = 30 * 60 * 1000,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    rollbackWindowMs = 15000,
    pruneDelayMs = 60_000,
    releasePublicKeys = null,
    fetchImpl = http1Fetch,
    importModule = (specifier) => import(specifier),
    logger = console,
    baselineBundle = readBaselineBundle(logger || console),
    env = process.env,
  }) {
    this.ctx = ctx;
    this.shellVersion = String(shellVersion || '0.0.0').trim();
    this.startBaselineRuntime = startBaselineRuntime;
    this.buildRuntimeOptions = buildRuntimeOptions;
    this.hubUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
    this.manifestUrl = resolveManifestUrl({ hubUrl: this.hubUrl, manifestUrl, env });
    this.runtimeDir = path.resolve(runtimeDir || DEFAULT_RUNTIME_DIR);
    this.autoUpdate = Boolean(autoUpdate);
    this.useExternalRuntime = Boolean(useExternalRuntime);
    this.byTurnDrain = Boolean(byTurnDrain);
    this.checkIntervalMs = Math.max(1000, Number(checkIntervalMs) || 300000);
    this.initialCheckDelayMs = Math.max(0, Number(initialCheckDelayMs) || 0);
    this.idlePollIntervalMs = Math.max(50, Number(idlePollIntervalMs) || 5000);
    this.drainTimeoutMs = drainTimeoutMs === 0 ? 0 : Math.max(50, Number(drainTimeoutMs) || 30 * 60 * 1000);
    this.fetchTimeoutMs = Math.max(500, Number(fetchTimeoutMs) || DEFAULT_FETCH_TIMEOUT_MS);
    this.rollbackWindowMs = Math.max(100, Number(rollbackWindowMs) || 15000);
    this.pruneDelayMs = Math.max(0, Number(pruneDelayMs) || 0);
    this.trustedReleaseKeys = resolveTrustedPublicKeys({ extraKeys: releasePublicKeys, env });
    this.manifestEtag = '';
    this.pruneHandle = null;
    this.fetchImpl = fetchImpl;
    this.importModule = importModule;
    this.logger = logger || console;
    this.baselineBundle = baselineBundle;
    this.env = env;

    this.dshToHubSession = new Map();
    this.sharedHandles = new Map(); // Persistent Cordis agents outlive individual runtimes.
    this.drainingRuntimes = new Map();
    this.stoppingRuntimes = new Map();
    this.drainingTimers = new Map();
    this.drainingSessions = new Set();
    this.currentRuntime = null;
    this.activeSource = 'baseline'; // 'baseline' | 'release'
    this.activeVersion = this.shellVersion;
    this.activeSha256 = '';
    this.activeReleaseDir = '';
    this.activeEntryRel = '';
    this.activeStartedAt = 0;

    this.pendingUpdate = null;
    this.checkingUpdate = false;
    this.swapping = false;
    this.stopped = false;
    this.initialCheckTimer = null;
    this.updateTimer = null;
    this.idlePollTimer = null;

    const ptr = this._readPointer();
    this.failedShas = normalizeShaSet(ptr && ptr.failedShas);
    this.acceptedSeq = normalizeReleaseSeq(ptr?.acceptedSeq || ptr?.seq) || 0;
    this.activeSeq = normalizeReleaseSeq(ptr?.seq) || 0;
    this.upgradeHealth = createUpgradeHealthTracker({ statePath: path.join(this.runtimeDir, 'upgrade-health.json') });
    this._upgradeCommitTimer = null; this._activeUpgradeStage = 'check';
    this.updateStatus = {
      managed: Boolean(this.autoUpdate && this.manifestUrl), mode: 'http',
      currentVersion: this.shellVersion, currentSha: '', currentSeq: this.acceptedSeq,
      signatureStatus: this.trustedReleaseKeys.length > 0 ? 'pinned' : 'unpinned',
      latestVersion: '', lastCheckedAt: '', lastResult: 'idle', lastError: '',
      upgradeHealth: this.upgradeHealth.getSnapshot(),
    };
  }

  _pointerPath() {
    return path.join(this.runtimeDir, 'current.json');
  }

  _readPointer() {
    try {
      const p = this._pointerPath();
      if (!fs.existsSync(p)) return null;
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  }

  _writePointer(data) {
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const p = this._pointerPath();
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    const payload = {
      ...data,
      failedShas: Array.from(this.failedShas).slice(-MAX_FAILED_SHAS),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, p);
  }

  _recordFailedSha(sha256) {
    const clean = String(sha256 || '').trim().toLowerCase();
    if (!clean) return;
    this.failedShas.add(clean);
    const ptr = this._readPointer() || {};
    try {
      this._writePointer(ptr);
    } catch {
      // ignore pointer persistence failures on read-only paths
    }
  }

  _pruneOldReleases(keepDirs = []) {
    if (this.pruneHandle) this.pruneHandle.cancel();
    this.pruneHandle = scheduleDelayedReleasePrune({
      releasesDir: path.join(this.runtimeDir, 'releases'),
      keepDirs,
      getKeepDirs: () => [this.activeReleaseDir, ...Array.from(this.drainingRuntimes.keys()).map((r) => r?.__releaseDir || '')],
      delayMs: this.pruneDelayMs,
      maxKeep: 2,
      logger: this.logger,
    });
  }

  _syncDrainingSessionsToCurrentRuntime({ notifyBridge = true } = {}) {
    const next = new Set();
    for (const sids of this.drainingRuntimes.values()) {
      for (const sid of sids) {
        if (sid) next.add(String(sid));
      }
    }
    const cleared = [];
    for (const sid of this.drainingSessions) {
      if (!next.has(sid)) cleared.push(sid);
    }
    const changed = cleared.length > 0 || next.size !== this.drainingSessions.size;
    if (!changed) return;
    this.drainingSessions.clear();
    for (const sid of next) this.drainingSessions.add(sid);
    if (!notifyBridge || !this.currentRuntime || this.drainingRuntimes.has(this.currentRuntime)) return;
    const bridge = this.currentRuntime.bridge;
    if (!bridge) return;
    if (typeof bridge.setExternalDrainingSessions === 'function') {
      bridge.setExternalDrainingSessions(Array.from(next));
    } else if (typeof bridge.clearExternalDrainingSession === 'function') {
      for (const sid of cleared) {
        bridge.clearExternalDrainingSession(sid);
      }
    }
  }

  _handleRuntimeActiveSessions(runtime, snapshot) {
    if (!runtime || !this.drainingRuntimes.has(runtime)) return;
    if (!snapshot || !Array.isArray(snapshot.sessionIds)) return;
    const nextSids = new Set(snapshot.sessionIds.filter(Boolean).map(String));
    this.drainingRuntimes.set(runtime, nextSids);
    this._syncDrainingSessionsToCurrentRuntime();
  }

  async _stopRuntime(runtime, preserveSharedHandles = true) {
    // A timeout can remove a drainer while it is still awaiting a Cordis create/resume.
    // Plugin shutdown must join that teardown before taking the final handle snapshot.
    if (this.stoppingRuntimes.has(runtime)) return this.stoppingRuntimes.get(runtime);
    const pending = runtime.stop({ preserveSharedHandles });
    this.stoppingRuntimes.set(runtime, pending);
    try { await pending; } finally { this.stoppingRuntimes.delete(runtime); }
  }

  _makeRuntimeOpts({ version, onBridgeStartError, onActiveSessions }) {
    const baseOpts = typeof this.buildRuntimeOptions === 'function' ? this.buildRuntimeOptions() : {};
    return {
      ...baseOpts,
      version,
      dshToHubSession: this.dshToHubSession,
      sharedHandles: this.sharedHandles,
      externalDrainingSessions: new Set(this.drainingSessions),
      getUpdateStatus: () => ({ ...this.updateStatus, upgradeHealth: this.upgradeHealth.getSnapshot(), drainingCount: this.drainingRuntimes.size }),
      onUpdateRequested: () => {
        if (this.stopped) return;
        this.checkForUpdate({ force: true }).catch((err) => {
          this.logger.warn?.('[dsh-hot-updater] remote update trigger failed:', err?.message || err);
        });
      },
      ...(typeof onActiveSessions === 'function' ? { onActiveSessions } : {}),
      onBridgeStartError,
    };
  }

  _startBaselineSync() {
    let runtimeRef = null;
    const runtime = this.startBaselineRuntime(
      this.ctx,
      this._makeRuntimeOpts({
        version: this.shellVersion,
        onActiveSessions: (snapshot) => {
          if (runtimeRef) this._handleRuntimeActiveSessions(runtimeRef, snapshot);
        },
      }),
    );
    runtimeRef = runtime;
    this.currentRuntime = runtime;
    this.activeSource = 'baseline';
    this.activeVersion = runtime && runtime.version ? runtime.version : this.shellVersion;
    this.activeSha256 = '';
    this.activeReleaseDir = '';
    this.activeEntryRel = '';
    this.activeStartedAt = Date.now();
    this.updateStatus.currentVersion = this.activeVersion;
    this.updateStatus.currentSha = this.baselineBundle?.sha256?.slice(0, 12) || '';
    return runtime;
  }

  async _startExternalRelease({ releaseDir, entryRel, entryPath, version, sha256 }) {
    const resolvedEntry = entryPath || path.join(releaseDir, entryRel);
    const mod = await this.importModule(pathToFileURL(resolvedEntry).href);
    if (this.stopped) throw new Error('DSH hot updater stopped during import.');
    if (!mod || typeof mod.startRuntime !== 'function') {
      throw new Error(`Release entry ${resolvedEntry} does not export startRuntime()`);
    }
    const startedAt = Date.now();
    let runtimeRef = null;
    const runtime = mod.startRuntime(
      this.ctx,
      this._makeRuntimeOpts({
        version: version || mod.RUNTIME_VERSION || this.shellVersion,
        onActiveSessions: (snapshot) => {
          if (runtimeRef) this._handleRuntimeActiveSessions(runtimeRef, snapshot);
        },
        onBridgeStartError: (err) => {
          if (this.stopped || this.currentRuntime !== runtimeRef) return;
          if (Date.now() - startedAt <= this.rollbackWindowMs) {
            this.logger.error?.(
              `[dsh-hot-updater] release v${version} failed shortly after startup; rolling back:`,
              err?.message || err,
            );
            this._rollbackBrokenRelease({ sha256, version, reason: err?.message || String(err) }).catch(() => {});
          }
        },
      }),
    );
    runtimeRef = runtime;
    if (!runtime || typeof runtime.stop !== 'function' || typeof runtime.isBusy !== 'function') {
      if (runtime && typeof runtime.stop === 'function') {
        await this._stopRuntime(runtime).catch(() => {});
      }
      throw new Error(`Release v${version} startRuntime() returned invalid handle`);
    }
    runtime.__releaseDir = path.resolve(releaseDir);
    this.currentRuntime = runtime;
    this.activeSource = 'release';
    this.activeVersion = runtime.version || version || this.shellVersion;
    this.activeSha256 = String(sha256 || '').toLowerCase();
    this.activeReleaseDir = path.resolve(releaseDir);
    this.activeEntryRel = entryRel;
    this.activeStartedAt = startedAt;
    this.updateStatus.currentVersion = this.activeVersion;
    this.updateStatus.currentSha = this.activeSha256 ? this.activeSha256.slice(0, 12) : '';
    return runtime;
  }

  _canUseStoredPointer(ptr) {
    if (!this.useExternalRuntime || !ptr || typeof ptr !== 'object') return false;
    if (!ptr.activeReleaseDir || !ptr.entry || !ptr.sha256) return false;
    const sha = String(ptr.sha256).toLowerCase();
    if (this.failedShas.has(sha)) return false;
    if (ptr.minShellVersion && compareSemver(this.shellVersion, ptr.minShellVersion) < 0) {
      return false;
    }
    const entryPath = path.join(ptr.activeReleaseDir, ptr.entry);
    return fs.existsSync(entryPath);
  }

  start() {
    this.stopped = false;
    const ptr = this._readPointer();

    if (this._canUseStoredPointer(ptr)) {
      this._bootExternalOrFallback(ptr).catch((err) => {
        this.logger.error?.('[dsh-hot-updater] external boot error:', err?.message || err);
      });
    } else {
      this._startBaselineSync();
    }

    if (this.autoUpdate && this.manifestUrl && typeof this.fetchImpl === 'function') {
      if (this.initialCheckDelayMs > 0) {
        this.initialCheckTimer = setTimeout(() => {
          this.initialCheckTimer = null;
          this.checkForUpdate().catch((err) => {
            this.logger.warn?.('[dsh-hot-updater] initial update check failed:', err?.message || err);
          });
        }, this.initialCheckDelayMs);
        if (typeof this.initialCheckTimer.unref === 'function') this.initialCheckTimer.unref();
      }
      this.updateTimer = setInterval(() => {
        this.checkForUpdate().catch((err) => {
          this.logger.warn?.('[dsh-hot-updater] periodic update check failed:', err?.message || err);
        });
      }, this.checkIntervalMs);
      if (typeof this.updateTimer.unref === 'function') this.updateTimer.unref();
    }
  }

  _armUpgradeCommitTimer(runtime) {
    if (this._upgradeCommitTimer) clearTimeout(this._upgradeCommitTimer);
    this._upgradeCommitTimer = setTimeout(() => {
      this._upgradeCommitTimer = null;
      if (this.stopped || this.currentRuntime !== runtime) return;
      this.upgradeHealth.recordStage('health', 'succeeded');
      this.upgradeHealth.recordStage('register', 'succeeded');
      this.upgradeHealth.recordStage('commit', 'committed');
    }, this.rollbackWindowMs);
    this._upgradeCommitTimer.unref?.();
  }

  async _bootExternalOrFallback(ptr) {
    if (this.stopped) return;
    try {
      await this._startExternalRelease({ releaseDir: ptr.activeReleaseDir, entryRel: ptr.entry, version: ptr.version, sha256: ptr.sha256 });
      if (this.upgradeHealth.isReadyForActivation(ptr.sha256)) {
        this.upgradeHealth.recordStage('activate', 'succeeded', { toVersion: ptr.version, toSha: ptr.sha256 });
        this.upgradeHealth.recordStage('health', 'in_progress');
        this._armUpgradeCommitTimer(this.currentRuntime);
      }
    } catch (err) {
      if (this.stopped) return;
      this.logger.error?.(`[dsh-hot-updater] failed to load cached release v${ptr.version || '?'}; falling back to built-in baseline:`, err?.message || err);
      this._recordFailedSha(ptr.sha256);
      const prevState = {
        source: (ptr.previousReleaseDir && ptr.previousEntry) ? 'release' : 'baseline',
        version: ptr.previousVersion || this.shellVersion,
        sha256: ptr.previousSha256 || '',
        seq: normalizeReleaseSeq(ptr.previousSeq) || 0,
        acceptedSeq: normalizeReleaseSeq(ptr.previousAcceptedSeq || ptr.previousSeq) || 0,
        releaseDir: ptr.previousReleaseDir || '',
        entryRel: ptr.previousEntry || '',
      };
      if (!this.stopped) {
        await this._restorePreviousOrBaseline(prevState, ptr.version, err?.message || String(err), { stage: 'activate', errorCode: classifyUpgradeError(err).errorCode });
      }
    }
  }

  _scheduleIdlePoll() {
    if (this.stopped || this.idlePollTimer || !this.pendingUpdate) return;
    this.idlePollTimer = setInterval(() => {
      if (this.stopped || !this.pendingUpdate) {
        this._clearIdlePoll();
        return;
      }
      if (this.currentRuntime && this.currentRuntime.isBusy()) return;
      this.applyPendingUpdate().catch((err) => {
        this.logger.warn?.('[dsh-hot-updater] deferred hot-swap failed:', err?.message || err);
      });
    }, this.idlePollIntervalMs);
    if (typeof this.idlePollTimer.unref === 'function') this.idlePollTimer.unref();
  }

  _clearIdlePoll() {
    if (this.idlePollTimer) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  async checkForUpdate({ force = false } = {}) {
    if (this.stopped) return { updated: false, reason: 'stopped' };
    if (!this.autoUpdate && !force) return { updated: false, reason: 'disabled' };
    if (!this.manifestUrl || typeof this.fetchImpl !== 'function') {
      return { updated: false, reason: 'no-manifest-url' };
    }
    if (this.checkingUpdate) return { updated: false, reason: 'already-checking' };
    this.checkingUpdate = true;
    this._activeUpgradeStage = 'check'; this._attemptStartedInCheck = false;

    try {
      this.updateStatus.lastCheckedAt = new Date().toISOString();
      const fetched = await pollReleaseManifest({
        fetchImpl: this.fetchImpl,
        manifestUrl: this.manifestUrl,
        etag: force ? '' : this.manifestEtag,
        trustedKeys: this.trustedReleaseKeys,
        timeoutMs: this.fetchTimeoutMs,
        acceptedSeq: this.acceptedSeq,
        expectedFormat: DSH_PLUGIN_MANIFEST_FORMAT,
        resolveActiveSha: (m, rSha) => this.activeSha256 || (this.activeSource === 'baseline' && this.activeVersion === String(m?.version || '').trim() && matchesBaselineBundle(this.baselineBundle, { ...m, sha256: rSha }) ? rSha : ''),
      });
      if (!fetched.ok) {
        this.manifestEtag = '';
        if (['signature-missing', 'signature-invalid', 'unknown-key', 'rollback-detected', 'invalid-seq'].includes(fetched.reason)) {
          if (['signature-missing', 'signature-invalid', 'unknown-key'].includes(fetched.status)) this.updateStatus.signatureStatus = fetched.status;
          this.updateStatus.lastResult = fetched.reason;
          this.updateStatus.lastError = String(fetched.error || fetched.reason).slice(0, 240);
          this.logger.warn?.(`[dsh-hot-updater] rejected manifest: ${this.updateStatus.lastError}`);
          return { updated: false, reason: fetched.reason, error: this.updateStatus.lastError };
        }
        throw new Error(fetched.error || fetched.reason || 'Manifest fetch failed');
      }
      if (fetched.notModified) {
        this.manifestEtag = fetched.etag || this.manifestEtag;
        this.updateStatus.lastResult = 'up-to-date';
        this.updateStatus.lastError = '';
        return { updated: false, notModified: true, reason: 'up-to-date', version: this.activeVersion };
      }
      const { manifest, remoteSha, seqCheck } = fetched;
      this.updateStatus.signatureStatus = fetched.signature?.status || (this.trustedReleaseKeys.length > 0 ? 'verified' : 'unpinned');
      const remoteVersion = String(manifest.version || '').trim();
      const minShellVersion = String(manifest.minShellVersion || '').trim();
      this.updateStatus.latestVersion = remoteVersion;

      if (minShellVersion && compareSemver(this.shellVersion, minShellVersion) < 0) {
        this.manifestEtag = '';
        const msg = `新版本 v${remoteVersion} 需要插件壳子 >= v${minShellVersion}（当前 v${this.shellVersion}），请运行 dsh.cmd plugin --profile desktop add 更新壳子`;
        this.upgradeHealth.beginAttempt({ fromVersion: this.activeVersion, toVersion: remoteVersion, toSha: remoteSha, stage: 'check' });
        this.upgradeHealth.recordStage('check', 'blocked', { errorCode: 'INCOMPATIBLE_SHELL' });
        this.updateStatus.lastResult = 'shell-upgrade-required'; this.updateStatus.lastError = msg;
        this.logger.warn?.(`[dsh-hot-updater] ${msg}`);
        return { updated: false, reason: 'shell-upgrade-required', minShellVersion };
      }

      if (this.failedShas.has(remoteSha)) {
        this.manifestEtag = fetched.etag || '';
        this.updateStatus.lastResult = 'skipped-failed';
        return { updated: false, reason: 'previously-failed', version: remoteVersion };
      }

      const baselineMatches = this.activeSource === 'baseline' && this.activeVersion === remoteVersion
        && /^[a-f0-9]{64}$/.test(remoteSha) && matchesBaselineBundle(this.baselineBundle, { ...manifest, sha256: remoteSha });
      if ((remoteSha && remoteSha === this.activeSha256) || baselineMatches) {
        if (baselineMatches) this.updateStatus.currentSha = remoteSha.slice(0, 12);
        if (seqCheck.seq > this.acceptedSeq) {
          this.acceptedSeq = seqCheck.seq;
          this.activeSeq = seqCheck.seq;
          this.updateStatus.currentSeq = seqCheck.seq;
          const ptr = this._readPointer();
          if (ptr && ptr.sha256 === this.activeSha256) {
            try { this._writePointer({ ...ptr, seq: seqCheck.seq, acceptedSeq: seqCheck.seq }); } catch {}
          }
        }
        this.manifestEtag = fetched.etag || '';
        this.updateStatus.lastResult = 'up-to-date';
        this.updateStatus.lastError = '';
        return { updated: false, reason: 'up-to-date', version: remoteVersion };
      }

      if (this.activeSource === 'baseline' && remoteVersion && compareSemver(remoteVersion, this.shellVersion) < 0 && !force) {
        this.manifestEtag = fetched.etag || '';
        this.updateStatus.lastResult = 'up-to-date';
        this.updateStatus.lastError = '';
        return { updated: false, reason: 'up-to-date', version: remoteVersion };
      }
      this.manifestEtag = '';

      this._attemptStartedInCheck = true;
      this.upgradeHealth.beginAttempt({ fromVersion: this.activeVersion, toVersion: remoteVersion, fromSha: this.activeSha256, toSha: remoteSha, trigger: force ? 'manual' : 'automatic', stage: 'download' });
      this._activeUpgradeStage = 'download';
      const bundleUrl = resolveBundleUrl(this.manifestUrl, manifest.bundlePath || manifest.bundleUrl);
      const bundleSep = bundleUrl.includes('?') ? '&' : '?';
      const bundleRes = await fetchWithTimeout(this.fetchImpl, `${bundleUrl}${bundleSep}_t=${Date.now()}`, this.fetchTimeoutMs);
      const gzBuffer = Buffer.from(await bundleRes.arrayBuffer());
      this.upgradeHealth.recordStage('download', 'succeeded'); this._activeUpgradeStage = 'verify';
      const safeVer = remoteVersion.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
      const targetDir = path.join(this.runtimeDir, 'releases', `v${safeVer}-${remoteSha.slice(0, 8)}`);
      const extracted = verifyAndExtractDshBundle(gzBuffer, manifest, targetDir);
      extracted.seq = seqCheck.seq || this.acceptedSeq;
      extracted.etag = fetched.etag || '';
      this.upgradeHealth.recordStage('verify', 'succeeded'); this.upgradeHealth.recordStage('stage', 'succeeded');
      this.pendingUpdate = extracted;

      if (this.currentRuntime && this.currentRuntime.isBusy() && (!this.byTurnDrain || typeof this.currentRuntime.drain !== 'function')) {
        const diag = typeof this.currentRuntime.getBusyDiagnostics === 'function' ? this.currentRuntime.getBusyDiagnostics() : {};
        this.upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
        this.updateStatus.lastResult = 'deferred-busy'; this.updateStatus.lastError = '';
        this.logger.info?.(`[dsh-hot-updater] update v${extracted.version} staged; deferring while busy (${JSON.stringify(diag)})`);
        this._scheduleIdlePoll();
        return { updated: false, deferred: true, reason: 'busy', version: extracted.version };
      }
      return await this.applyPendingUpdate();
    } catch (err) {
      if (this._attemptStartedInCheck) this.upgradeHealth.recordError(this._activeUpgradeStage || 'check', err);
      this.updateStatus.lastResult = 'error';
      this.updateStatus.lastError = String(err && err.message ? err.message : err).slice(0, 240);
      this.logger.warn?.('[dsh-hot-updater] update check failed:', this.updateStatus.lastError);
      return { updated: false, reason: 'error', error: this.updateStatus.lastError };
    } finally {
      this.checkingUpdate = false;
      if (!this.stopped && this.currentRuntime && this.currentRuntime.bridge && typeof this.currentRuntime.bridge.sendHeartbeat === 'function') {
        this.currentRuntime.bridge.sendHeartbeat().catch(() => {});
      }
    }
  }

  async applyPendingUpdate() {
    if (this.stopped || !this.pendingUpdate) return { updated: false, reason: 'no-pending' };
    if (this.swapping) return { updated: false, reason: 'already-swapping' };
    const canDrain = Boolean(this.byTurnDrain && this.currentRuntime && typeof this.currentRuntime.drain === 'function');
    if (this.currentRuntime && this.currentRuntime.isBusy() && !canDrain) {
      this._scheduleIdlePoll();
      return { updated: false, deferred: true, reason: 'busy' };
    }

    this.swapping = true;
    const candidate = this.pendingUpdate;
    const prevState = {
      source: this.activeSource,
      version: this.activeVersion,
      sha256: this.activeSha256,
      seq: this.activeSeq,
      acceptedSeq: this.acceptedSeq,
      releaseDir: this.activeReleaseDir,
      entryRel: this.activeEntryRel,
    };

    try {
      // Pre-validate candidate ESM import before tearing down or draining the live runtime
      const mod = await this.importModule(pathToFileURL(candidate.entryPath).href);
      if (this.stopped) return { updated: false, reason: 'stopped' };
      if (!mod || typeof mod.startRuntime !== 'function') {
        throw new Error(`Release v${candidate.version} does not export startRuntime()`);
      }

      const oldRuntime = this.currentRuntime;
      const oldBusy = Boolean(oldRuntime && oldRuntime.isBusy());
      if (oldBusy && (!this.byTurnDrain || typeof oldRuntime.drain !== 'function')) {
        this._scheduleIdlePoll();
        return { updated: false, deferred: true, reason: 'busy' };
      }

      this.pendingUpdate = null;
      this._clearIdlePoll();

      let drained = false;
      if (oldRuntime && oldBusy) {
        // By-Turn Drain: register active sessions, start the new runtime immediately for all new turns,
        // and let the old runtime finish only its in-flight turns before auto-stopping.
        const ownedSessionIds = typeof oldRuntime.getActiveSessionIds === 'function'
          ? oldRuntime.getActiveSessionIds().filter(Boolean).map(String)
          : [];
        this.drainingRuntimes.set(oldRuntime, new Set(ownedSessionIds));
        this._syncDrainingSessionsToCurrentRuntime({ notifyBridge: false });
        try {
          await this._startExternalRelease(candidate);
        } catch (startErr) {
          this.drainingRuntimes.delete(oldRuntime);
          this._syncDrainingSessionsToCurrentRuntime();
          throw startErr;
        }
        drained = true;
        let finishDrainingOnce = false;
        const finishDrainingRuntime = async (timedOut = false) => {
          if (finishDrainingOnce || this.stopped) return;
          finishDrainingOnce = true;
          const timer = this.drainingTimers.get(oldRuntime);
          if (timer) {
            clearTimeout(timer);
            this.drainingTimers.delete(oldRuntime);
          }
          this.drainingRuntimes.delete(oldRuntime);
          this._syncDrainingSessionsToCurrentRuntime();
          if (timedOut) {
            this.logger.warn?.(
              `[dsh-hot-updater] draining runtime exceeded ${this.drainTimeoutMs}ms; force-stopping legacy runtime.`,
            );
          }
          // Rollback can temporarily leave currentRuntime empty while importing its replacement.
          const preserveSharedHandles = this.swapping || this.drainingRuntimes.size > 0
            || Boolean(this.currentRuntime && this.currentRuntime !== oldRuntime);
          await this._stopRuntime(oldRuntime, preserveSharedHandles).catch(() => {});
        };
        if (this.drainTimeoutMs > 0) {
          const timer = setTimeout(() => {
            finishDrainingRuntime(true).catch(() => {});
          }, this.drainTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
          this.drainingTimers.set(oldRuntime, timer);
        }
        oldRuntime.drain(() => finishDrainingRuntime(false));
      } else {
        if (oldRuntime) {
          await this._stopRuntime(oldRuntime);
          this.currentRuntime = null;
        }
        await this._startExternalRelease(candidate);
      }

      const nextSeq = normalizeReleaseSeq(candidate.seq) || this.acceptedSeq;
      this.activeSeq = nextSeq;
      this.acceptedSeq = nextSeq;
      this.updateStatus.currentSeq = nextSeq;
      this.manifestEtag = candidate.etag || '';
      this._writePointer({
        version: candidate.version,
        sha256: candidate.sha256,
        seq: nextSeq,
        acceptedSeq: nextSeq,
        commit: candidate.commit,
        minShellVersion: candidate.minShellVersion || '',
        activeReleaseDir: candidate.releaseDir,
        entry: candidate.entryRel,
        previousVersion: prevState.version,
        previousSha256: prevState.sha256,
        previousSeq: prevState.seq || 0,
        previousAcceptedSeq: prevState.acceptedSeq || 0,
        previousReleaseDir: prevState.releaseDir,
        previousEntry: prevState.entryRel,
      });
      this._pruneOldReleases([candidate.releaseDir, prevState.releaseDir]);
      this.upgradeHealth.recordStage('apply', 'succeeded');
      this.upgradeHealth.recordStage('activate', 'succeeded');
      this.upgradeHealth.recordStage('health', 'in_progress');
      this._armUpgradeCommitTimer(this.currentRuntime);

      this.updateStatus.lastResult = drained ? 'updated-draining' : 'updated';
      this.updateStatus.lastError = '';
      this.logger.info?.(`[dsh-hot-updater] hot-swapped DSH runtime to v${candidate.version} (${candidate.sha256.slice(0, 8)})${drained ? ' (old runtime draining in-flight turns)' : ''}`);
      return { updated: true, drained, version: candidate.version, sha256: candidate.sha256 };
    } catch (err) {
      if (this.stopped) return { updated: false, reason: 'stopped' };
      this.pendingUpdate = null; this._clearIdlePoll(); this._recordFailedSha(candidate.sha256);
      const errMsg = String(err && err.message ? err.message : err);
      const classified = classifyUpgradeError(err);
      this.upgradeHealth.recordError('apply', err);
      this.logger.error?.(`[dsh-hot-updater] hot-swap to v${candidate.version} failed; rolling back:`, errMsg);
      await this._restorePreviousOrBaseline(prevState, candidate.version, errMsg, { stage: 'apply', errorCode: classified.errorCode });
      return { updated: false, rolledBack: true, reason: 'rollback', error: errMsg };
    } finally {
      this.swapping = false;
    }
  }

  async _rollbackBrokenRelease({ sha256, version, reason }) {
    if (this.stopped || this.swapping) return;
    this.swapping = true;
    try {
      this._recordFailedSha(sha256);
      const ptr = this._readPointer();
      const prevState = {
        source: (ptr && ptr.previousReleaseDir && ptr.previousEntry) ? 'release' : 'baseline',
        version: (ptr && ptr.previousVersion) || this.shellVersion,
        sha256: (ptr && ptr.previousSha256) || '',
        seq: normalizeReleaseSeq(ptr?.previousSeq) || 0,
        acceptedSeq: normalizeReleaseSeq(ptr?.previousAcceptedSeq || ptr?.previousSeq) || 0,
        releaseDir: (ptr && ptr.previousReleaseDir) || '',
        entryRel: (ptr && ptr.previousEntry) || '',
      };
      if (this.currentRuntime) {
        await this._stopRuntime(this.currentRuntime).catch(() => {});
        this.currentRuntime = null;
      }
      await this._restorePreviousOrBaseline(prevState, version, reason);
    } finally {
      this.swapping = false;
    }
  }

  async _restorePreviousOrBaseline(prevState, failedVersion, reason, { stage = 'health', errorCode = 'EARLY_EXIT' } = {}) {
    if (this.stopped) return;
    this.manifestEtag = '';
    const restoredSeq = normalizeReleaseSeq(prevState?.seq) || 0;
    const restoredAcceptedSeq = normalizeReleaseSeq(prevState?.acceptedSeq || prevState?.seq) || 0;
    if (
      prevState &&
      prevState.source === 'release' &&
      prevState.releaseDir &&
      prevState.entryRel &&
      !this.failedShas.has(String(prevState.sha256 || '').toLowerCase()) &&
      fs.existsSync(path.join(prevState.releaseDir, prevState.entryRel))
    ) {
      try {
        // A rejected candidate may never have displaced the previous release.
        if (!this.currentRuntime || this.activeSha256 !== prevState.sha256) {
          await this._startExternalRelease({
            releaseDir: prevState.releaseDir,
            entryRel: prevState.entryRel,
            version: prevState.version,
            sha256: prevState.sha256,
          });
        }
        this.activeSeq = restoredSeq;
        this.acceptedSeq = restoredAcceptedSeq;
        this.updateStatus.currentSeq = restoredAcceptedSeq;
        this._writePointer({
          version: prevState.version,
          sha256: prevState.sha256,
          seq: restoredSeq,
          acceptedSeq: restoredAcceptedSeq,
          activeReleaseDir: prevState.releaseDir,
          entry: prevState.entryRel,
          rolledBackFrom: failedVersion || '',
        });
        this.upgradeHealth.recordRollback({ stage, errorCode, restoredVersion: prevState.version });
        this.updateStatus.lastResult = 'rolled-back';
        this.updateStatus.lastError = `新版本 v${failedVersion || '?'} 启动失败（${String(reason || '').slice(0, 80)}），已回滚到 v${prevState.version}`;
        return;
      } catch {}
    }
    if (this.stopped) return;
    if (!this.currentRuntime || this.currentRuntime.bridge?.stopped) {
      try {
        this._startBaselineSync();
      } catch (err) {
        if (!this.drainingRuntimes.size) {
          await Promise.allSettled(this.stoppingRuntimes.values());
          await disposeAgentHandles(this.sharedHandles);
        }
        throw err;
      }
    }
    this.activeSeq = 0; this.acceptedSeq = restoredAcceptedSeq; this.updateStatus.currentSeq = restoredAcceptedSeq;
    try { this._writePointer({ version: this.shellVersion, sha256: '', seq: 0, acceptedSeq: restoredAcceptedSeq, activeReleaseDir: '', entry: '', rolledBackFrom: failedVersion || '' }); } catch {}
    this.upgradeHealth.recordRollback({ stage, errorCode, restoredVersion: this.activeVersion });
    this.updateStatus.lastResult = 'rolled-back';
    this.updateStatus.lastError = `新版本 v${failedVersion || '?'} 加载失败，已回滚到 v${this.activeVersion}`;
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this._upgradeCommitTimer) { clearTimeout(this._upgradeCommitTimer); this._upgradeCommitTimer = null; }
    if (this.initialCheckTimer) { clearTimeout(this.initialCheckTimer); this.initialCheckTimer = null; }
    if (this.updateTimer) { clearInterval(this.updateTimer); this.updateTimer = null; }
    this._clearIdlePoll();
    if (this.pruneHandle) { this.pruneHandle.cancel(); this.pruneHandle = null; }
    this.pendingUpdate = null;
    const runtimes = new Set([...this.drainingRuntimes.keys(), ...this.stoppingRuntimes.keys()]);
    if (this.currentRuntime) runtimes.add(this.currentRuntime);
    this.currentRuntime = null;
    this.drainingRuntimes.clear();
    for (const timer of this.drainingTimers.values()) clearTimeout(timer);
    this.drainingTimers.clear();
    // Stop all listeners, asks and tool registrations before disposing the shared agents once.
    await Promise.allSettled([...runtimes].map((rt) => this._stopRuntime(rt)));
    await disposeAgentHandles(this.sharedHandles);
    this.drainingSessions.clear();
    this.dshToHubSession.clear();
  }
}
