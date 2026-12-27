export const DEFAULT_SOFT_WRAP_UP_MS = 0;
export const MAX_BOUNDED_ASK_TIMEOUT_MS = 120_000;
export const DEFAULT_TOOL_STALL_TIMEOUT_MS = 45 * 60_000;
export const WORK_ORDER_TOOL_STALL_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_TOOL_STALL_HARD_CAP_MS = 90 * 60_000;
export const DEFAULT_TOOL_STALL_WARN_MS = 15 * 60_000;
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
      if (activeToolCalls.has(key)) return;
      activeToolCalls.add(key);
    }
    if (phase === 'finish') activeToolCalls.delete(key);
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
  isToolInFlight = () => false, toolStallTimeoutMs = DEFAULT_TOOL_STALL_TIMEOUT_MS,
  toolStallHardCapMs = DEFAULT_TOOL_STALL_HARD_CAP_MS, isToolProcessActive = null,
  toolStallWarnMs = DEFAULT_TOOL_STALL_WARN_MS, onToolStallWarning = null,
  onTimeout, onSoftWrapUp, logger, label,
}) {
  const maxDeadline = maxTurnTimeoutMs > 0 ? Date.now() + maxTurnTimeoutMs : Infinity;
  const effectiveHardCapMs = toolStallHardCapMs > 0
    ? Math.max(toolStallTimeoutMs || 0, toolStallHardCapMs)
    : 0;
  let stopped = false;
  let probing = false;
  let pendingLeaseReschedule = false;
  let toolGraceUntil = 0;
  let graceActivityAt = -1;
  let warnedActivityAt = -1;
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
  const maybeWarnToolStall = (lastActivityAt, idleMs, tooling) => {
    if (!tooling || !(toolStallTimeoutMs > 0) || !(toolStallWarnMs > 0)
      || !(toolStallWarnMs < toolStallTimeoutMs) || !onToolStallWarning) return;
    if (idleMs >= toolStallWarnMs && warnedActivityAt !== lastActivityAt) {
      warnedActivityAt = lastActivityAt;
      Promise.resolve()
        .then(() => !stopped && onToolStallWarning({ idleMs, toolStallTimeoutMs }))
        .catch(() => {});
    }
  };
  const isInToolGrace = (now, lastActivityAt, idleMs) => (
    toolStallTimeoutMs > 0
    && graceActivityAt === lastActivityAt
    && now < toolGraceUntil
    && !(effectiveHardCapMs > 0 && idleMs >= effectiveHardCapMs)
  );
  const handleToolStall = (now, lastActivityAt, idleMs, fromLease) => {
    if (stopped) return;
    if (effectiveHardCapMs > 0 && idleMs >= effectiveHardCapMs) {
      toolStallError();
      return;
    }
    if (typeof isToolProcessActive !== 'function') {
      toolStallError();
      return;
    }
    if (fromLease) pendingLeaseReschedule = true;
    if (probing) return;
    probing = true;
    const settleProbe = (active) => {
      probing = false;
      if (stopped) return;
      const currentNow = Date.now();
      const currentLastActivity = getLastActivity();
      const currentIdleMs = currentNow - currentLastActivity;
      const currentTooling = isToolInFlight();
      const rescheduleLeaseIfNeeded = () => {
        if (!pendingLeaseReschedule) return;
        pendingLeaseReschedule = false;
        const rem = maxDeadline - currentNow;
        if (rem <= 0) {
          timeout('TURN_MAX_TIMEOUT', `${label} 执行超时（达到 ${Math.round(maxTurnTimeoutMs / 1000)}s 硬顶）`);
        } else {
          leaseTimer = setTimeout(expireLease, Math.min(leaseExtendMs, rem));
        }
      };
      if (isAwaitingApproval() || !currentTooling || currentIdleMs < toolStallTimeoutMs) {
        rescheduleLeaseIfNeeded();
        return;
      }
      if (effectiveHardCapMs > 0 && currentIdleMs >= effectiveHardCapMs) {
        toolStallError();
        return;
      }
      if (active === true) {
        const graceStep = Math.min(leaseExtendMs || toolStallTimeoutMs, toolStallTimeoutMs);
        graceActivityAt = currentLastActivity;
        toolGraceUntil = currentNow + graceStep;
        logger.info(`[copilot-worker] ${label} silent tool process still active; extending stall lease`);
        rescheduleLeaseIfNeeded();
        return;
      }
      toolStallError();
    };
    Promise.resolve()
      .then(() => isToolProcessActive())
      .then((active) => settleProbe(active === true), () => settleProbe(false));
  };
  const expireLease = () => {
    if (stopped) return;
    const now = Date.now();
    const remaining = maxDeadline - now;
    const lastActivityAt = getLastActivity();
    const idleMs = now - lastActivityAt;
    const tooling = isToolInFlight();
    if (!isAwaitingApproval()) maybeWarnToolStall(lastActivityAt, idleMs, tooling);
    if (remaining <= 0) {
      timeout('TURN_MAX_TIMEOUT', `${label} 执行超时（达到 ${Math.round(maxTurnTimeoutMs / 1000)}s 硬顶）`);
    } else if (isAwaitingApproval()
      || (tooling && (!toolStallTimeoutMs || idleMs < toolStallTimeoutMs || isInToolGrace(now, lastActivityAt, idleMs)))
      || (!tooling && (!idleTimeoutMs || idleMs <= activeGraceMs))) {
      const extension = Math.min(leaseExtendMs, remaining);
      logger.info(`[copilot-worker] ${label} activity lease renewed +${extension}ms${Number.isFinite(remaining) ? ` (remaining ${remaining}ms)` : ''}`);
      leaseTimer = setTimeout(expireLease, extension);
    } else if (tooling) {
      handleToolStall(now, lastActivityAt, idleMs, true);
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
  const warnPoll = (toolStallTimeoutMs > 0 && toolStallWarnMs > 0 && toolStallWarnMs < toolStallTimeoutMs && onToolStallWarning)
    ? toolStallWarnMs : Infinity;
  const pollBudget = Math.min(idleTimeoutMs || Infinity, toolStallTimeoutMs || Infinity, warnPoll);
  if (Number.isFinite(pollBudget)) {
    idleTimer = setInterval(() => {
      if (stopped || isAwaitingApproval()) return;
      const now = Date.now();
      const lastActivityAt = getLastActivity();
      const idleMs = now - lastActivityAt;
      const tooling = isToolInFlight();
      maybeWarnToolStall(lastActivityAt, idleMs, tooling);
      if (tooling) {
        if (toolStallTimeoutMs > 0 && idleMs >= toolStallTimeoutMs && !isInToolGrace(now, lastActivityAt, idleMs)) {
          handleToolStall(now, lastActivityAt, idleMs, false);
        }
      } else if (idleTimeoutMs > 0 && idleMs >= idleTimeoutMs) {
        idleError();
      }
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
