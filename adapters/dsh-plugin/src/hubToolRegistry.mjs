import { prepareToolImageOutput, renderToolImageOutput, supportsToolImages } from './toolImageOutput.mjs';
import { isHubImageTool } from '../../shared/tool-image-files.mjs';
import { isTurnReadonlyDiagnostic } from '../../shared/policy.mjs';

export const SHARED_HUB_TOOLS_BY_SERVICE_KEY = Symbol.for('web-agent-hub.dsh.registeredHubToolsByService');
const CORDIS_ORIGINAL_KEY = Symbol.for('cordis.original');

const isObjectLike = (val) => Boolean(val && (typeof val === 'object' || typeof val === 'function'));

export function resolveSharedToolsScopeKey(toolsSvc, agent = null, scopeCtx = null) {
  if (isObjectLike(toolsSvc) && toolsSvc[CORDIS_ORIGINAL_KEY] && isObjectLike(toolsSvc.ctx)) {
    return toolsSvc.ctx;
  }
  if (isObjectLike(agent?.ctx)) return agent.ctx;
  if (isObjectLike(scopeCtx)) return scopeCtx;
  if (isObjectLike(toolsSvc?.ctx)) return toolsSvc.ctx;
  return isObjectLike(toolsSvc) ? toolsSvc : null;
}

export function getSharedHubToolsByService() {
  let byService = globalThis[SHARED_HUB_TOOLS_BY_SERVICE_KEY];
  if (!(byService instanceof WeakMap)) {
    byService = new WeakMap();
    globalThis[SHARED_HUB_TOOLS_BY_SERVICE_KEY] = byService;
  }
  return byService;
}

export function getSharedHubToolsForService(toolsSvc, agent = null, scopeCtx = null) {
  const scopeKey = resolveSharedToolsScopeKey(toolsSvc, agent, scopeCtx);
  if (!scopeKey) return null;
  const byService = getSharedHubToolsByService();
  let map = byService.get(scopeKey);
  if (!(map instanceof Map)) {
    map = new Map();
    byService.set(scopeKey, map);
  }
  return map;
}

export function hasRegisteredToolInService(toolsSvc, toolName, agent = null, scopeCtx = null) {
  if (!toolsSvc || !toolName) return false;
  const scopeTarget = agent !== null && agent !== undefined ? agent : (scopeCtx !== null && scopeCtx !== undefined ? scopeCtx : undefined);
  if (typeof toolsSvc.getRegistration === 'function') {
    try {
      if (scopeTarget !== undefined && toolsSvc.getRegistration(toolName, scopeTarget)) return true;
      if (toolsSvc.getRegistration(toolName)) return true;
    } catch { /* ignore */ }
  }
  if (typeof toolsSvc.get === 'function') {
    try {
      if (scopeTarget !== undefined && toolsSvc.get(toolName, scopeTarget)) return true;
      if (toolsSvc.get(toolName)) return true;
    } catch { /* ignore */ }
  }
  if (typeof toolsSvc.has === 'function') {
    try {
      if (scopeTarget !== undefined && toolsSvc.has(toolName, scopeTarget)) return true;
      if (toolsSvc.has(toolName)) return true;
    } catch { /* ignore */ }
  }
  if (typeof toolsSvc.getAll === 'function') {
    try {
      const list = scopeTarget !== undefined ? toolsSvc.getAll(scopeTarget) : toolsSvc.getAll();
      if (Array.isArray(list) && list.some((spec) => spec && spec.name === toolName)) return true;
    } catch { /* ignore */ }
  }
  if (typeof toolsSvc.schemas === 'function') {
    try {
      const list = scopeTarget !== undefined ? toolsSvc.schemas(scopeTarget) : toolsSvc.schemas();
      if (Array.isArray(list) && list.some((spec) => spec && spec.name === toolName)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function resolveAgentToolsService(agent) {
  if (!agent) return null;
  const agentCtx = agent.ctx;
  return (agentCtx && (typeof agentCtx.get === 'function' ? agentCtx.get('tools') : undefined))
    || (agentCtx && agentCtx.tools)
    || agent.tools
    || null;
}

export function createHubToolRegistry({
  ctx,
  activeByDshSession,
  isReadonlyDiagnosticTool,
  isRestrictedToolMode,
  isDshReadonlyTool,
  formatHubToolError,
} = {}) {
  const runnerToken = Symbol('dsh-hub-tool-runner');
  const registeredBySession = new Map(); // dshSessionId -> Map<toolName, entry>

  function disposeEntry(entry, localMap, name) {
    if (!entry) return;
    if (localMap && localMap.get(name) === entry) localMap.delete(name);
    if (entry.sharedMap && entry.sharedMap.get(name) === entry) entry.sharedMap.delete(name);
    if (entry.disposed) return;
    entry.disposed = true;
    if (typeof entry.dispose === 'function') {
      try { entry.dispose(); } catch { /* best-effort cleanup of stale disposer */ }
    }
  }

  function register(toolsSvc, dshSessionId, hubTools, turnBound, agent = null, scopeCtx = null) {
    if (!toolsSvc || typeof toolsSvc.register !== 'function' || !Array.isArray(hubTools)) {
      return;
    }
    const scopeKey = resolveSharedToolsScopeKey(toolsSvc, agent, scopeCtx);
    const sharedTools = getSharedHubToolsForService(toolsSvc, agent, scopeCtx);
    const registered = registeredBySession.get(dshSessionId) || new Map();
    registeredBySession.set(dshSessionId, registered);
    const wanted = new Set(hubTools.filter(Boolean).map((spec) => spec.name));

    // Keep an old model step's captured definition bound to its own interactive turn.
    for (const [name, entry] of [...registered.entries()]) {
      const sameScope = !entry.scopeKey || entry.scopeKey === scopeKey;
      if (sameScope && wanted.has(name) && !turnBound && !entry.turnBound && (!sharedTools || sharedTools.get(name) === entry)) {
        continue;
      }
      disposeEntry(entry, registered, name);
    }

    // Reclaim any stale Hub tool disposers left on the same live agent scope by an earlier hot-updated runtime.
    if (sharedTools) {
      for (const [name, entry] of [...sharedTools.entries()]) {
        const sameSession = entry.dshSessionId === dshSessionId;
        if (!sameSession && !wanted.has(name)) continue;
        if (entry.ownerToken === runnerToken && sameSession && wanted.has(name) && !turnBound && !entry.turnBound) {
          continue;
        }
        disposeEntry(entry, registered, name);
      }
    }

    for (const spec of hubTools) {
      if (!spec || !spec.name) continue;
      if (registered.has(spec.name)) continue;
      if (hasRegisteredToolInService(toolsSvc, spec.name, agent, scopeCtx)) continue;
      const toolName = spec.name;
      try {
        const dispose = toolsSvc.register({
          name: toolName,
          description: spec.description || toolName,
          parameters: spec.parameters || { type: 'object', properties: {} },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => renderToolImageOutput(value),
          },
          environment: 'independent',
          execute: async (args, exec = {}) => {
            const active = activeByDshSession.get(dshSessionId);
            if (spec.turnBound && !active?.ownsTool?.(spec)) {
              return JSON.stringify({ ok: false, code: 'TURN_INACTIVE', error: 'The bound DSH prompt is not active.' });
            }
            if (isReadonlyDiagnosticTool(toolName) && (!active?.ownsRegisteredHubTool?.(toolName)
              || (!isTurnReadonlyDiagnostic(toolName) && active.allowReadonlyDiagnostics !== true) || active.executionMode === 'no_tools')) {
              return JSON.stringify({ ok: false, code: 'READONLY_POLICY_DENIED', error: 'Read-only policy denied this tool. Continue using read-only tools.' });
            }
            if (active && isRestrictedToolMode(active)
              && (active.executionMode === 'no_tools'
                || (!isDshReadonlyTool(toolName) && !(active.allowReadonlyDiagnostics === true && isReadonlyDiagnosticTool(toolName))))) {
              return JSON.stringify({
                ok: false,
                code: 'READONLY_POLICY_DENIED',
                error: 'Read-only policy denied this tool. Continue using read-only tools.',
              });
            }
            const liveSpec = (!turnBound && active && Array.isArray(active.hubTools)
              ? active.hubTools.find((t) => t && t.name === toolName)
              : null) || spec;
            try {
              const imageExec = { agent: exec.agent || active?.agent, signal: exec.signal || active?.signal };
              let supportPromise, capabilityError;
              const resolveImageSupport = () => (supportPromise ??= supportsToolImages(ctx, imageExec).catch((err) => {
                capabilityError = String(err?.message || err);
                console.warn(`[dsh-web-agent-hub] image route resolution failed: ${capabilityError}`);
                return false;
              }));
              let supported = false;
              let prepared = false;
              const prepareImageOutput = async (result) => {
                prepared = true;
                const imageSupported = result?.localPath || result?.localPaths?.length
                  ? await resolveImageSupport() : supported;
                return prepareToolImageOutput(ctx, result, {
                  imageHashes: active?.imageHashes,
                  workspaceDir: active?.workspaceDir, supported: imageSupported, capabilityError, signal: imageExec.signal,
                });
              };
              const run = async () => {
                if (isHubImageTool(toolName)) supported = await resolveImageSupport();
                imageExec.signal?.throwIfAborted();
                if (active && (activeByDshSession.get(dshSessionId) !== active || (spec.turnBound && !active.ownsTool(spec)))) {
                  return { ok: false, code: 'TURN_INACTIVE', error: 'The bound DSH prompt is not active.' };
                }
                return liveSpec.execute(args || {}, { imageInputSupported: supported, prepareImageOutput, signal: imageExec.signal });
              };
              let res = active?.hubExecutor
                ? await active.hubExecutor.execute({ name: toolName, args: args || {}, run })
                : await run();
              if (!prepared) {
                if (typeof res === 'string') {
                  try {
                    const parsed = JSON.parse(res);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) res = parsed;
                  } catch { /* Plain text Hub tool results remain text. */ }
                }
                res = await prepareImageOutput(res);
              }
              return typeof res === 'string' ? res : JSON.stringify(res);
            } catch (err) {
              return formatHubToolError(err);
            }
          },
        });
        const entry = {
          dispose,
          turnBound,
          boundTool: spec.turnBound ? spec : null,
          ownerToken: runnerToken,
          dshSessionId,
          scopeKey,
          sharedMap: sharedTools,
          disposed: false,
        };
        registered.set(toolName, entry);
        sharedTools?.set(toolName, entry);
      } catch (err) {
        throw new Error(`Failed to register DSH Hub tool ${toolName}: ${err && err.message ? err.message : err}`, { cause: err });
      }
    }
  }

  function getOwnToolNames(dshSessionId) {
    return new Set((registeredBySession.get(dshSessionId) || new Map()).keys());
  }

  function releaseBoundTools(dshSessionId, boundTools) {
    const registry = registeredBySession.get(dshSessionId);
    if (!registry || !Array.isArray(boundTools)) return;
    for (const tool of boundTools) {
      if (!tool?.name) continue;
      const entry = registry.get(tool.name);
      if (entry?.boundTool !== tool) continue;
      disposeEntry(entry, registry, tool.name);
    }
  }

  function disposeSession(dshSessionId, { agent = null, disposeTracked = true } = {}) {
    const registry = registeredBySession.get(dshSessionId);
    if (registry) {
      for (const [name, entry] of [...registry.entries()]) {
        if (disposeTracked) disposeEntry(entry, registry, name);
        else if (entry.sharedMap && entry.sharedMap.get(name) === entry) entry.sharedMap.delete(name);
      }
      registeredBySession.delete(dshSessionId);
    }
    const agentTools = resolveAgentToolsService(agent);
    const scopeKey = resolveSharedToolsScopeKey(agentTools, agent);
    if (scopeKey) {
      const sharedTools = getSharedHubToolsByService().get(scopeKey);
      if (sharedTools instanceof Map) {
        for (const [name, entry] of [...sharedTools.entries()]) {
          if (entry.dshSessionId === dshSessionId) {
            if (disposeTracked) disposeEntry(entry, null, name);
            else sharedTools.delete(name);
          }
        }
      }
    }
  }

  function disposeAll() {
    for (const [dshSessionId, registry] of [...registeredBySession.entries()]) {
      for (const [name, entry] of [...registry.entries()]) {
        disposeEntry(entry, registry, name);
      }
      registeredBySession.delete(dshSessionId);
    }
  }

  return {
    register,
    getOwnToolNames,
    releaseBoundTools,
    disposeSession,
    disposeAll,
  };
}
