import { createSkillBudgetSummaryCollector } from '../../shared/skillBudget.mjs';

export function isDshRuntimeAvailable(ctx) {
  if (!ctx || typeof ctx !== 'object') return false;
  try {
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) || ctx.agents;
    return Boolean(agents && typeof agents.create === 'function');
  } catch {
    return false;
  }
}

export function createDshControlPlaneInfo(ctx, {
  getUpdateStatus = null,
  skillDirectories = null,
  skillDirs = '',
  homeDir,
  skillBudgetCacheTtlMs,
  opts = null,
  config = null,
  env = null,
  now,
  existsSync,
  scan,
} = {}) {
  const resolvedGetUpdateStatus = typeof getUpdateStatus === 'function'
    ? getUpdateStatus
    : (typeof opts?.getUpdateStatus === 'function' ? opts.getUpdateStatus : null);
  const collectSkillBudget = createSkillBudgetSummaryCollector({
    skillDirectories: skillDirectories ?? opts?.skillDirectories ?? config?.skillDirectories ?? null,
    skillDirs: skillDirs || env?.DSH_HUB_SKILL_DIRS || env?.COPILOT_WORKER_SKILL_DIRS || '',
    ...(homeDir !== undefined ? { homeDir } : (opts?.homeDir ?? config?.homeDir) !== undefined ? { homeDir: opts?.homeDir ?? config?.homeDir } : {}),
    ...(skillBudgetCacheTtlMs !== undefined ? { ttlMs: skillBudgetCacheTtlMs }
      : (opts?.skillBudgetCacheTtlMs ?? config?.skillBudgetCacheTtlMs) !== undefined ? { ttlMs: opts?.skillBudgetCacheTtlMs ?? config?.skillBudgetCacheTtlMs } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(existsSync !== undefined ? { existsSync } : {}),
    ...(scan !== undefined ? { scan } : {}),
  });

  return () => {
    let update = null;
    if (typeof resolvedGetUpdateStatus === 'function') {
      try { update = resolvedGetUpdateStatus(); } catch { update = null; }
    }
    const runtimeAvailable = isDshRuntimeAvailable(ctx);
    const skillBudget = collectSkillBudget();
    return {
      runtimeMode: update?.managed || update?.mode === 'http' ? 'http-release' : 'local-checkout',
      autoUpdateEnabled: Boolean(update?.managed),
      sdkAvailable: runtimeAvailable,
      sdkStatus: runtimeAvailable ? 'available' : 'unavailable',
      ...(skillBudget ? { skillBudget } : {}),
    };
  };
}
