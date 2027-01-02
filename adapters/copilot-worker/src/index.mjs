import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { http1Fetch } from '../../shared/http1Fetch.mjs';
import { resolveAdapterRelayOnly } from '../../shared/bridge/relay.mjs';
import { SleepInhibitor, shouldPreventSleep } from '../../shared/sleepInhibitor.mjs';
import { loadCopilotSdk } from './sdkLoader.mjs';
import { sanitizeRelayText } from './sanitize.mjs';
import { countLocalSessionDirs, pruneLocalSessions } from './sessionPruner.mjs';

function readWorkerPackageVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {}
  return '0.2.160';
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
} from './sessions.mjs';
import { createHistoryParserState } from './historyParser.mjs';
import {
  createCopilotSessionHistoryStore,
  sanitizeCopilotSessionId,
} from './historyReader.mjs';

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
  const fetchImpl = overrides.fetchImpl || http1Fetch;
  let sdkAvailable = false;
  let lastHeartbeatSdkAvailable = null;
  let sdkHeartbeatPending = false;
  let quotaHeartbeatPending = false;
  let bridge = null;
  const sdkLoader = async () => {
    const mod = await (overrides.sdkLoader || loadCopilotSdk)({
      env, logger, copilotBin: resolvedCopilotBin, workerVersion: COPILOT_WORKER_VERSION,
    });
    if (typeof mod?.CopilotClient !== 'function') throw new Error('Copilot SDK does not export CopilotClient');
    const becameAvailable = !sdkAvailable;
    sdkAvailable = true;
    if (becameAvailable && bridge && !bridge.stopped) {
      runner.startQuotaPolling?.(mod);
      if (bridge._heartbeatInFlight) {
        sdkHeartbeatPending = true;
      } else if (lastHeartbeatSdkAvailable === false) {
        setImmediate(() => {
          if (bridge && !bridge.stopped) bridge.sendHeartbeat().catch(() => {});
        }).unref?.();
      }
    }
    return mod;
  };

  const runner = overrides.runner || createCopilotRunner({
    copilotBin: resolvedCopilotBin,
    onQuotaAvailable: () => {
      if (!bridge || bridge.stopped) return;
      if (bridge._heartbeatInFlight) quotaHeartbeatPending = true;
      else return bridge.sendHeartbeat();
    },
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
    logger,
  });

  const ownsHistoryStore = !overrides.historyStore;
  const historyStore = overrides.historyStore || createCopilotSessionHistoryStore({
    sessionStateRoot,
    logger,
    ...(overrides.historyStoreOptions || {}),
  });
  const watchPollIntervalMs = Math.max(20, Math.floor(Number(overrides.watchPollIntervalMs) || 1500));

  // Non-blocking forward-offset live tail watcher for bound Copilot Desktop App sessions
  let watchedSid = '';
  let watchedHubSessionId = '';
  let watchedOffset = -1;
  let watchedLastStatSize = -1;
  let watchedIno = 0;
  let watchedMtimeMs = 0;
  let watchedLastMessageId = '';
  let watchedSeenIds = new Set();
  let watchedParserState = createHistoryParserState();
  let watchInFlight = false;
  let watchedSessionToken = 0;
  let watchTimer = null;

  const stopWatcher = () => {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    watchedSessionToken += 1;
    watchedSid = '';
    watchedHubSessionId = '';
    watchedOffset = -1;
    watchedLastStatSize = -1;
    watchedIno = 0;
    watchedMtimeMs = 0;
    watchedLastMessageId = '';
    watchedSeenIds = new Set();
    watchedParserState = createHistoryParserState();
    watchInFlight = false;
  };

  const isWatchedSessionBusy = (hubSid) => (
    typeof bridge.isSessionBusy === 'function'
      ? bridge.isSessionBusy(hubSid)
      : Boolean(
          (typeof bridge.hasActiveTurn === 'function' && bridge.hasActiveTurn(hubSid))
          || (typeof bridge.isExternallyDraining === 'function' && bridge.isExternallyDraining(hubSid))
          || (bridge.activeSessionTurns
            && Array.from(bridge.activeSessionTurns.values()).some((entry) => entry && entry.sessionId === hubSid)),
        )
  );

  const pollWatchedSession = async () => {
    if (!bridge || bridge.stopped || !watchedSid || !watchedHubSessionId || watchInFlight) return;
    const token = watchedSessionToken;
    const copSid = watchedSid;
    const hubSid = watchedHubSessionId;
    const eventsPath = path.join(sessionStateRoot, copSid, 'events.jsonl');
    watchInFlight = true;
    try {
      const st = await fs.promises.stat(eventsPath).catch(() => null);
      if (!st || !st.isFile() || token !== watchedSessionToken || bridge.stopped) return;

      // Never mirror events.jsonl while this hub session has an active/preparing/draining web-driven turn
      // (including turns owned by a draining previous worker): advance offset with zero disk reads.
      if (isWatchedSessionBusy(hubSid)) {
        watchedOffset = st.size;
        watchedLastStatSize = st.size;
        watchedIno = st.ino;
        watchedMtimeMs = st.mtimeMs;
        watchedParserState = createHistoryParserState();
        return;
      }

      if (watchedOffset < 0) {
        watchedOffset = st.size;
        watchedLastStatSize = st.size;
        watchedIno = st.ino;
        watchedMtimeMs = st.mtimeMs;
        watchedParserState = createHistoryParserState();
        return;
      }

      if (watchedIno && st.ino === watchedIno && st.size === watchedLastStatSize && st.mtimeMs === watchedMtimeMs) {
        return;
      }
      if (watchedIno && st.ino === watchedIno && st.size === watchedOffset) {
        watchedLastStatSize = st.size;
        watchedMtimeMs = st.mtimeMs;
        return;
      }

      const readHistoryForWatch = async (limit, { requireMeta = false } = {}) => {
        if (typeof historyStore.readHistoryWithStatus === 'function') {
          return historyStore.readHistoryWithStatus(copSid, { limit });
        }
        try {
          const messages = await historyStore.readHistory(copSid, { limit });
          const missingMeta = requireMeta
            && typeof historyStore.getCacheEntryMeta === 'function'
            && !historyStore.getCacheEntryMeta(copSid);
          return { messages: Array.isArray(messages) ? messages : [], failed: missingMeta };
        } catch {
          return { messages: [], failed: true };
        }
      };

      const syncWatchedStateFromScan = (history, fallbackStat) => {
        watchedSeenIds = new Set(history.map((m) => m.messageId));
        watchedLastMessageId = history.length > 0 ? history[history.length - 1].messageId : '';
        watchedParserState = createHistoryParserState();
        const meta = historyStore.getCacheEntryMeta?.(copSid);
        const fallbackSize = Number.isFinite(fallbackStat?.size) ? fallbackStat.size : st.size;
        const nextSize = Number.isFinite(meta?.size) ? meta.size : fallbackSize;
        watchedOffset = Number.isFinite(meta?.parsedOffset) ? meta.parsedOffset : nextSize;
        watchedLastStatSize = nextSize;
        watchedIno = (Number.isFinite(meta?.ino) && meta.ino)
          ? meta.ino
          : ((Number.isFinite(fallbackStat?.ino) && fallbackStat.ino) ? fallbackStat.ino : st.ino);
        watchedMtimeMs = Number.isFinite(meta?.mtimeMs)
          ? meta.mtimeMs
          : (Number.isFinite(fallbackStat?.mtimeMs) ? fallbackStat.mtimeMs : st.mtimeMs);
      };

      const truncatedOrReplaced = (watchedIno && st.ino !== watchedIno) || st.size < watchedOffset;
      if (truncatedOrReplaced) {
        const scan = await readHistoryForWatch(60);
        if (token !== watchedSessionToken || bridge.stopped || scan.failed) return;
        syncWatchedStateFromScan(scan.messages, st);
        return;
      }

      if (st.size > watchedOffset) {
        const delta = await historyStore.readDelta(copSid, {
          fromOffset: watchedOffset,
          limit: 60,
          parserState: watchedParserState,
        });
        if (token !== watchedSessionToken || bridge.stopped || delta.failed) return;
        const deltaSize = Number.isFinite(delta.size) ? delta.size : st.size;
        const deltaIno = (Number.isFinite(delta.ino) && delta.ino) ? delta.ino : st.ino;
        const deltaMtime = Number.isFinite(delta.mtimeMs) ? delta.mtimeMs : st.mtimeMs;
        if (isWatchedSessionBusy(hubSid)) {
          watchedOffset = deltaSize;
          watchedLastStatSize = deltaSize;
          watchedIno = deltaIno;
          watchedMtimeMs = deltaMtime;
          watchedParserState = createHistoryParserState();
          return;
        }
        const inoReplaced = Boolean(watchedIno && deltaIno && deltaIno !== watchedIno);
        if (delta.resetRequired || inoReplaced) {
          const isOverflow = Boolean(delta.overflow && !delta.truncated && !inoReplaced);
          const scan = await readHistoryForWatch(60, { requireMeta: isOverflow });
          if (token !== watchedSessionToken || bridge.stopped || scan.failed) return;
          syncWatchedStateFromScan(scan.messages, { size: deltaSize, ino: deltaIno, mtimeMs: deltaMtime });
          // On >maxDeltaBytes overflow while idle, reconcile via a single session.history frame
          // instead of emitting individual session.message frames (which would retroactively dump
          // pre-bind or externally-drained history). On truncation/replacement, silently reseed.
          if (isOverflow && !isWatchedSessionBusy(hubSid) && scan.messages.length > 0) {
            const historyRevision = createHash('sha256').update(JSON.stringify([copSid, scan.messages])).digest('hex');
            bridge.publishToSession(hubSid, 'session.history', '', { dshSessionId: copSid, messages: scan.messages, historyRevision });
          }
          return;
        }
        for (const msg of delta.messages) {
          if (watchedSeenIds.has(msg.messageId) || msg.messageId === watchedLastMessageId) continue;
          watchedSeenIds.add(msg.messageId);
          watchedLastMessageId = msg.messageId;
          bridge.publishToSession(hubSid, 'session.message', '', { message: msg });
        }
        if (watchedSeenIds.size > 400) {
          watchedSeenIds = new Set(Array.from(watchedSeenIds).slice(-200));
        }
        const readEnd = Number.isFinite(delta.readEndOffset) ? delta.readEndOffset : delta.nextOffset;
        const caughtUp = readEnd >= deltaSize;
        watchedOffset = delta.nextOffset;
        watchedLastStatSize = caughtUp ? deltaSize : readEnd;
        watchedIno = deltaIno;
        watchedMtimeMs = caughtUp ? deltaMtime : 0;
      }
    } finally {
      if (token === watchedSessionToken) watchInFlight = false;
    }
  };

  const onSessionBound = (copilotSid, hubSessionId) => {
    const safeSid = sanitizeCopilotSessionId(String(copilotSid || '').replace(/[^a-zA-Z0-9._-]/g, ''));
    if (!safeSid || !hubSessionId) return;
    const nextHubId = String(hubSessionId);
    if (watchedSid === safeSid && watchedHubSessionId === nextHubId && watchTimer) return;
    stopWatcher();
    watchedSid = safeSid;
    watchedHubSessionId = nextHubId;
    const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
    // O(1) metadata stat captures exact bind offset with zero file content read.
    try {
      const stat = fs.statSync(eventsPath);
      watchedOffset = stat.isFile() ? stat.size : 0;
      watchedLastStatSize = watchedOffset;
      watchedIno = stat.isFile() ? stat.ino : 0;
      watchedMtimeMs = stat.isFile() ? stat.mtimeMs : 0;
    } catch {
      watchedOffset = 0;
      watchedLastStatSize = 0;
      watchedIno = 0;
      watchedMtimeMs = 0;
    }
    watchTimer = setInterval(() => {
      void pollWatchedSession().catch(() => {});
    }, watchPollIntervalMs);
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
        if (bridge && !bridge.stopped) {
          void bridge.sendHeartbeat().catch(() => {});
        }
      },
      logger,
    });

  const relayOnly = resolveAdapterRelayOnly({
    explicit: overrides.relayOnly,
    env,
    specificKey: 'COPILOT_HUB_RELAY_ONLY',
  });

  bridge = new WebAgentHubBridge({
    hubUrl,
    hostId,
    hostToken,
    displayName,
    machine,
    adapterType: 'copilot-cli',
    relayOnly,
    version: COPILOT_WORKER_VERSION,
    maxConcurrentTurns: env.WEB_AGENT_HUB_MAX_CONCURRENT_TURNS,
    maxInteractiveOverflowSlots: env.WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS,
    maxQueuedTurns: env.WEB_AGENT_HUB_MAX_QUEUED_TURNS,
    sessionLockDir,
    workspacesMap,
    workspacesBaseRoot,
    managedReposRoot,
    getModels: () => {
      const live = runner && typeof runner.getLiveModels === 'function' ? runner.getLiveModels() : null;
      const liveList = Array.isArray(live?.models) && live.models.length > 0 ? live.models : null;
      const dm = runner && typeof runner.getDefaultModel === 'function' ? runner.getDefaultModel() : '';
      return {
        models: liveList ? [...liveList] : [...DEFAULT_COPILOT_MODELS],
        modelsSource: liveList ? 'live' : 'fallback',
        ...(dm ? { defaultModel: dm } : {}),
      };
    },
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
    getWorkspaceTree: () => collectCopilotWorkspaceTree({ sessionStateRoot, appDbPath, sessionMapPath, repoFilter, managedReposRoot }),
    getMcpServers: async () => {
      if (runner && typeof runner.listMcpServers === 'function') {
        const res = await runner.listMcpServers({ workspaceDir: workspacesBaseRoot, passiveOnly: true }).catch(() => null);
        if (res && Array.isArray(res.servers)) return res.servers;
      }
      return null;
    },
    readSessionHistory: async (sid, hubSessionIdOrOpts, maybeOpts) => {
      const hubSessionId = typeof hubSessionIdOrOpts === 'string' ? hubSessionIdOrOpts : '';
      const readOpts = hubSessionIdOrOpts && typeof hubSessionIdOrOpts === 'object'
        ? hubSessionIdOrOpts
        : (maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : undefined);
      const effectiveSid = sid || resolveMappedCopilotSessionId(hubSessionId);
      if (!effectiveSid) return [];
      return historyStore.readHistory(effectiveSid, readOpts);
    },
    getSessionJournalBytes: async (sid, hubSessionId = '') => {
      const effectiveSid = sid || resolveMappedCopilotSessionId(hubSessionId);
      if (!effectiveSid || typeof historyStore.getJournalBytes !== 'function') return null;
      return historyStore.getJournalBytes(effectiveSid);
    },
    onSessionBound,
    getLocalSessionCount: () => countLocalSessionDirs(sessionStateRoot),
    onPruneLocalSessions: (opts = {}) => {
      let map = {};
      try {
        if (fs.existsSync(sessionMapPath)) {
          const parsed = JSON.parse(fs.readFileSync(sessionMapPath, 'utf8'));
          if (parsed && typeof parsed === 'object') map = parsed;
        }
      } catch {}
      const expandIds = (ids) => {
        const out = [];
        for (const sid of ids || []) {
          if (!sid) continue;
          out.push(sid);
          if (typeof map[sid] === 'string' && map[sid]) out.push(map[sid]);
        }
        return out;
      };
      return pruneLocalSessions({
        root: sessionStateRoot,
        dryRun: opts.dryRun !== false,
        activeSessionIds: expandIds(opts.activeSessionIds),
        exemptSessionIds: expandIds(opts.exemptSessionIds),
        emptyMaxAgeDays: opts.emptyMaxAgeDays,
        maxAgeDays: opts.maxAgeDays,
        maxDelete: opts.maxDelete,
      });
    },
    runner,
    copilotAuthController,
    ...overrides,
    githubAuthOptions: { env, ...overrides.githubAuthOptions },
    // The shared bridge allowlists telemetry; enrich only this adapter's heartbeat.
    fetchImpl: (url, options) => {
      if (url === `${hubUrl.replace(/\/+$/, '')}/api/hosts/heartbeat` && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        if (Object.hasOwn(body, 'controlPlane')) {
          lastHeartbeatSdkAvailable = sdkAvailable;
          body.controlPlane = { ...body.controlPlane, sdkAvailable, readonlyCapable: sdkAvailable };
          return fetchImpl(url, { ...options, body: JSON.stringify(body) });
        }
      }
      return fetchImpl(url, options);
    },
  });
  const origSendHeartbeat = bridge.sendHeartbeat.bind(bridge);
  bridge.sendHeartbeat = async (...args) => {
    await origSendHeartbeat(...args);
    while (!bridge.stopped && !bridge._heartbeatInFlight
      && (quotaHeartbeatPending || (sdkHeartbeatPending && sdkAvailable && lastHeartbeatSdkAvailable !== true))) {
      sdkHeartbeatPending = false;
      quotaHeartbeatPending = false;
      await origSendHeartbeat();
    }
  };
  bridge._notifyActiveSessions();

  const isTestEnv = (env.NODE_ENV || process.env.NODE_ENV) === 'test';
  const sleepInhibitor = overrides.sleepInhibitor !== undefined
    ? overrides.sleepInhibitor
    : new SleepInhibitor({
        enabled: overrides.preventSleep !== undefined
          ? Boolean(overrides.preventSleep)
          : (!isTestEnv && shouldPreventSleep({}, env)),
        spawnImpl: overrides.sleepSpawnImpl,
        logger,
      });

  const origStart = bridge.start.bind(bridge);
  let sdkWarmupStarted = false;
  bridge.start = (...args) => {
    try { sleepInhibitor?.start?.(); } catch {}
    if (engine === 'sdk' && !isTestEnv && !sdkAvailable && !sdkWarmupStarted) {
      sdkWarmupStarted = true;
      Promise.resolve().then(sdkLoader).catch((error) => {
        logger.warn('[copilot-worker] SDK warmup failed', sanitizeRelayText(error.message, 500));
      });
    }
    return origStart(...args);
  };

  const origStop = bridge.stop.bind(bridge);
  bridge.stop = () => {
    try { sleepInhibitor?.stop?.(); } catch {}
    stopWatcher();
    const disposePromise = ownsHistoryStore
      ? Promise.resolve(historyStore.dispose()).catch(() => {})
      : Promise.resolve();
    origStop();
    const runnerPromise = Promise.resolve(runner.stop?.() ?? runner.disposeMcpSessions?.())
      .catch(() => logger.warn('[copilot-worker] Failed to stop runner resources.'));
    return Promise.all([disposePromise, runnerPromise]).then(() => undefined);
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
  if (!authStatus.ok) {
    const bin = resolveLatestCopilotBin({ env: resolvedEnv });
    const loginCmd = bin === 'copilot' || isCopilotRuntimeBin(bin) ? 'copilot login --device-code' : `& "${bin}" login`;
    console.warn(
      `[copilot-worker] WARNING: Copilot CLI does not appear to be logged in (no logged_in_users in ${authStatus.configPath} and no COPILOT_GITHUB_TOKEN/GH_TOKEN). Run: ${loginCmd}`,
    );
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
