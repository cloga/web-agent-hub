// Resolve a DSH workspace's main directory across both v0.4.0+ environment-backed
// Workspaces (defaultEnvironmentId + workspaceRegistry.environments) and legacy
// <= v0.3.0 Workspaces carrying ws.path directly.
export function resolveWorkspaceMainDirectory(wsRegistry, ws) {
  if (!ws || typeof ws !== 'object') return '';
  const envId = ws.defaultEnvironmentId;
  const envs = wsRegistry && wsRegistry.environments;
  if (envId && envs) {
    if (typeof envs.mainDirectory === 'function') {
      try {
        const dir = envs.mainDirectory(envId);
        if (typeof dir === 'string' && dir.trim()) return dir.trim();
      } catch {}
    }
    if (typeof envs.get === 'function') {
      try {
        const env = envs.get(envId);
        const dirResource = Array.isArray(env?.resources)
          ? env.resources.find((r) => r && r.kind === 'dir' && typeof r.path === 'string' && r.path.trim())
          : null;
        if (dirResource) return dirResource.path.trim();
      } catch {}
    }
  }
  return typeof ws.path === 'string' ? ws.path.trim() : '';
}
