export const SHARED_HUB_TOOLS_BY_SERVICE_KEY = Symbol.for('web-agent-hub.dsh.registeredHubToolsByService');

export function getSharedHubToolsByService() {
  let byService = globalThis[SHARED_HUB_TOOLS_BY_SERVICE_KEY];
  if (!(byService instanceof WeakMap)) {
    byService = new WeakMap();
    globalThis[SHARED_HUB_TOOLS_BY_SERVICE_KEY] = byService;
  }
  return byService;
}

export function getSharedHubToolsForService(toolsSvc) {
  if (!toolsSvc || (typeof toolsSvc !== 'object' && typeof toolsSvc !== 'function')) return null;
  const byService = getSharedHubToolsByService();
  let map = byService.get(toolsSvc);
  if (!(map instanceof Map)) {
    map = new Map();
    byService.set(toolsSvc, map);
  }
  return map;
}

export function hasRegisteredToolInService(toolsSvc, toolName, agent = null) {
  if (!toolsSvc || !toolName) return false;
  if (typeof toolsSvc.get === 'function') {
    try { if (toolsSvc.get(toolName)) return true; } catch { /* ignore */ }
  }
  if (typeof toolsSvc.has === 'function') {
    try { if (toolsSvc.has(toolName)) return true; } catch { /* ignore */ }
  }
  if (typeof toolsSvc.getAll === 'function') {
    try {
      const list = agent !== null && agent !== undefined ? toolsSvc.getAll(agent) : toolsSvc.getAll();
      if (Array.isArray(list) && list.some((spec) => spec && spec.name === toolName)) return true;
    } catch { /* ignore */ }
  }
  if (typeof toolsSvc.schemas === 'function') {
    try {
      const list = agent !== null && agent !== undefined ? toolsSvc.schemas(agent) : toolsSvc.schemas();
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

  function register(toolsSvc, dshSessionId, hubTools, turnBound, agent = null) {
    if (!toolsSvc || typeof toolsSvc.register !== 'function' || !Array.isArray(hubTools)) {
      return;
    }
    const sharedTools = getSharedHubToolsForService(toolsSvc);
    const registered = registeredBySession.get(dshSessionId) || new Map();
    registeredBySession.set(dshSessionId, registered);
    const wanted = new Set(hubTools.filter(Boolean).map((spec) => spec.name));

    // Keep an old model step's captured definition bound to its own interactive turn.
    for (const [name, entry] of [...registered.entries()]) {
      const sameSvc = !entry.toolsSvc || entry.toolsSvc === toolsSvc;
      if (sameSvc && wanted.has(name) && !turnBound && !entry.turnBound && (!sharedTools || sharedTools.get(name) === entry)) {
        continue;
      }
      disposeEntry(entry, registered, name);
    }

    // Reclaim any stale Hub tool disposers left on the same live toolsSvc by an earlier hot-updated runtime.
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
      if (hasRegisteredToolInService(toolsSvc, spec.name, agent)) continue;
      const toolName = spec.name;
      try {
        const dispose = toolsSvc.register({
          name: toolName,
          description: spec.description || toolName,
          parameters: spec.parameters || { type: 'object', properties: {} },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? '') },
            ],
          },
          environment: 'independent',
          execute: async (args) => {
            const active = activeByDshSession.get(dshSessionId);
            if (spec.turnBound && !active?.ownsTool?.(spec)) {
              return JSON.stringify({ ok: false, code: 'TURN_INACTIVE', error: 'The bound DSH prompt is not active.' });
            }
            if (isReadonlyDiagnosticTool(toolName) && (!active || active.allowReadonlyDiagnostics !== true || active.executionMode === 'no_tools')) {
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
              const res = await liveSpec.execute(args || {});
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
          toolsSvc,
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
    if (agentTools) {
      const sharedTools = getSharedHubToolsByService().get(agentTools);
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
