import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { loadCopilotSdk } from './sdkLoader.mjs';
import { sanitizeRelayText } from './sanitize.mjs';

function readWorkerPackageVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {}
  return '0.2.123';
}

export const COPILOT_WORKER_VERSION = readWorkerPackageVersion();

export function sendActiveSessionsSnapshot(snapshot) {
  if (typeof process.send !== 'function' || process.connected === false) return;
  try {
    process.send(snapshot, () => {});
  } catch {}
}
import { defaultManagedReposRoot } from '../../shared/gitRepo.mjs';
import { GITHUB_USER_ENV_KEYS, mergeWindowsUserEnv } from '../../shared/winEnv.mjs';
import { createCopilotDeviceAuthController } from './copilotDeviceAuth.mjs';
import { DEFAULT_COPILOT_MODELS } from './models.mjs';
import {
  checkCopilotCliAuth,
  createCopilotRunner,
  isCopilotRuntimeBin,
  resolveDisableBuiltinMcps,
  resolveLatestCopilotBin,
} from './runner.mjs';
import {
  collectCopilotWorkspaceTree,
  defaultAppDbPath,
  defaultSessionStateRoot,
  readCopilotSessionHistory,
} from './sessions.mjs';

export function defaultWorkspacesBaseRoot(env = process.env, homeDir = os.homedir()) {
  const configured = env && (env.COPILOT_HUB_WORKSPACES_ROOT || env.WEB_AGENT_HUB_WORKSPACES_ROOT);
  if (configured && String(configured).trim()) {
    return String(configured).trim();
  }
  return path.join(homeDir || os.homedir(), '.copilot', 'workspaces');
}

export function createCopilotHubBridge(rawEnv = process.env, overrides = {}) {
  const env = rawEnv === process.env
    ? mergeWindowsUserEnv(rawEnv, {
        prefixes: ['COPILOT_HUB_', 'WEB_AGENT_HUB_', 'COPILOT_WORKER_', 'COPILOT_CLI_', 'HUB_GITHUB_'],
      })
    : rawEnv;
  const hubUrl = String(env.COPILOT_HUB_URL || env.WEB_AGENT_HUB_URL || '').trim();
  const hostId = env.COPILOT_HUB_HOST_ID || 'copilot-pc';
  const hostToken = env.COPILOT_HUB_HOST_TOKEN || '';
  const displayName = env.COPILOT_HUB_DISPLAY_NAME || 'Copilot CLI 助手';
  const machine = env.COPILOT_HUB_MACHINE || env.WEB_AGENT_HUB_MACHINE || '';
  const workspacesBaseRoot = defaultWorkspacesBaseRoot(env);
  try {
    if (!fs.existsSync(workspacesBaseRoot)) {
      fs.mkdirSync(workspacesBaseRoot, { recursive: true });
    }
  } catch {
    // best effort
  }
  const managedReposRoot = overrides.managedReposRoot || defaultManagedReposRoot(env);
  const sessionStateRoot = defaultSessionStateRoot(env);
  const appDbPath = defaultAppDbPath(env);
  const repoFilter = env.COPILOT_WORKER_REPO_FILTER || '';

  let workspacesMap = {};
  if (env.WEB_AGENT_HUB_WORKSPACES_JSON) {
    try {
      workspacesMap = JSON.parse(env.WEB_AGENT_HUB_WORKSPACES_JSON);
    } catch {
      workspacesMap = {};
    }
  }

  const ownerOnly = env.COPILOT_WORKER_OWNER_ONLY !== '0';
  const disableBuiltinMcps = resolveDisableBuiltinMcps({ ownerOnly, env });
  const resolvedCopilotBin = resolveLatestCopilotBin({ env });
  const engine = env.COPILOT_WORKER_ENGINE || 'sdk';
  const logger = overrides.logger || console;
  const fetchImpl = overrides.fetchImpl || globalThis.fetch;
  let sdkAvailable = false;
  let lastHeartbeatSdkAvailable = null;
  let lastHeartbeatAuthStatus = null;
  let heartbeatRefreshPending = false;
  let heartbeatRefreshScheduled = false;
  let lastAuthEvidence = null;
  let runtimeAuthStatus = null;
  let bridge = null;
  const getCopilotAuthStatus = () => {
    const probe = checkCopilotCliAuth({ env, configDir: env.COPILOT_WORKER_CONFIG_DIR || '' });
    if (probe.source === 'unknown') return runtimeAuthStatus || 'unknown';
    const evidence = `${probe.source}:${probe.fingerprint || ''}`;
    if (lastAuthEvidence !== null && evidence !== lastAuthEvidence) runtimeAuthStatus = null;
    lastAuthEvidence = evidence;
    return runtimeAuthStatus || (probe.ok ? 'authenticated' : 'auth_required');
  };
  const requestHeartbeatRefresh = () => {
    if (!bridge || bridge.stopped) return;
    heartbeatRefreshPending = true;
    if (bridge._heartbeatInFlight || heartbeatRefreshScheduled) return;
    heartbeatRefreshScheduled = true;
    setImmediate(() => {
      heartbeatRefreshScheduled = false;
      if (heartbeatRefreshPending && !bridge.stopped) {
        bridge.sendHeartbeat().catch(() => logger.warn('[copilot-worker] Heartbeat refresh failed.'));
      }
    }).unref?.();
  };
  const reportCopilotAuthStatus = (status) => {
    getCopilotAuthStatus();
    if (status === 'auth_required' && runtimeAuthStatus !== status) logger.warn('[copilot-worker] copilot_auth_required');
    runtimeAuthStatus = status;
    if (status !== lastHeartbeatAuthStatus) requestHeartbeatRefresh();
  };
  const sdkLoader = async () => {
    const mod = await (overrides.sdkLoader || loadCopilotSdk)({
      env, logger, copilotBin: resolvedCopilotBin, workerVersion: COPILOT_WORKER_VERSION,
    });
    if (typeof mod?.CopilotClient !== 'function') throw new Error('Copilot SDK does not export CopilotClient');
    const becameAvailable = !sdkAvailable;
    sdkAvailable = true;
    if (becameAvailable && lastHeartbeatSdkAvailable === false) requestHeartbeatRefresh();
    return mod;
  };

  const runner = overrides.runner || createCopilotRunner({
    copilotBin: resolvedCopilotBin,
    engine,
    sdkLoader,
    ownerOnly,
    disableBuiltinMcps,
    configDir: env.COPILOT_WORKER_CONFIG_DIR || '',
    skillDirs: env.COPILOT_WORKER_SKILL_DIRS || '',
    defaultModel: env.COPILOT_WORKER_DEFAULT_MODEL || '',
    sessionStateRoot,
    ...(env.COPILOT_WORKER_TURN_POOL_MAX !== undefined ? { turnPoolMax: Number(env.COPILOT_WORKER_TURN_POOL_MAX) } : {}),
    ...(env.COPILOT_WORKER_CLIENT_IDLE_MS !== undefined ? { turnClientIdleMs: Number(env.COPILOT_WORKER_CLIENT_IDLE_MS) } : {}),
    ...(env.COPILOT_WORKER_SESSION_IDLE_MS !== undefined ? { turnSessionIdleMs: Number(env.COPILOT_WORKER_SESSION_IDLE_MS) } : {}),
    ...(env.COPILOT_WORKER_SKILL_BUDGET_CACHE_TTL_MS !== undefined ? { skillBudgetCacheTtlMs: Number(env.COPILOT_WORKER_SKILL_BUDGET_CACHE_TTL_MS) } : {}),
    ...(env.COPILOT_WORKER_AUTOPILOT_MAX_CONTINUES !== undefined ? { autopilotMaxContinues: env.COPILOT_WORKER_AUTOPILOT_MAX_CONTINUES } : {}),
    onAuthStatus: reportCopilotAuthStatus,
    logger,
  });

  // Live tail watcher for bound Copilot Desktop App sessions (pushes new messages over Web PubSub)
  let watchedSid = '';
  let watchedHubSessionId = '';
  let watchedMtimeMs = 0;
  let watchedSize = 0;
  let watchedSeenIds = new Set();
  let watchTimer = null;

  const stopWatcher = () => {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    watchedSid = '';
    watchedHubSessionId = '';
  };

  const pollWatchedSession = () => {
    if (!bridge || !watchedSid || !watchedHubSessionId) return;
    // Never mirror events.jsonl while this hub session has an active/preparing/draining web-driven turn
    // (including turns owned by a draining previous worker): otherwise intermediate assistant messages
    // split into standalone bubbles or prematurely clear the web streaming UI.
    const isBusy = typeof bridge.isSessionBusy === 'function'
      ? bridge.isSessionBusy(watchedHubSessionId)
      : Boolean(
          bridge.activeSessionTurns
          && Array.from(bridge.activeSessionTurns.values()).some((entry) => entry && entry.sessionId === watchedHubSessionId),
        );
    if (isBusy) {
      const safeSidBusy = watchedSid.replace(/[^a-zA-Z0-9._-]/g, '');
      const busyPath = path.join(sessionStateRoot, safeSidBusy, 'events.jsonl');
      try {
        const st = fs.statSync(busyPath);
        watchedMtimeMs = st.mtimeMs;
        watchedSize = st.size;
      } catch {}
      const latest = readCopilotSessionHistory(safeSidBusy, { sessionStateRoot, limit: 40 });
      for (const m of latest) watchedSeenIds.add(m.messageId);
      return;
    }
    const safeSid = watchedSid.replace(/[^a-zA-Z0-9._-]/g, '');
    const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
    let stat;
    try {
      stat = fs.statSync(eventsPath);
    } catch {
      return;
    }
    if (stat.mtimeMs === watchedMtimeMs && stat.size === watchedSize) return;
    watchedMtimeMs = stat.mtimeMs;
    watchedSize = stat.size;
    const history = readCopilotSessionHistory(safeSid, { sessionStateRoot, limit: 40 });
    for (const msg of history) {
      if (watchedSeenIds.has(msg.messageId)) continue;
      watchedSeenIds.add(msg.messageId);
      bridge.publishToSession(watchedHubSessionId, 'session.message', '', { message: msg });
    }
    if (watchedSeenIds.size > 400) {
      watchedSeenIds = new Set(history.map((m) => m.messageId));
    }
  };

  const onSessionBound = (copilotSid, hubSessionId) => {
    const safeSid = String(copilotSid || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeSid || !hubSessionId) return;
    if (watchedSid === safeSid && watchedHubSessionId === hubSessionId && watchTimer) return;
    stopWatcher();
    watchedSid = safeSid;
    watchedHubSessionId = String(hubSessionId);
    const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
    try {
      const stat = fs.statSync(eventsPath);
      watchedMtimeMs = stat.mtimeMs;
      watchedSize = stat.size;
    } catch {
      watchedMtimeMs = 0;
      watchedSize = 0;
    }
    const initial = readCopilotSessionHistory(safeSid, { sessionStateRoot, limit: 40 });
    watchedSeenIds = new Set(initial.map((m) => m.messageId));
    watchTimer = setInterval(pollWatchedSession, 1500);
    if (typeof watchTimer.unref === 'function') watchTimer.unref();
  };

  const sessionMapPath = env.COPILOT_WORKER_SESSION_MAP_PATH || path.join(os.homedir(), '.copilot', 'web-agent-hub-session-map.json');
  const resolveMappedCopilotSessionId = (hubSessionId) => {
    if (!hubSessionId) return '';
    try {
      if (!fs.existsSync(sessionMapPath)) return '';
      const raw = JSON.parse(fs.readFileSync(sessionMapPath, 'utf8'));
      return raw && typeof raw[hubSessionId] === 'string' ? raw[hubSessionId] : '';
    } catch {
      return '';
    }
  };

  const sessionLockDir = env.COPILOT_WORKER_SESSION_LOCK_DIR !== undefined
    ? String(env.COPILOT_WORKER_SESSION_LOCK_DIR || '')
    : (env.NODE_ENV === 'test' ? '' : path.join(os.homedir(), '.copilot', 'web-agent-hub-session-locks'));

  const copilotAuthController = overrides.copilotAuthController !== undefined
    ? overrides.copilotAuthController
    : createCopilotDeviceAuthController({
      copilotBin: resolvedCopilotBin,
      configDir: env.COPILOT_WORKER_CONFIG_DIR || '',
      env,
      emit: (payload) => bridge._emitCopilotAuthStatus(payload),
      onSucceeded: async () => {
        await runner.invalidateAuthCache?.();
        reportCopilotAuthStatus('authenticated');
      },
      logger,
    });

  bridge = new WebAgentHubBridge({
    hubUrl,
    hostId,
    hostToken,
    displayName,
    machine,
    adapterType: 'copilot-cli',
    version: COPILOT_WORKER_VERSION,
    maxConcurrentTurns: env.WEB_AGENT_HUB_MAX_CONCURRENT_TURNS,
    maxInteractiveOverflowSlots: env.WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS,
    maxQueuedTurns: env.WEB_AGENT_HUB_MAX_QUEUED_TURNS,
    sessionLockDir,
    workspacesMap,
    workspacesBaseRoot,
    managedReposRoot,
    getModels: () => ({ models: [...DEFAULT_COPILOT_MODELS], modelsSource: 'fallback' }),
    onActiveSessions: sendActiveSessionsSnapshot,
    getControlPlaneInfo: () => {
      const skillBudget = typeof runner.getSkillBudgetInfo === 'function' ? runner.getSkillBudgetInfo() : null;
      const update = typeof overrides.getUpdateStatus === 'function' ? overrides.getUpdateStatus() : null;
      const supervisor = {};
      for (const key of ['supervisorVersion', 'supervisorSha', 'supervisorAutoUpdateCapable', 'pendingSupervisorUpgrade']) {
        if (update && Object.hasOwn(update, key)) supervisor[key] = update[key];
      }
      return {
        runtimeMode: env.COPILOT_WORKER_RUNTIME_MODE === 'http-release' ? 'http-release' : 'local-checkout',
        autoUpdateEnabled: Boolean(env.COPILOT_WORKER_SUPERVISOR_MODE) && env.COPILOT_WORKER_AUTO_UPDATE !== '0',
        ...(copilotAuthController?.isSupported?.() === true ? { copilotAuthDeviceLogin: true } : {}),
        ...(skillBudget ? { skillBudget } : {}),
        ...supervisor,
      };
    },
    getWorkspaceTree: () => collectCopilotWorkspaceTree({ sessionStateRoot, appDbPath, repoFilter, managedReposRoot }),
    getMcpServers: async () => {
      if (runner && typeof runner.listMcpServers === 'function') {
        const res = await runner.listMcpServers({ workspaceDir: workspacesBaseRoot, passiveOnly: true }).catch(() => null);
        if (res && Array.isArray(res.servers)) return res.servers;
      }
      return null;
    },
    readSessionHistory: (sid, hubSessionId) => {
      const effectiveSid = sid || resolveMappedCopilotSessionId(hubSessionId);
      if (!effectiveSid) return [];
      return readCopilotSessionHistory(effectiveSid, { sessionStateRoot });
    },
    onSessionBound,
    runner,
    copilotAuthController,
    ...overrides,
    githubAuthOptions: { env, ...overrides.githubAuthOptions },
    // The shared bridge allowlists telemetry; enrich only this adapter's heartbeat.
    fetchImpl: (url, options) => {
      if (url === `${hubUrl.replace(/\/+$/, '')}/api/hosts/heartbeat` && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        heartbeatRefreshPending = false;
        lastHeartbeatSdkAvailable = sdkAvailable;
        lastHeartbeatAuthStatus = getCopilotAuthStatus();
        body.controlPlane = { ...body.controlPlane, sdkAvailable, readonlyCapable: sdkAvailable, copilotAuthStatus: lastHeartbeatAuthStatus };
        return fetchImpl(url, { ...options, body: JSON.stringify(body) });
      }
      return fetchImpl(url, options);
    },
  });
  const origSendHeartbeat = bridge.sendHeartbeat.bind(bridge);
  bridge.sendHeartbeat = async (...args) => {
    await origSendHeartbeat(...args);
    while (heartbeatRefreshPending && !bridge.stopped && !bridge._heartbeatInFlight) {
      heartbeatRefreshPending = false;
      await origSendHeartbeat(...args);
    }
  };
  bridge._notifyActiveSessions();

  const origStart = bridge.start.bind(bridge);
  let sdkWarmupStarted = false;
  bridge.start = (...args) => {
    if (engine === 'sdk' && (env.NODE_ENV || process.env.NODE_ENV) !== 'test' && !sdkAvailable && !sdkWarmupStarted) {
      sdkWarmupStarted = true;
      Promise.resolve().then(sdkLoader).catch((error) => {
        logger.warn('[copilot-worker] SDK warmup failed', sanitizeRelayText(error.message, 500));
      });
    }
    return origStart(...args);
  };

  const origStop = bridge.stop.bind(bridge);
  bridge.stop = () => {
    stopWatcher();
    origStop();
    return Promise.resolve(runner.stop?.() ?? runner.disposeMcpSessions?.())
      .catch(() => logger.warn('[copilot-worker] Failed to stop runner resources.'));
  };

  const origStartDraining = typeof bridge.startDraining === 'function' ? bridge.startDraining.bind(bridge) : null;
  if (origStartDraining) {
    bridge.startDraining = (onDrained) => {
      stopWatcher();
      if (runner && typeof runner.drainIdle === 'function') {
        Promise.resolve(runner.drainIdle()).catch(() => {});
      }
      return origStartDraining(onDrained);
    };
  }

  return bridge;
}

// Direct CLI invocation: `node adapters/copilot-worker/src/index.mjs`
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain && process.env.NODE_ENV !== 'test') {
  const resolvedEnv = mergeWindowsUserEnv(process.env, {
    prefixes: ['COPILOT_HUB_', 'WEB_AGENT_HUB_', 'COPILOT_WORKER_', 'COPILOT_CLI_', 'HUB_GITHUB_'],
    requiredKeys: ['COPILOT_HUB_HOST_TOKEN'],
    requiredAllKeys: GITHUB_USER_ENV_KEYS,
  });
  if (!resolvedEnv.COPILOT_HUB_URL && !resolvedEnv.WEB_AGENT_HUB_URL) {
    console.error('[copilot-worker] COPILOT_HUB_URL (or WEB_AGENT_HUB_URL) is not set. Set it to your Hub URL or run: node scripts/pair-copilot-worker.mjs --hub <url> --code <pairingCode>');
    process.exit(1);
  }
  if (!resolvedEnv.COPILOT_HUB_HOST_TOKEN) {
    console.error('[copilot-worker] COPILOT_HUB_HOST_TOKEN is not set. Pair this host with `node scripts/pair-copilot-worker.mjs` or create a copilot-cli node in your Hub admin panel first.');
    process.exit(1);
  }
  const authStatus = checkCopilotCliAuth({
    env: resolvedEnv,
    configDir: resolvedEnv.COPILOT_WORKER_CONFIG_DIR || '',
  });
  if (authStatus.source === 'none') {
    const bin = resolveLatestCopilotBin({ env: resolvedEnv });
    const loginCmd = bin === 'copilot' || isCopilotRuntimeBin(bin) ? 'copilot login --device-code' : `& "${bin}" login`;
    console.warn(
      `[copilot-worker] WARNING: Copilot CLI is not configured for sign-in. Run: ${loginCmd}`,
    );
  } else if (authStatus.source === 'unknown') {
    console.warn('[copilot-worker] Could not determine Copilot CLI sign-in from local configuration.');
  }
  let supervisorUpdateStatus = {
    managed: typeof process.send === 'function',
    mode: String(resolvedEnv.COPILOT_WORKER_SUPERVISOR_MODE || (typeof process.send === 'function' ? 'http' : 'standalone')),
    lastResult: typeof process.send === 'function' ? 'idle' : 'unmanaged',
    lastError: '',
    lastCheckedAt: '',
  };
  const initialDrainingSessions = String(resolvedEnv.COPILOT_WORKER_DRAINING_SESSIONS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bridge = createCopilotHubBridge(resolvedEnv, {
    ...(initialDrainingSessions.length > 0 ? { externalDrainingSessions: new Set(initialDrainingSessions) } : {}),
    getUpdateStatus: () => ({ ...supervisorUpdateStatus }),
    onUpdateRequested: () => {
      if (typeof process.send === 'function') {
        try {
          process.send({ type: 'trigger-update' });
        } catch {}
      }
    },
  });
  bridge.start().catch((err) => {
    console.error('[copilot-worker] failed to start:', err);
    process.exit(1);
  });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 3500);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    await bridge.flushActiveTurnsOnShutdown('宿主机 Copilot Worker 重启，本轮执行被中断').catch((error) => {
      console.warn('[copilot-worker] failed to persist shutdown interruptions:', error.message);
    });
    await bridge.stop();
    clearTimeout(forceTimer);
    process.exit(0);
  };
  if (typeof process.send === 'function') {
    process.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'supervisor-status' && msg.updateStatus && typeof msg.updateStatus === 'object') {
        supervisorUpdateStatus = { ...supervisorUpdateStatus, ...msg.updateStatus, managed: true };
        bridge.sendHeartbeat().catch(() => {});
      } else if (msg.type === 'status') {
        try {
          process.send({ type: 'status', ...bridge.getActiveTurnDiagnostics() });
        } catch {}
      } else if (msg.type === 'drain') {
        if (typeof bridge.startDraining === 'function') {
          bridge.startDraining(() => { void shutdown(); });
        } else {
          shutdown();
        }
      } else if (msg.type === 'draining-sessions') {
        if (typeof bridge.setExternalDrainingSessions === 'function') {
          bridge.setExternalDrainingSessions(Array.isArray(msg.sessionIds) ? msg.sessionIds : []);
        }
      } else if (msg.type === 'graceful-shutdown') {
        shutdown();
      }
    });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
