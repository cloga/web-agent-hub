export const DEFAULT_SOFT_WRAP_UP_MS = 1800 * 1000;
export const DEFAULT_MAX_TURN_TIMEOUT_MS = 3600 * 1000;
export const DEFAULT_LEASE_EXTEND_MS = 900 * 1000;
export const DEFAULT_ACTIVE_GRACE_MS = 180 * 1000;

export function validateTurnBudgets(budgets) {
  for (const [name, value] of Object.entries(budgets)) {
    const minimum = name === 'maxTurnTimeoutMs' || name === 'leaseExtendMs' ? 1 : 0;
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

export function startTurnLease({
  turnTimeoutMs, maxTurnTimeoutMs, leaseExtendMs, activeGraceMs,
  idleTimeoutMs, softWrapUpMs = 0, getLastActivity, isAwaitingApproval = () => false,
  onTimeout, onSoftWrapUp, logger, label,
}) {
  const startedAt = Date.now();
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
  const expireLease = () => {
    if (stopped) return;
    const remaining = maxTurnTimeoutMs - (Date.now() - startedAt);
    if (remaining > 0 && (isAwaitingApproval() || Date.now() - getLastActivity() <= activeGraceMs)) {
      const extension = Math.min(leaseExtendMs, remaining);
      logger.info(`[copilot-worker] ${label} activity lease renewed +${extension}ms (remaining ${remaining}ms)`);
      leaseTimer = setTimeout(expireLease, extension);
    } else {
      timeout('TURN_MAX_TIMEOUT', remaining <= 0
        ? `${label} 执行超时（达到 ${Math.round(maxTurnTimeoutMs / 1000)}s 硬顶）`
        : `${label} 执行超时（${Math.round(turnTimeoutMs / 1000)}s 基础活性租约到期，无近期活动）`);
    }
  };
  leaseTimer = setTimeout(expireLease, Math.min(turnTimeoutMs || maxTurnTimeoutMs, maxTurnTimeoutMs));
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      if (!isAwaitingApproval() && Date.now() - getLastActivity() >= idleTimeoutMs) {
        timeout('TURN_IDLE_TIMEOUT', `${label} 空闲超时（>=${Math.round(idleTimeoutMs / 1000)}s 无输出）`);
      }
    }, Math.min(5000, Math.max(1, Math.floor(idleTimeoutMs / 2))));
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
