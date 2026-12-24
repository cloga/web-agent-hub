import { GITHUB_USER_ENV_KEYS, mergeWindowsUserEnv } from '../../shared/winEnv.mjs';
import { http1Fetch } from '../../shared/http1Fetch.mjs';
import {
  RUNTIME_VERSION,
  SleepInhibitor,
  WebAgentHubBridge,
  buildPeerMessagePrompt,
  collectAvailableModels,
  collectWorkspaceTree,
  createCordisRunner,
  createUserPromptMessage,
  readDshSessionHistory,
  startRuntime,
  stripSystemInjections,
  toDshSessionId,
} from './runtime.mjs';
import {
  DEFAULT_RUNTIME_DIR,
  DshHotUpdater,
  resolveManifestUrl,
  shouldEnableHotUpdate,
  verifyAndExtractDshBundle,
} from './hotUpdater.mjs';

export const name = 'web-agent-hub';
export const inject = ['agents', 'sessions'];
export const SHELL_VERSION = '0.2.135';

let activeUpdater = null;

export function apply(ctx, config = {}) {
  const env = config.env
    ? config.env
    : mergeWindowsUserEnv(process.env, {
        prefixes: ['DSH_HUB_', 'WEB_AGENT_HUB_', 'HUB_GITHUB_'],
        requiredKeys: ['DSH_HUB_HOST_TOKEN', 'WEB_AGENT_HUB_HOST_TOKEN'],
        requiredAllKeys: GITHUB_USER_ENV_KEYS,
      });
  const hubUrl = String(config.hubUrl || env.DSH_HUB_URL || env.WEB_AGENT_HUB_URL || '').trim();
  const hostToken = config.hostToken || env.DSH_HUB_HOST_TOKEN || env.WEB_AGENT_HUB_HOST_TOKEN || '';

  if (!hubUrl || !hostToken) {
    ctx.logger?.warn?.('[web-agent-hub] DSH_HUB_URL/WEB_AGENT_HUB_URL or DSH_HUB_HOST_TOKEN/WEB_AGENT_HUB_HOST_TOKEN is not set; plugin staying idle.');
    return;
  }

  // Stop any stale runtime/updater from a previous reload in the same process
  if (activeUpdater) {
    try { activeUpdater.stop(); } catch {}
    activeUpdater = null;
  }

  // Keep existing unit tests isolated from ~/.dsh/web-agent-hub-runtime when they pass
  // mock fetch/WS without opting into hot-update or providing an explicit runtimeDir.
  const isMockOnlyTest = Boolean(
    !config.runtimeDir &&
    typeof config.autoUpdate !== 'boolean' &&
    typeof config.fetchImpl === 'function' &&
    typeof config.WebSocketImpl === 'function',
  );
  const autoUpdate = isMockOnlyTest ? false : shouldEnableHotUpdate(config, env);
  const useExternalRuntime = typeof config.useExternalRuntime === 'boolean'
    ? config.useExternalRuntime
    : (isMockOnlyTest ? false : autoUpdate);

  const updater = new DshHotUpdater({
    ctx,
    shellVersion: config.shellVersion || SHELL_VERSION,
    startBaselineRuntime: startRuntime,
    buildRuntimeOptions: () => ({
      config,
      env,
      hubUrl,
      hostToken,
      fetchImpl: config.fetchImpl,
      WebSocketImpl: config.WebSocketImpl,
      spawnImpl: config.spawnImpl,
    }),
    hubUrl,
    manifestUrl: config.manifestUrl || '',
    runtimeDir: config.runtimeDir || DEFAULT_RUNTIME_DIR,
    autoUpdate,
    useExternalRuntime,
    checkIntervalMs: config.updateCheckIntervalMs,
    initialCheckDelayMs: config.initialUpdateCheckDelayMs,
    idlePollIntervalMs: config.idlePollIntervalMs,
    fetchTimeoutMs: config.updateFetchTimeoutMs,
    rollbackWindowMs: config.rollbackWindowMs,
    fetchImpl: config.updateFetchImpl || config.fetchImpl || http1Fetch,
    importModule: config.importModule,
    logger: ctx.logger || console,
    env,
  });
  activeUpdater = updater;
  updater.start();

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (activeUpdater === updater) activeUpdater = null;
    updater.stop().catch(() => {});
  };

  // Cordis v4 uses ctx.effect(() => cleanup) for plugin teardown; keep ctx.on('dispose') as fallback.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup);
  }

  return updater;
}

export {
  DEFAULT_RUNTIME_DIR,
  DshHotUpdater,
  RUNTIME_VERSION,
  SleepInhibitor,
  WebAgentHubBridge,
  buildPeerMessagePrompt,
  collectAvailableModels,
  collectWorkspaceTree,
  createCordisRunner,
  createUserPromptMessage,
  readDshSessionHistory,
  resolveManifestUrl,
  shouldEnableHotUpdate,
  startRuntime,
  stripSystemInjections,
  toDshSessionId,
  verifyAndExtractDshBundle,
};
