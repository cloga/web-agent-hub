export const DEFAULT_SOFT_WRAP_UP_MS = 0;
export const MAX_BOUNDED_ASK_TIMEOUT_MS = 120_000;
export const DEFAULT_TOOL_STALL_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_LEASE_EXTEND_MS = 900 * 1000;
export const DEFAULT_ACTIVE_GRACE_MS = 180 * 1000;

export function validateTurnBudgets(budgets) {
  for (const [name, value] of Object.entries(budgets)) {
    const minimum = name === 'leaseExtendMs' ? 1 : 0;
    if (!Number.isFinite(value) || value < minimum || value > 2147483647) {
      throw new RangeError(`${name} must be a finite timer duration >= ${minimum} ms`);
    }
  }
}

export function retainTurnContext(error, partialText, externalSessionId) {
  const err = error instanceof Error ? error : new Error(String(error || 'Copilot execution failed'));
  err.partialText = String(partialText || '');
  err.externalSessionId = String(externalSessionId || '');
  return err;
}

export function trackTurnActivity(onActivity) {
  let lastActivity = Date.now();
  const activeToolCalls = new Set();
  const touch = () => {
    lastActivity = Date.now();
    onActivity?.({ lastActivityAt: lastActivity, inFlightToolCount: activeToolCalls.size });
  };
  const tool = (id, phase) => {
    const key = id || '';
    if (phase === 'start') {
      if (activeToolCalls.has(key)) return false;
      activeToolCalls.add(key);
    }
    if (phase === 'finish') activeToolCalls.delete(key);
    touch();
    return true;
  };
  return {
    touch, tool,
    getLastActivity: () => lastActivity,
    isToolInFlight: () => activeToolCalls.size > 0,
  };
}

export function startTurnLease({
  turnTimeoutMs, maxTurnTimeoutMs, leaseExtendMs, activeGraceMs,
  idleTimeoutMs, softWrapUpMs = 0, getLastActivity, isAwaitingApproval = () => false,
  isToolInFlight = () => false, toolStallTimeoutMs = DEFAULT_TOOL_STALL_TIMEOUT_MS,
  onTimeout, onSoftWrapUp, logger, label,
}) {
  const maxDeadline = maxTurnTimeoutMs > 0 ? Date.now() + maxTurnTimeoutMs : Infinity;
  let stopped = false;
  let leaseTimer;
  let idleTimer;
  let softTimer;
  const stop = () => {
    stopped = true;
    clearTimeout(leaseTimer);
    clearInterval(idleTimer);
    clearTimeout(softTimer);
  };
  const timeout = (code, message) => {
    if (stopped) return;
    stop();
    onTimeout(Object.assign(new Error(message), { code, timedOut: true }));
  };
  const idleError = () => timeout('TURN_IDLE_TIMEOUT', `${label} 空闲超时（无近期执行进展）`);
  const toolStallError = () => timeout('TURN_TOOL_STALL_TIMEOUT', `${label} 工具停滞超时（无输出或进展）`);
  const expireLease = () => {
    if (stopped) return;
    const now = Date.now();
    const remaining = maxDeadline - now;
    const idleMs = now - getLastActivity();
    const tooling = isToolInFlight();
    if (remaining <= 0) {
      timeout('TURN_MAX_TIMEOUT', `${label} 执行超时（达到 ${Math.round(maxTurnTimeoutMs / 1000)}s 硬顶）`);
    } else if (isAwaitingApproval() || (tooling && (!toolStallTimeoutMs || idleMs < toolStallTimeoutMs))
      || (!tooling && (!idleTimeoutMs || idleMs <= activeGraceMs))) {
      const extension = Math.min(leaseExtendMs, remaining);
      logger.info(`[copilot-worker] ${label} activity lease renewed +${extension}ms${Number.isFinite(remaining) ? ` (remaining ${remaining}ms)` : ''}`);
      leaseTimer = setTimeout(expireLease, extension);
    } else if (tooling) {
      toolStallError();
    } else if (idleTimeoutMs > idleMs) {
      leaseTimer = setTimeout(expireLease, Math.min(idleTimeoutMs - idleMs, remaining));
    } else {
      idleError();
    }
  };
  const initialLeaseMs = maxTurnTimeoutMs > 0
    ? Math.min(turnTimeoutMs || maxTurnTimeoutMs, maxTurnTimeoutMs)
    : turnTimeoutMs || leaseExtendMs;
  leaseTimer = setTimeout(expireLease, initialLeaseMs);
  const pollBudget = Math.min(idleTimeoutMs || Infinity, toolStallTimeoutMs || Infinity);
  if (Number.isFinite(pollBudget)) {
    idleTimer = setInterval(() => {
      if (isAwaitingApproval()) return;
      const idleMs = Date.now() - getLastActivity();
      const tooling = isToolInFlight();
      const limit = tooling ? toolStallTimeoutMs : idleTimeoutMs;
      if (limit > 0 && idleMs >= limit) (tooling ? toolStallError : idleError)();
    }, Math.min(5000, Math.max(1, Math.floor(pollBudget / 2))));
  }
  if (softWrapUpMs > 0 && onSoftWrapUp) {
    softTimer = setTimeout(() => {
      if (stopped) return;
      // A failed best-effort steer must never replace the running turn's outcome.
      Promise.resolve().then(() => !stopped && onSoftWrapUp(
        `本回合已运行 ${Math.round(softWrapUpMs / 60000)} 分钟。请优先提交并推送阶段成果或开启 PR，写明断点状态；避免将剩余时间耗在纯等待上。`,
      )).catch(() => {});
    }, softWrapUpMs);
  }
  return stop;
}
