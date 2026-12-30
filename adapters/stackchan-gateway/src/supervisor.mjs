import crypto from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSupervisorEdgeProxy, probeGatewayHealthz, supportsRollingProxyRelease } from './supervisorProxy.mjs';
import { buildRollingUpdatePayload, createGatewayRetirement, loadPersistedActiveRelease, normalizeRetirePolicy, persistActiveReleaseFile, queryGatewayActivity, readPackageVersion, unpackGatewayBundle } from './supervisorDrain.mjs';
import { createUpgradeHealthTracker } from './upgradeHealth.mjs';
import { pollReleaseManifest, resolveTrustedPublicKeys, scheduleDelayedReleasePrune } from './releaseSignature.mjs';

export { unpackGatewayBundle };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GATEWAY_DIR = path.resolve(__dirname, '..');
const DEFAULT_STATE_DIR = path.join(os.homedir(), '.web-agent-hub', 'stackchan-gateway-runtime');
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function createGatewaySupervisor({
  manifestUrl = '', currentDir = DEFAULT_GATEWAY_DIR, stateDir = DEFAULT_STATE_DIR,
  currentVersion = '', currentSha = '', pollIntervalMs = 5 * 60_000, crashWindowMs = 10_000,
  otaDrainTimeoutMs = 120_000, initialCheckDelayMs = 5000,
  rollingProxy = false, proxyHost = '127.0.0.1', proxyPort = 18790,
  warmupTimeoutMs = 30_000, idleDrainTimeoutMs = 5 * 60_000,
  idleQuietWindowMs = 1500, idlePollIntervalMs = 500,
  activityQueryTimeoutMs = 600, activateTimeoutMs = 3000,
  retireTimeoutMs = 30 * 60_000, retirePolicy = 'preserve', retireBusyGraceMs = 30_000,
  healthProbeImpl = probeGatewayHealthz,
  maxRapidCrashes = 5, onFatalExit = null,
  stopTimeoutMs = 5000, killWaitMs = 2000,
  restartBackoffBaseMs = 1000, restartBackoffMaxMs = 15_000,
  releasePublicKeys = null, pruneDelayMs = 60_000,
  fetchImpl = globalThis.fetch, spawnImpl = null, env = process.env, logger = console,
} = {}) {
  const spawnFn = spawnImpl || nodeSpawn;
  const resolvedRetirePolicy = normalizeRetirePolicy(retirePolicy);
  const resolvedManifestUrl = String(manifestUrl || '').trim();
  const resolvedStateDir = path.resolve(stateDir);
  const activeStateFile = path.join(resolvedStateDir, 'active.json');
  const resolvedCurrentDir = path.resolve(currentDir);

  let persistedActive = loadPersistedActiveRelease(resolvedStateDir);
  let useRollingProxy = Boolean(rollingProxy);
  if (useRollingProxy) {
    if (persistedActive && !supportsRollingProxyRelease(persistedActive.activeDir)) {
      if (supportsRollingProxyRelease(resolvedCurrentDir)) {
        logger.warn?.(`[stackchan-supervisor] ignoring legacy persisted release (${persistedActive.activeDir}) incompatible with rollingProxy; booting ${resolvedCurrentDir}`);
        persistedActive = null;
      } else {
        logger.warn?.('[stackchan-supervisor] neither persisted release nor currentDir supports rollingProxy IPC; disabling rollingProxy');
        useRollingProxy = false;
      }
    } else if (!persistedActive && !supportsRollingProxyRelease(resolvedCurrentDir)) {
      logger.warn?.('[stackchan-supervisor] currentDir does not support rollingProxy IPC; disabling rollingProxy');
      useRollingProxy = false;
    }
  }
  const proxySecret = useRollingProxy ? crypto.randomBytes(32).toString('hex') : '';
  let retirement = null;
  const edgeProxy = useRollingProxy
    ? createSupervisorEdgeProxy({ host: proxyHost, port: proxyPort, proxySecret, onStatsChange: publishRollingState, logger })
    : null;

  const trustedReleaseKeys = resolveTrustedPublicKeys({ extraKeys: releasePublicKeys, env });
  const resolvedPruneDelayMs = Math.max(0, Number(pruneDelayMs) || 0);
  let manifestEtag = ''; let pruneHandle = null;
  let activeDir = persistedActive ? persistedActive.activeDir : resolvedCurrentDir;
  let activeSha = persistedActive ? persistedActive.activeSha : String(currentSha || '').trim().toLowerCase();
  let activeVersion = persistedActive
    ? persistedActive.activeVersion
    : String(currentVersion || readPackageVersion(activeDir)).trim();
  let activeSeq = persistedActive ? (persistedActive.activeSeq || 0) : 0;
  let acceptedSeq = persistedActive ? (persistedActive.acceptedSeq || activeSeq) : 0;
  let previousDir = '', previousSha = '', previousVersion = '', previousSeq = 0, previousAcceptedSeq = 0, failedSha = '';
  let pendingUpgrade = false, stopping = false, checking = false;
  let consecutiveRapidCrashes = 0;
  let child = null, standbyChild = null, activeChildPort = 0;
  let spawnedAt = 0, pollTimer = null, initialCheckTimer = null, restartTimer = null, healthyTimer = null;
  let proxyStartPromise = null;
  let activeOtaDownloads = 0;
  const otaDrainWaiters = new Set();
  const readyWaiters = new Set();
  const resolveOtaDrainWaiters = () => {
    for (const fn of [...otaDrainWaiters]) { otaDrainWaiters.delete(fn); try { fn(); } catch {} }
  };
  const resolveReadyWaiters = () => {
    for (const fn of [...readyWaiters]) { readyWaiters.delete(fn); try { fn(); } catch {} }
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

  const persistActiveRelease = () => persistActiveReleaseFile(resolvedStateDir, activeStateFile, { activeDir, activeSha, activeVersion, activeSeq, acceptedSeq }, logger);

  const upgradeHealth = createUpgradeHealthTracker({ statePath: path.join(resolvedStateDir, 'upgrade-health.json') });
  let activeUpgradeStage = 'check'; let attemptStartedInCheck = false;
  const updateStatus = {
    state: 'idle', currentVersion: activeVersion, currentSha: activeSha, currentSeq: acceptedSeq,
    signatureStatus: trustedReleaseKeys.length > 0 ? 'pinned' : 'unpinned',
    lastCheckedAt: null, lastUpdatedAt: null, lastError: null, failedSha: '',
    rollingProxy: useRollingProxy, upgradeHealth: upgradeHealth.getSnapshot(),
  };
  let nextBootReason = 'cold_start'; let lastChildExit = null;
  let rollingStateSeq = 0; let lastActivatedAtMs = 0; let activeRelayLifecycle = null;
  const nextMonotonicActivatedAt = () => { lastActivatedAtMs = Math.max(Date.now(), lastActivatedAtMs + 1); return new Date(lastActivatedAtMs).toISOString(); };
  const syncStatus = (patch = {}) => Object.assign(updateStatus, {
    currentVersion: activeVersion, currentSha: activeSha, currentSeq: acceptedSeq, failedSha,
    upgradeHealth: upgradeHealth.getSnapshot(), ...patch,
  });
  function pushStatusToChild() {
    if (!child || typeof child.send !== 'function' || !child.connected) return;
    rollingStateSeq += 1;
    try { child.send({ type: 'rolling_state', seq: rollingStateSeq, updateStatus: { ...updateStatus } }, () => {}); } catch {}
  }
  const getPortHardwareCount = (port) => (edgeProxy?.getStats().hardwareTunnelPorts || []).filter((v) => v === port).length;
  retirement = createGatewayRetirement({
    timeoutMs: retireTimeoutMs, policy: resolvedRetirePolicy, pollIntervalMs: idlePollIntervalMs, busyGraceMs: retireBusyGraceMs,
    queryActivity: queryChildActivity, stopProc: stopProcGracefully, onChange: () => publishRollingState(), logger, getConnectedCount: getPortHardwareCount,
  });

  function publishRollingState({ startDeviceSync = false } = {}) {
    if (!useRollingProxy || !edgeProxy || !retirement) return null;
    const rollingUpdate = buildRollingUpdatePayload(edgeProxy, retirement);
    updateStatus.rollingUpdate = rollingUpdate;
    const snapshot = { ...updateStatus, rollingUpdate };
    rollingStateSeq += 1;
    if (child && typeof child.send === 'function' && child.connected) {
      try {
        child.send({
          type: 'rolling_state', seq: rollingStateSeq, updateStatus: snapshot, rollingUpdate,
          ...(activeRelayLifecycle ? { relayLifecycle: activeRelayLifecycle } : {}),
          ...(startDeviceSync ? { startDeviceSync: true } : {}),
        }, (err) => { if (err) logger.warn?.(`[stackchan-supervisor] rolling telemetry IPC failed: ${err?.message || err}`); });
      } catch (err) { logger.warn?.(`[stackchan-supervisor] rolling telemetry IPC failed: ${err?.message || err}`); }
    }
    return snapshot;
  }

  function buildChildEnv({ sha = activeSha, version = activeVersion, standby = false } = {}) {
    const resolvedExtPort = edgeProxy?.getAddress()?.port || proxyPort;
    const childUpdateStatus = standby
      ? { ...updateStatus, state: 'updated', currentVersion: version, currentSha: sha, lastUpdatedAt: new Date().toISOString(), lastError: null, failedSha: '', deferredReasons: [] }
      : { ...updateStatus, currentVersion: version, currentSha: sha };
    const relayLifecycle = standby
      ? { bootReason: 'hot_update', lastExit: null }
      : (activeRelayLifecycle || { bootReason: nextBootReason, lastExit: lastChildExit });
    const baseEnv = { ...env, STACKCHAN_SUPERVISED: '1', STACKCHAN_BUNDLE_SHA: sha, STACKCHAN_UPDATE_STATUS: JSON.stringify(childUpdateStatus), STACKCHAN_RELAY_LIFECYCLE: JSON.stringify(relayLifecycle) };
    if (!useRollingProxy) return baseEnv;
    return {
      ...baseEnv, STACKCHAN_HOST: '127.0.0.1', STACKCHAN_PORT: '0',
      STACKCHAN_EXTERNAL_HOST: String(proxyHost || '127.0.0.1'), STACKCHAN_EXTERNAL_PORT: String(resolvedExtPort),
      STACKCHAN_PROXY_SECRET: proxySecret, STACKCHAN_ROLLING_STANDBY: standby ? '1' : '0',
    };
  }

  function commitPendingUpgrade() {
    if (!pendingUpgrade) return;
    const committedPreviousDir = previousDir;
    pendingUpgrade = false;
    previousDir = ''; previousSha = ''; previousVersion = ''; previousSeq = 0; previousAcceptedSeq = 0;
    persistActiveRelease();
    upgradeHealth.recordStage('health', 'succeeded'); upgradeHealth.recordStage('register', 'succeeded'); upgradeHealth.recordStage('commit', 'committed');
    syncStatus({});
    if (child && !stopping) { if (useRollingProxy) publishRollingState(); else pushStatusToChild(); }
    if (pruneHandle) pruneHandle.cancel();
    pruneHandle = scheduleDelayedReleasePrune({
      releasesDir: path.join(resolvedStateDir, 'releases'),
      keepDirs: [committedPreviousDir],
      getKeepDirs: () => [activeDir, previousDir, retirement.getReleaseDir?.() || ''],
      delayMs: resolvedPruneDelayMs,
      logger,
    });
  }

  function armHealthyTimer(proc) {
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
    healthyTimer = setTimeout(() => {
      healthyTimer = null;
      if (stopping || child !== proc) return;
      consecutiveRapidCrashes = 0;
      commitPendingUpgrade();
    }, Math.max(0, Number(crashWindowMs) || 0));
    healthyTimer.unref?.();
  }

  function attachActiveChildHandlers(proc) {
    if (proc.__activeHandlersAttached) return;
    proc.__activeHandlersAttached = true;
    proc.on?.('message', (msg) => {
      if (proc !== child || !msg || typeof msg !== 'object') return;
      if (msg.type === 'trigger_update') void checkForUpdate();
      else if (msg.type === 'ota_transfer_state') {
        activeOtaDownloads = Math.max(0, Math.floor(Number(msg.activeDownloads) || 0));
        if (activeOtaDownloads === 0) resolveOtaDrainWaiters();
      } else if (msg.type === 'gateway_ready' && useRollingProxy && Number(msg.port) > 0) {
        activeChildPort = Number(msg.port);
        edgeProxy?.setTarget({ host: '127.0.0.1', port: activeChildPort });
        resolveReadyWaiters();
      }
    });

    proc.on?.('exit', (code, signal) => {
      if (proc !== child) return;
      child = null;
      activeChildPort = 0;
      edgeProxy?.setTarget(null);
      if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
      activeOtaDownloads = 0;
      resolveOtaDrainWaiters();
      if (stopping || proc.__retired) return;
      const uptimeMs = Date.now() - spawnedAt;
      lastChildExit = { at: new Date().toISOString(), code: Number.isInteger(code) ? code : null, signal: signal ? String(signal) : '', uptimeMs: Math.max(0, Math.round(uptimeMs)) };
      if (pendingUpgrade && code !== 0 && uptimeMs < crashWindowMs && previousDir) {
        failedSha = activeSha; manifestEtag = ''; nextBootReason = 'rollback_restart';
        const rollbackDir = previousDir, rollbackSha = previousSha, rollbackVersion = previousVersion;
        activeDir = rollbackDir; activeSha = rollbackSha; activeVersion = rollbackVersion;
        activeSeq = previousSeq; acceptedSeq = previousAcceptedSeq;
        previousDir = ''; previousSha = ''; previousVersion = ''; previousSeq = 0; previousAcceptedSeq = 0; pendingUpgrade = false; consecutiveRapidCrashes = 0;
        persistActiveRelease();
        upgradeHealth.recordRollback({ stage: 'health', errorCode: 'EARLY_EXIT', restoredVersion: rollbackVersion });
        syncStatus({ state: 'rolled_back', lastError: `New release crashed (code=${code}, signal=${signal || 'none'}) within ${crashWindowMs}ms; rolled back` });
        logger.warn?.(`[stackchan-supervisor] ${updateStatus.lastError}`);
        const reclaimed = useRollingProxy ? retirement.reclaimIfMatches({ releaseDir: rollbackDir, sha: rollbackSha }) : null;
        if (reclaimed) {
          activeRelayLifecycle = { bootReason: 'rollback_restart', lastExit: lastChildExit, activatedAt: nextMonotonicActivatedAt() };
          child = reclaimed.proc; child.__retired = false; activeChildPort = reclaimed.port; spawnedAt = Date.now();
          edgeProxy?.setDrainingTarget?.(null); edgeProxy?.setTarget({ host: '127.0.0.1', port: reclaimed.port });
          armHealthyTimer(child); attachActiveChildHandlers(child);
          const rollbackStatus = publishRollingState();
          if (typeof child.send === 'function' && child.connected !== false) {
            try {
              child.send({
                type: 'activate', seq: rollingStateSeq, updateStatus: rollbackStatus,
                rollingUpdate: rollbackStatus?.rollingUpdate || null, relayLifecycle: activeRelayLifecycle,
              }, (err) => { if (err) logger.warn?.(`[stackchan-supervisor] rollback reactivate IPC failed: ${err?.message || err}`); });
            } catch (err) { logger.warn?.(`[stackchan-supervisor] rollback reactivate IPC failed: ${err?.message || err}`); }
          }
          return;
        }
        spawnChild();
        return;
      }
      if (uptimeMs >= crashWindowMs) {
        consecutiveRapidCrashes = 0;
        commitPendingUpgrade();
      }
      let delayMs = Math.max(0, Number(restartBackoffBaseMs) || 1000);
      if (code !== 0 && uptimeMs < crashWindowMs) {
        consecutiveRapidCrashes += 1;
        if (maxRapidCrashes > 0 && consecutiveRapidCrashes >= maxRapidCrashes) {
          const errMsg = `Child crashed ${consecutiveRapidCrashes} consecutive times within ${crashWindowMs}ms (code=${code}, signal=${signal || 'none'}); exiting for supervisor restart`;
          syncStatus({ state: 'error', lastError: errMsg });
          (logger.error || logger.warn)?.call(logger, `[stackchan-supervisor] ${errMsg}`);
          stopping = true;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if (initialCheckTimer) { clearTimeout(initialCheckTimer); initialCheckTimer = null; }
          if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
          if (typeof onFatalExit === 'function') {
            try { onFatalExit({ consecutiveRapidCrashes, code, signal, lastError: errMsg }); } catch {}
          }
          return;
        }
        delayMs = Math.min(
          Math.max(0, Number(restartBackoffMaxMs) || 15_000),
          delayMs * (2 ** Math.max(0, consecutiveRapidCrashes - 1)),
        );
      } else {
        consecutiveRapidCrashes = 0;
      }
      nextBootReason = (code !== 0 || Boolean(signal)) ? 'crash_restart' : 'process_restarted';
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      restartTimer = setTimeout(() => { restartTimer = null; if (!stopping && !child) spawnChild(); }, delayMs);
      restartTimer.unref?.();
    });
  }

  function spawnChild() {
    if (stopping) return null;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
    activeRelayLifecycle = { bootReason: nextBootReason, lastExit: lastChildExit, activatedAt: nextMonotonicActivatedAt() };
    const entry = path.join(activeDir, 'src', 'index.mjs');
    const proc = spawnFn(process.execPath, [entry], {
      cwd: activeDir,
      env: buildChildEnv({ sha: activeSha, version: activeVersion, standby: false }),
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child = proc;
    activeChildPort = 0;
    spawnedAt = Date.now();
    armHealthyTimer(proc);
    attachActiveChildHandlers(proc);
    return proc;
  }

  async function stopProcGracefully(proc, { timeoutMs = stopTimeoutMs, finalKillWaitMs = killWaitMs, sendDrainFirst = false } = {}) {
    if (!proc) return;
    proc.__retired = true;
    if (proc === child && healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      if (child === proc) { child = null; activeChildPort = 0; activeOtaDownloads = 0; resolveOtaDrainWaiters(); }
      return;
    }
    const termMs = Math.max(0, Number(timeoutMs) || 0);
    const killMs = Math.max(0, Number(finalKillWaitMs) || 0);
    await new Promise((resolve) => {
      let done = false;
      let termTimer = null;
      let killTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (termTimer) { clearTimeout(termTimer); termTimer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        resolve();
      };
      proc.once?.('exit', finish);
      termTimer = setTimeout(() => {
        termTimer = null;
        if (done) return;
        try { proc.kill?.('SIGKILL'); } catch { finish(); return; }
        if (done) return;
        if (killMs <= 0) { finish(); return; }
        killTimer = setTimeout(() => { killTimer = null; finish(); }, killMs);
      }, termMs);
      let drainSent = false;
      if (sendDrainFirst && typeof proc.send === 'function' && proc.connected !== false) {
        try {
          proc.send({ type: 'drain_and_shutdown' }, (err) => {
            if (err && !done) { try { proc.kill?.('SIGTERM'); } catch { finish(); } }
          });
          drainSent = true;
        } catch { /* fall through to SIGTERM */ }
      }
      if (!drainSent) {
        try { proc.kill?.('SIGTERM'); } catch { finish(); }
      }
    });
    if (child === proc) {
      child = null;
      activeChildPort = 0;
      activeOtaDownloads = 0;
      resolveOtaDrainWaiters();
    }
  }

  function queryChildActivity(proc) {
    return queryGatewayActivity(proc, {
      timeoutMs: activityQueryTimeoutMs,
      otaDownloads: proc === child ? activeOtaDownloads : 0,
    });
  }

  async function waitForIdleDrain({ isAborted = () => false } = {}) {
    if (!child) return { idle: true, reasons: [] };
    const quietMs = Math.max(0, Number(idleQuietWindowMs) || 0);
    const pollMs = Math.max(20, Number(idlePollIntervalMs) || 500);
    const deadline = Date.now() + Math.max(100, Number(idleDrainTimeoutMs) || 300_000);
    let idleSince = 0;
    let lastReasons = [];

    while (!stopping && !isAborted()) {
      const cur = child;
      if (!cur) return { idle: true, reasons: [] };
      const act = await queryChildActivity(cur);
      if (stopping || isAborted()) return { idle: false, aborted: true, reasons: lastReasons };
      if (act.exited || !child) return { idle: true, reasons: [] };
      const busy = Boolean(act.busy || activeOtaDownloads > 0);
      if (!busy) {
        if (!act.supported) return { idle: true, reasons: [] };
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= quietMs) return { idle: true, reasons: [] };
      } else {
        idleSince = 0;
        lastReasons = act.reasons?.length ? act.reasons : ['busy'];
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { idle: false, timedOut: true, reasons: lastReasons.length ? lastReasons : ['busy'] };
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.min(pollMs, remaining));
        t.unref?.();
      });
    }
    return { idle: false, aborted: true, reasons: lastReasons };
  }

  async function prewarmStandbyRelease(releaseDir, nextSha, nextVersion) {
    const entry = path.join(releaseDir, 'src', 'index.mjs');
    const startedAt = Date.now();
    const totalBudgetMs = Math.max(200, Number(warmupTimeoutMs) || 30_000);
    const proc = spawnFn(process.execPath, [entry], {
      cwd: releaseDir,
      env: buildChildEnv({ sha: nextSha, version: nextVersion, standby: true }),
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    standbyChild = proc;

    const readyRes = await new Promise((resolve) => {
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
        if (!msg || typeof msg !== 'object' || msg.type !== 'gateway_ready') return;
        const p = Number(msg.port);
        if (Number.isInteger(p) && p > 0) finish({ ok: true, port: p });
      };
      const onExit = (code, signal) => finish({ ok: false, exited: true, error: `Standby exited during warmup (code=${code}, signal=${signal || 'none'})` });
      proc.on?.('message', onMsg);
      proc.once?.('exit', onExit);
      const timer = setTimeout(() => finish({ ok: false, error: `Standby warmup timed out after ${totalBudgetMs}ms` }), totalBudgetMs);
      timer.unref?.();
    });

    if (!readyRes.ok || stopping) {
      if (standbyChild === proc) standbyChild = null;
      if (!readyRes.exited) await stopProcGracefully(proc);
      return { ok: false, error: readyRes.error || 'stopping' };
    }

    const procAlive = () => proc.exitCode == null && proc.signalCode == null;
    let exitedAfterReady = false;
    const onLateExit = () => { exitedAfterReady = true; };
    proc.once?.('exit', onLateExit);
    const remainMs = Math.max(200, totalBudgetMs - (Date.now() - startedAt));
    const probe = await healthProbeImpl(readyRes.port, remainMs);
    proc.off?.('exit', onLateExit);
    if (!probe?.ok || stopping || exitedAfterReady || !procAlive()) {
      if (standbyChild === proc) standbyChild = null;
      await stopProcGracefully(proc);
      const errDetail = exitedAfterReady || !procAlive()
        ? 'Standby exited during /healthz verification'
        : `Standby /healthz probe failed: ${probe?.detail || 'unhealthy'}`;
      return { ok: false, error: errDetail };
    }
    return { ok: true, proc, port: readyRes.port };
  }

  function activateStandbyChild(proc, extraPayload = {}) {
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

  async function checkForUpdate() {
    if (!resolvedManifestUrl) return { ok: false, skipped: true, reason: 'no_manifest_url' };
    if (checking) return { ok: false, skipped: true, reason: 'in_flight' };
    if (retirement.hasChild() && getPortHardwareCount(activeChildPort) > 0 && !retirement.isExpired()) {
      return { ok: true, updated: false, deferred: true, reason: 'previous_child_draining' };
    }
    checking = true;
    activeUpgradeStage = 'check'; attemptStartedInCheck = false;
    syncStatus({ lastCheckedAt: new Date().toISOString() });
    try {
      const fetched = await pollReleaseManifest({
        fetchImpl, manifestUrl: resolvedManifestUrl, etag: manifestEtag,
        trustedKeys: trustedReleaseKeys, acceptedSeq, resolveActiveSha: () => activeSha,
      });
      if (!fetched.ok) {
        manifestEtag = '';
        const sigStatus = ['signature-missing', 'signature-invalid', 'unknown-key'].includes(fetched.status) ? fetched.status : '';
        syncStatus({ state: 'error', lastError: fetched.error || fetched.reason, ...(sigStatus ? { signatureStatus: sigStatus } : {}) });
        if (fetched.reason === 'rollback-detected' || fetched.reason === 'invalid-seq') logger.warn?.(`[stackchan-supervisor] rejected manifest: ${fetched.error}`);
        return { ok: false, updated: false, reason: fetched.reason, error: fetched.error || fetched.reason };
      }
      if (fetched.notModified) {
        manifestEtag = fetched.etag || manifestEtag;
        syncStatus({ state: 'up_to_date', lastError: null });
        return { ok: true, updated: false, notModified: true, reason: 'up_to_date', sha256: activeSha };
      }
      const { manifest, remoteSha, seqCheck } = fetched;
      syncStatus({ signatureStatus: fetched.signature?.status || (trustedReleaseKeys.length > 0 ? 'verified' : 'unpinned') });
      if (!SHA256_RE.test(remoteSha)) throw new Error('Manifest missing valid sha256');
      if (remoteSha === activeSha) {
        if (seqCheck.seq > acceptedSeq) { activeSeq = seqCheck.seq; acceptedSeq = seqCheck.seq; persistActiveRelease(); }
        manifestEtag = fetched.etag || '';
        syncStatus({ state: 'up_to_date', lastError: null });
        return { ok: true, updated: false, reason: 'up_to_date', sha256: remoteSha };
      }
      if (failedSha && remoteSha === failedSha) { manifestEtag = fetched.etag || ''; return { ok: true, updated: false, reason: 'skipped_failed_sha', sha256: remoteSha }; }
      manifestEtag = '';
      const nextSeq = seqCheck.seq || acceptedSeq;

      const bundleUrl = new URL(String(manifest.bundleUrl || 'bundle.bin'), resolvedManifestUrl).toString();
      const nextVersion = String(manifest.version || activeVersion).trim();
      attemptStartedInCheck = true;
      upgradeHealth.beginAttempt({ fromVersion: activeVersion, toVersion: nextVersion, fromSha: activeSha, toSha: remoteSha, stage: 'download' });
      activeUpgradeStage = 'download';
      const bundleRes = await fetchImpl(bundleUrl);
      if (!bundleRes.ok) throw new Error(`Bundle fetch failed with HTTP ${bundleRes.status}`);
      const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());
      upgradeHealth.recordStage('download', 'succeeded'); activeUpgradeStage = 'verify';
      const actualSha = crypto.createHash('sha256').update(bundleBuf).digest('hex');
      if (actualSha !== remoteSha) {
        upgradeHealth.recordStage('verify', 'failed', { errorCode: 'SHA_MISMATCH' });
        syncStatus({ state: 'error', lastError: 'Bundle SHA-256 mismatch' });
        return { ok: false, updated: false, error: 'Bundle SHA-256 mismatch', expected: remoteSha, actual: actualSha };
      }
      upgradeHealth.recordStage('verify', 'succeeded'); activeUpgradeStage = 'stage';
      const releaseDir = path.join(resolvedStateDir, 'releases', remoteSha.slice(0, 12));
      unpackGatewayBundle(bundleBuf, releaseDir);
      upgradeHealth.recordStage('stage', 'succeeded'); activeUpgradeStage = 'apply';
      if (stopping) return { ok: false, updated: false, reason: 'stopping' };
      if (useRollingProxy && !supportsRollingProxyRelease(releaseDir)) {
        failedSha = remoteSha;
        upgradeHealth.recordRollback({ stage: 'stage', errorCode: 'INCOMPATIBLE_SHELL', restoredVersion: activeVersion });
        syncStatus({ state: 'rolled_back', lastError: 'Downloaded release incompatible with rollingProxy IPC' });
        logger.warn?.(`[stackchan-supervisor] ${updateStatus.lastError}`);
        return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: updateStatus.lastError };
      }

      if (useRollingProxy && proxyStartPromise) await proxyStartPromise;
      if (useRollingProxy && child) {
        logger.log?.(`[stackchan-supervisor] blue-green pre-warming release ${remoteSha.slice(0, 12)}...`);
        const warm = await prewarmStandbyRelease(releaseDir, remoteSha, nextVersion);
        if (stopping) return { ok: false, updated: false, reason: 'stopping' };
        if (!warm.ok) {
          failedSha = remoteSha;
          upgradeHealth.recordRollback({ stage: 'health', errorCode: 'HEALTH_TIMEOUT', restoredVersion: activeVersion });
          syncStatus({ state: 'rolled_back', lastError: warm.error });
          logger.warn?.(`[stackchan-supervisor] pre-warm failed for ${remoteSha.slice(0, 12)}, keeping active release untouched: ${warm.error}`);
          return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: warm.error };
        }
        const greenProc = warm.proc;
        let greenDead = greenProc.exitCode != null || greenProc.signalCode != null;
        const onGreenEarlyExit = () => { greenDead = true; };
        if (!greenDead) greenProc.once?.('exit', onGreenEarlyExit);

        const drain = await waitForIdleDrain({ isAborted: () => greenDead });

        if (stopping) { greenProc.off?.('exit', onGreenEarlyExit); if (standbyChild === greenProc) standbyChild = null; await stopProcGracefully(greenProc); return { ok: false, updated: false, reason: 'stopping' }; }
        if (greenDead || greenProc.exitCode != null || greenProc.signalCode != null) {
          greenProc.off?.('exit', onGreenEarlyExit); if (standbyChild === greenProc) standbyChild = null; failedSha = remoteSha;
          upgradeHealth.recordRollback({ stage: 'drain', errorCode: 'EARLY_EXIT', restoredVersion: activeVersion });
          syncStatus({ state: 'rolled_back', lastError: 'Standby exited while waiting for active child to drain' });
          logger.warn?.(`[stackchan-supervisor] ${updateStatus.lastError}`);
          return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: updateStatus.lastError };
        }
        if (!drain.idle) {
          greenProc.off?.('exit', onGreenEarlyExit); if (standbyChild === greenProc) standbyChild = null; await stopProcGracefully(greenProc);
          upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
          syncStatus({ state: 'deferred', lastError: null, deferredReasons: drain.reasons });
          logger.log?.(`[stackchan-supervisor] deferred rolling upgrade while busy (${drain.reasons.join(', ')})`);
          return { ok: true, updated: false, deferred: true, reason: 'deferred_busy', busyReasons: drain.reasons };
        }
        const abortStandby = async () => { greenProc.off?.('exit', onGreenEarlyExit); if (standbyChild === greenProc) standbyChild = null; await stopProcGracefully(greenProc); };
        const oldChild = child;
        const oldPort = activeChildPort;
        if (activeOtaDownloads > 0) {
          await abortStandby();
          upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
          syncStatus({ state: 'deferred', lastError: null, deferredReasons: ['ota_download'] });
          logger.log?.('[stackchan-supervisor] deferred rolling upgrade: OTA download in progress before activate');
          return { ok: true, updated: false, deferred: true, reason: 'deferred_busy', busyReasons: ['ota_download'] };
        }
        let oldHasHw = getPortHardwareCount(oldPort) > 0;
        if (!oldHasHw && retirement.hasChild()) oldHasHw = ((await queryChildActivity(oldChild)).connectedDevices || 0) > 0;
        if (stopping) { await abortStandby(); return { ok: false, updated: false, reason: 'stopping' }; }
        if (greenDead || greenProc.exitCode != null || greenProc.signalCode != null) {
          await abortStandby(); failedSha = remoteSha; upgradeHealth.recordRollback({ stage: 'activate', errorCode: 'EARLY_EXIT', restoredVersion: activeVersion }); syncStatus({ state: 'rolled_back', lastError: 'Standby exited before activate' });
          return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: updateStatus.lastError };
        }
        if (retirement.hasChild() && oldHasHw) {
          if (!retirement.isExpired()) {
            await abortStandby(); upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' }); syncStatus({});
            return { ok: true, updated: false, deferred: true, reason: 'previous_child_draining' };
          }
          await retirement.retireNow();
          if (stopping || greenDead || greenProc.exitCode != null || greenProc.signalCode != null) {
            await abortStandby();
            if (stopping) return { ok: false, updated: false, reason: 'stopping' };
            failedSha = remoteSha; upgradeHealth.recordRollback({ stage: 'activate', errorCode: 'EARLY_EXIT', restoredVersion: activeVersion }); syncStatus({ state: 'rolled_back', lastError: 'Standby exited while retiring expired previous child' });
            return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: updateStatus.lastError };
          }
          if (activeOtaDownloads > 0) {
            await abortStandby(); upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' }); syncStatus({ state: 'deferred', lastError: null, deferredReasons: ['ota_download'] });
            return { ok: true, updated: false, deferred: true, reason: 'deferred_busy', busyReasons: ['ota_download'] };
          }
        }

        const actRes = await activateStandbyChild(greenProc, { deferDeviceSync: true });
        if (stopping) { await abortStandby(); return { ok: false, updated: false, reason: 'stopping' }; }
        if (!actRes.ok || greenDead || greenProc.exitCode != null || greenProc.signalCode != null) {
          await abortStandby(); failedSha = remoteSha; upgradeHealth.recordRollback({ stage: 'activate', errorCode: actRes.ok ? 'EARLY_EXIT' : 'IPC_FAILED', restoredVersion: activeVersion }); syncStatus({ state: 'rolled_back', lastError: actRes.error || 'Standby exited before cutover' });
          return { ok: false, updated: false, rolledBack: true, failedSha: remoteSha, error: updateStatus.lastError };
        }
        if (activeOtaDownloads > 0) {
          await abortStandby();
          upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' });
          syncStatus({ state: 'deferred', lastError: null, deferredReasons: ['ota_download'] });
          logger.log?.('[stackchan-supervisor] deferred rolling upgrade: OTA download started during activate');
          return { ok: true, updated: false, deferred: true, reason: 'deferred_busy', busyReasons: ['ota_download'] };
        }
        if (retirement.hasChild() && !retirement.isExpired() && getPortHardwareCount(oldPort) > 0) {
          await abortStandby(); upgradeHealth.recordStage('drain', 'deferred', { errorCode: 'BUSY_DEFERRED' }); syncStatus({});
          return { ok: true, updated: false, deferred: true, reason: 'previous_child_draining' };
        }

        standbyChild = null;
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        activeOtaDownloads = 0; resolveOtaDrainWaiters();
        previousDir = activeDir; previousSha = activeSha; previousVersion = activeVersion; previousSeq = activeSeq; previousAcceptedSeq = acceptedSeq;
        activeDir = releaseDir; activeSha = remoteSha; activeVersion = nextVersion; activeSeq = nextSeq; acceptedSeq = nextSeq; failedSha = ''; pendingUpgrade = true; manifestEtag = fetched.etag || '';
        activeRelayLifecycle = { bootReason: 'hot_update', lastExit: null, activatedAt: nextMonotonicActivatedAt() };
        upgradeHealth.recordStage('apply', 'succeeded'); upgradeHealth.recordStage('handoff', 'succeeded');
        upgradeHealth.recordStage('activate', 'succeeded'); upgradeHealth.recordStage('health', 'in_progress');
        syncStatus({ state: 'updated', lastUpdatedAt: activeRelayLifecycle.activatedAt, lastError: null, deferredReasons: [] });
        child = greenProc; activeChildPort = warm.port; spawnedAt = Date.now();
        edgeProxy?.setTarget({ host: '127.0.0.1', port: warm.port });
        armHealthyTimer(greenProc); attachActiveChildHandlers(greenProc); greenProc.off?.('exit', onGreenEarlyExit);
        logger.log?.(`[stackchan-supervisor] blue-green cutover -> ${activeSha.slice(0, 12)} (127.0.0.1:${warm.port}); draining previous child`);
        if (retirement.hasChild()) await stopProcGracefully(oldChild, { sendDrainFirst: true });
        else retirement.start(oldChild, oldPort, { releaseDir: previousDir, sha: previousSha, version: previousVersion });
        publishRollingState({ startDeviceSync: true });
        return { ok: true, updated: true, rolling: true, version: activeVersion, sha256: activeSha, activeDir, port: warm.port };
      }

      if (activeOtaDownloads > 0) {
        logger.log?.(`[stackchan-supervisor] deferring hot-update swap while ${activeOtaDownloads} OTA download(s) are in progress...`);
        await waitForOtaDrain();
      }
      if (stopping) return { ok: false, updated: false, reason: 'stopping' };
      previousDir = activeDir; previousSha = activeSha; previousVersion = activeVersion; previousSeq = activeSeq; previousAcceptedSeq = acceptedSeq;
      activeDir = releaseDir; activeSha = remoteSha; activeVersion = nextVersion; activeSeq = nextSeq; acceptedSeq = nextSeq; manifestEtag = fetched.etag || '';
      pendingUpgrade = true; nextBootReason = 'hot_update'; lastChildExit = null;
      upgradeHealth.recordStage('apply', 'succeeded'); upgradeHealth.recordStage('handoff', 'succeeded');
      upgradeHealth.recordStage('activate', 'in_progress'); upgradeHealth.recordStage('health', 'in_progress');
      syncStatus({ state: 'updated', lastUpdatedAt: new Date().toISOString(), lastError: null });

      await stopProcGracefully(child);
      if (!stopping) spawnChild();
      return { ok: true, updated: true, version: activeVersion, sha256: activeSha, activeDir };
    } catch (err) {
      const message = err?.message || String(err);
      if (attemptStartedInCheck) upgradeHealth.recordError(activeUpgradeStage || 'check', err);
      syncStatus({ state: 'error', lastError: message });
      logger.warn?.(`[stackchan-supervisor] update check failed: ${message}`);
      return { ok: false, updated: false, error: message };
    } finally {
      checking = false;
      if (child && !stopping) { if (useRollingProxy) publishRollingState(); else pushStatusToChild(); }
    }
  }

  function start() {
    stopping = false;
    if (useRollingProxy && edgeProxy) {
      if (!proxyStartPromise) {
        proxyStartPromise = edgeProxy.start()
          .then(() => {
            if (!stopping && !child) {
              consecutiveRapidCrashes = 0;
              spawnChild();
            }
          })
          .catch((err) => {
            const errMsg = `Edge proxy failed to listen on ${proxyHost}:${proxyPort}: ${err?.message || err}`;
            syncStatus({ state: 'error', lastError: errMsg });
            (logger.error || logger.warn)?.call(logger, `[stackchan-supervisor] ${errMsg}`);
            stopping = true;
            if (typeof onFatalExit === 'function') {
              try { onFatalExit({ lastError: errMsg, error: err }); } catch {}
            }
          });
      }
    } else if (!child) {
      consecutiveRapidCrashes = 0;
      spawnChild();
    }
    const resolvedInitialDelayMs = initialCheckDelayMs === null ? 0 : Number(initialCheckDelayMs);
    if (resolvedManifestUrl && pollIntervalMs > 0) {
      if (!pollTimer) {
        pollTimer = setInterval(() => { void checkForUpdate(); }, Math.max(1000, Number(pollIntervalMs) || 300_000));
        pollTimer.unref?.();
      }
      if (!initialCheckTimer && Number.isFinite(resolvedInitialDelayMs) && resolvedInitialDelayMs > 0) {
        initialCheckTimer = setTimeout(() => {
          initialCheckTimer = null;
          if (!stopping) void checkForUpdate();
        }, resolvedInitialDelayMs);
        initialCheckTimer.unref?.();
      }
    }
    return getState();
  }

  async function waitForReady(timeoutMs = warmupTimeoutMs) {
    if (!useRollingProxy) return true;
    if (proxyStartPromise) await proxyStartPromise;
    if (activeChildPort > 0 && edgeProxy?.getTarget()) return true;
    const waitMs = Math.max(100, Number(timeoutMs) || 30_000);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        readyWaiters.delete(onReady);
        resolve(ok);
      };
      const onReady = () => finish(true);
      readyWaiters.add(onReady);
      const t = setTimeout(() => finish(false), waitMs);
      t.unref?.();
    });
  }

  async function stop() {
    stopping = true;
    resolveOtaDrainWaiters();
    resolveReadyWaiters();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (initialCheckTimer) { clearTimeout(initialCheckTimer); initialCheckTimer = null; }
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
    if (pruneHandle) { pruneHandle.cancel(); pruneHandle = null; }
    const sc = standbyChild;
    standbyChild = null;
    if (sc) await stopProcGracefully(sc);
    await retirement.stop();
    await stopProcGracefully(child, { sendDrainFirst: useRollingProxy });
    if (edgeProxy) await edgeProxy.close();
  }

  const getState = () => ({
    activeDir, activeSha, activeVersion, activeSeq, acceptedSeq, failedSha, pendingUpgrade, consecutiveRapidCrashes,
    rollingProxy: useRollingProxy,
    proxyAddress: edgeProxy?.getAddress() || null,
    activeChildPort,
    retirement: retirement.getState(),
    updateStatus: { ...updateStatus },
  });
  return { start, stop, checkForUpdate, waitForReady, getState, getProxyAddress: () => edgeProxy?.getAddress() || null };
}

function resolveManifestUrlFromEnv(env = process.env) {
  const explicit = String(env.STACKCHAN_MANIFEST_URL || '').trim();
  if (explicit) return explicit;
  const hubUrl = String(env.HUB_URL || '').trim().replace(/\/+$/, '');
  return hubUrl ? `${hubUrl}/releases/stackchan-gateway/manifest.json` : '';
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const rollingProxy = !['0', 'false', 'off', 'no'].includes(String(process.env.STACKCHAN_ROLLING_PROXY ?? 'true').trim().toLowerCase());
  const supervisor = createGatewaySupervisor({
    manifestUrl: resolveManifestUrlFromEnv(process.env),
    currentDir: DEFAULT_GATEWAY_DIR,
    stateDir: process.env.STACKCHAN_STATE_DIR || DEFAULT_STATE_DIR,
    pollIntervalMs: Number(process.env.STACKCHAN_POLL_INTERVAL_MS || 5 * 60_000),
    rollingProxy,
    proxyHost: process.env.STACKCHAN_HOST || '127.0.0.1',
    proxyPort: Number(process.env.STACKCHAN_PORT || process.env.PORT || 18790),
    warmupTimeoutMs: Number(process.env.STACKCHAN_WARMUP_TIMEOUT_MS || 30_000),
    idleDrainTimeoutMs: Number(process.env.STACKCHAN_IDLE_DRAIN_TIMEOUT_MS || 5 * 60_000),
    idleQuietWindowMs: Number(process.env.STACKCHAN_IDLE_QUIET_MS || 1500),
    retireTimeoutMs: Number(process.env.STACKCHAN_RETIRE_TIMEOUT_MS || 30 * 60_000),
    retirePolicy: process.env.STACKCHAN_RETIRE_POLICY || 'preserve',
    onFatalExit: () => process.exit(1),
  });
  supervisor.start();
  const shutdown = async () => {
    await supervisor.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
