export const DEFAULT_SOFT_WRAP_UP_MS = 0;
export const DEFAULT_AUTOMATED_MAX_TURN_TIMEOUT_MS = 3600 * 1000;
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
    if (phase === 'start') activeToolCalls.add(id || '');
    if (phase === 'finish') activeToolCalls.delete(id || '');
    touch();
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
  isToolInFlight = () => false, toolStallTimeoutMs = 0,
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
  const activeTool = (idleMs) => isToolInFlight() && (!toolStallTimeoutMs || idleMs < toolStallTimeoutMs);
  const idleError = () => timeout('TURN_IDLE_TIMEOUT', `${label} 空闲超时（无近期执行进展）`);
  const expireLease = () => {
    if (stopped) return;
    const now = Date.now();
    const remaining = maxDeadline - now;
    const idleMs = now - getLastActivity();
    if (remaining <= 0) {
      timeout('TURN_MAX_TIMEOUT', `${label} 执行超时（达到 ${Math.round(maxTurnTimeoutMs / 1000)}s 硬顶）`);
    } else if (isAwaitingApproval() || activeTool(idleMs) || idleMs <= activeGraceMs) {
      const extension = Math.min(leaseExtendMs, remaining);
      logger.info(`[copilot-worker] ${label} activity lease renewed +${extension}ms${Number.isFinite(remaining) ? ` (remaining ${remaining}ms)` : ''}`);
      leaseTimer = setTimeout(expireLease, extension);
    } else if (maxTurnTimeoutMs === 0 && idleTimeoutMs > idleMs) {
      // Silence outside the renewal window is not yet a full idle timeout.
      leaseTimer = setTimeout(expireLease, idleTimeoutMs - idleMs);
    } else if (maxTurnTimeoutMs === 0) {
      idleError();
    } else {
      timeout('TURN_MAX_TIMEOUT', `${label} 执行超时（${Math.round(turnTimeoutMs / 1000)}s 基础活性租约到期，无近期活动）`);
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
      const limit = isToolInFlight() ? toolStallTimeoutMs : idleTimeoutMs;
      if (limit > 0 && idleMs >= limit) idleError();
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
