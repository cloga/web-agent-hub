export function stripFleetSlashPrefix(text) {
  const raw = String(text || '');
  const match = raw.match(/^\s*\/fleet(?:\s+([\s\S]*))?$/i);
  return match ? String(match[1] || '').trim() : raw;
}

export const DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS = 12_000;
const AUTOPILOT_STOPPED_SETTLE_GRACE_MS = 1_500;
const TERMINAL_AUTOPILOT_REASONS = new Set(['aborted', 'error', 'background_timeout']);
const SETTLE_CANCEL_EVENTS = new Set([
  'user.message',
  'assistant.turn_start',
  'assistant.message',
  'assistant.message_delta',
  'assistant.intent',
  'assistant.reasoning',
  'assistant.reasoning_delta',
  'assistant.streaming_delta',
  'tool.execution_start',
  'tool.execution_progress',
  'tool.execution_partial_result',
  'session.background_tasks_changed',
  'session.compaction_start',
  'session.error',
  'abort',
]);

export function createTaskCompleteSettleGuard({
  graceMs = DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS,
  canSettle = () => true,
  onSettle = null,
} = {}) {
  const safeGraceMs = Number.isFinite(Number(graceMs)) ? Math.max(0, Math.floor(Number(graceMs))) : DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS;
  let timer = null;
  let armedMs = null;
  let terminalSeen = false;
  let pendingSettleDelayMs = null;
  let backgroundTaskActive = false;
  const pendingSteers = new Set();
  let settled = false;
  let disposed = false;
  let resolvePromise = null;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  const hasUndeliveredSteer = () => {
    for (const s of pendingSteers) if (!s.delivered) return true;
    return false;
  };
  const hasInFlightSteer = () => {
    for (const s of pendingSteers) if (!s.dispatched) return true;
    return false;
  };
  const isSteerPending = () => hasUndeliveredSteer() || hasInFlightSteer();

  const maybeReArm = () => {
    if (terminalSeen && pendingSettleDelayMs !== null) arm(pendingSettleDelayMs);
  };

  const cancel = ({ resetTerminal = true } = {}) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      armedMs = null;
    }
    if (resetTerminal) {
      terminalSeen = false;
      pendingSettleDelayMs = null;
    }
  };

  const arm = (delayMs) => {
    pendingSettleDelayMs = pendingSettleDelayMs === null ? delayMs : Math.min(pendingSettleDelayMs, delayMs);
    if (disposed || settled || safeGraceMs <= 0 || backgroundTaskActive || isSteerPending()) return;
    if (!canSettle()) {
      cancel({ resetTerminal: false });
      return;
    }
    const targetMs = Math.max(1, Math.min(safeGraceMs, pendingSettleDelayMs));
    if (timer && armedMs !== null && armedMs <= targetMs) return;
    if (timer) clearTimeout(timer);
    armedMs = targetMs;
    timer = setTimeout(() => {
      timer = null;
      armedMs = null;
      if (disposed || settled || !terminalSeen || backgroundTaskActive || isSteerPending() || !canSettle()) return;
      settled = true;
      onSettle?.();
      resolvePromise?.({ settledByTaskCompleteGrace: true });
    }, targetMs);
    timer.unref?.();
  };

  const observe = (ev) => {
    if (disposed || settled || safeGraceMs <= 0 || !ev || typeof ev !== 'object' || ev.checkpoint === true) return;
    const evType = String(ev.type || '');
    const evData = (ev.data && typeof ev.data === 'object') ? ev.data : {};
    if (evType === 'subagent.started') {
      cancel();
      return;
    }
    if (evType === 'subagent.completed' || evType === 'subagent.failed' || evType === 'session.compaction_complete') {
      maybeReArm();
      return;
    }
    if (evType === 'session.background_tasks_changed') {
      const hasZeroActive = evData.activeCount === 0
        || (Array.isArray(evData.tasks) && evData.tasks.length === 0);
      if (hasZeroActive) {
        backgroundTaskActive = false;
        maybeReArm();
      } else {
        backgroundTaskActive = true;
        cancel();
      }
      return;
    }
    const isRoot = !ev.agentId && !ev.agent_id;
    if (!isRoot) return;
    if (evType === 'user.message') {
      for (const s of pendingSteers) {
        if (!s.delivered) {
          s.delivered = true;
          if (s.dispatched) pendingSteers.delete(s);
          break;
        }
      }
      cancel();
      return;
    }
    if (SETTLE_CANCEL_EVENTS.has(evType)) {
      cancel();
      return;
    }
    if (evType === 'tool.execution_complete') {
      const name = String(evData.toolName || evData.name || '').trim().toLowerCase();
      if (name === 'task_complete' && evData.success === false) cancel();
      else maybeReArm();
      return;
    }
    if (evType === 'session.idle' && evData.aborted !== true && evData.mode !== 'autopilot') {
      backgroundTaskActive = false;
    }
    if (hasUndeliveredSteer()) return;
    if (evType === 'session.task_complete') {
      const outcome = String(evData.outcome || '').trim().toLowerCase();
      if (outcome === 'continue' || (evData.success === false && outcome !== 'blocked')) {
        cancel();
        return;
      }
      terminalSeen = true;
      return;
    }
    if (evType === 'session.autopilot_stopped') {
      if (evData.reason === 'task_complete') {
        terminalSeen = true;
        arm(AUTOPILOT_STOPPED_SETTLE_GRACE_MS);
      } else {
        cancel();
      }
      return;
    }
    if (terminalSeen && (evType === 'assistant.turn_end' || evType === 'session.usage_checkpoint' || (evType === 'session.idle' && evData.aborted !== true))) {
      arm(safeGraceMs);
    }
  };

  const beginSteer = () => {
    const token = { delivered: false, dispatched: false };
    pendingSteers.add(token);
    cancel();
    return token;
  };

  const markSteerDispatched = (token) => {
    const target = token && pendingSteers.has(token) ? token : [...pendingSteers].find((s) => !s.dispatched);
    if (target) {
      target.dispatched = true;
      if (target.delivered) pendingSteers.delete(target);
    }
    maybeReArm();
  };

  const abortSteer = (token) => {
    const target = token && pendingSteers.has(token) ? token : [...pendingSteers].find((s) => !s.dispatched);
    if (target) pendingSteers.delete(target);
    maybeReArm();
  };

  const dispose = () => {
    disposed = true;
    cancel();
  };

  return {
    promise,
    observe,
    cancel,
    beginSteer,
    markSteerDispatched,
    abortSteer,
    dispose,
    isSettled: () => settled,
  };
}

export function createFleetLifecycleTracker() {
  const pendingSubagents = new Set();
  let anonPendingSubagents = 0;
  let sawBackgroundTasksChanged = false;
  let sawAutopilotStopped = false;
  let sawTerminalIdle = false;
  let drainResolve = null;

  const pendingCount = () => pendingSubagents.size + anonPendingSubagents;
  const finishDrain = () => {
    const resolve = drainResolve;
    drainResolve = null;
    resolve?.();
  };
  const markTerminal = () => {
    pendingSubagents.clear();
    anonPendingSubagents = 0;
    sawTerminalIdle = true;
    sawBackgroundTasksChanged = false;
    finishDrain();
  };

  const observe = (ev) => {
    if (!ev || typeof ev !== 'object' || ev.checkpoint === true) return;
    const evType = String(ev.type || '');
    const evData = (ev.data && typeof ev.data === 'object') ? ev.data : {};
    const isRoot = !ev.agentId && !ev.agent_id;

    if (evType === 'subagent.started') {
      const subKey = String(evData.toolCallId || evData.agentId || ev.agentId || ev.agent_id || '').trim();
      if (subKey) pendingSubagents.add(subKey);
      else anonPendingSubagents += 1;
      sawTerminalIdle = false;
      return;
    }
    if (evType === 'subagent.completed' || evType === 'subagent.failed') {
      const subKey = String(evData.toolCallId || evData.agentId || ev.agentId || ev.agent_id || '').trim();
      if (subKey && pendingSubagents.has(subKey)) pendingSubagents.delete(subKey);
      else if (anonPendingSubagents > 0) anonPendingSubagents -= 1;
      if (sawAutopilotStopped && !sawBackgroundTasksChanged && pendingCount() === 0) markTerminal();
      return;
    }
    if (evType === 'session.background_tasks_changed') {
      const hasZeroActive = evData.activeCount === 0
        || (Array.isArray(evData.tasks) && evData.tasks.length === 0);
      if (hasZeroActive) {
        sawBackgroundTasksChanged = false;
        if (sawAutopilotStopped && pendingCount() === 0) markTerminal();
      } else {
        sawBackgroundTasksChanged = true;
        sawTerminalIdle = false;
      }
      return;
    }
    if (!isRoot) return;
    if (evType === 'assistant.turn_start') {
      sawAutopilotStopped = false;
      sawTerminalIdle = false;
      return;
    }
    if (evType === 'abort' || evType === 'session.error') {
      markTerminal();
      return;
    }
    if (evType === 'session.autopilot_stopped') {
      sawAutopilotStopped = true;
      if (TERMINAL_AUTOPILOT_REASONS.has(evData.reason) || pendingCount() === 0) markTerminal();
      return;
    }
    if (evType === 'session.idle') {
      if (evData.aborted === true) markTerminal();
      else if ((evData.mode !== 'autopilot' || sawAutopilotStopped) && pendingCount() === 0) markTerminal();
    }
  };

  const needsDrain = () => !sawTerminalIdle && (pendingCount() > 0 || sawBackgroundTasksChanged);

  const waitIfBackgroundActive = async ({ signal, isAborted = () => false, onTool } = {}) => {
    if (signal?.aborted || isAborted() || !needsDrain()) return false;
    const count = pendingCount();
    onTool?.(count > 0 ? `等待 ${count} 个后台子代理完成…` : '等待后台任务完成…');
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (drainResolve === done) drainResolve = null;
        if (signal) signal.removeEventListener('abort', done);
        resolve();
      };
      drainResolve = done;
      if (signal) signal.addEventListener('abort', done, { once: true });
      if (signal?.aborted || isAborted() || !needsDrain()) done();
    });
    return true;
  };

  const dispose = () => finishDrain();

  return { observe, pendingCount, needsDrain, waitIfBackgroundActive, dispose };
}

export async function runSdkTurnWithFleetFallback({
  session,
  prompt,
  attachments = [],
  timeoutMs = Infinity,
  fleetMode = false,
  signal,
  isAborted = () => false,
  hasActivity = () => false,
  lifecycle = null,
  onTool,
  logger,
}) {
  const useFleet = fleetMode === true && typeof session?.rpc?.fleet?.start === 'function';
  const rawPrompt = String(prompt || '');
  const effectivePrompt = useFleet ? stripFleetSlashPrefix(rawPrompt) : rawPrompt;
  const fallbackPrompt = effectivePrompt || rawPrompt.trim();
  const runSendAndWait = () => session.sendAndWait(
    {
      prompt: fallbackPrompt,
      ...(attachments.length > 0 ? { attachments } : {}),
    },
    timeoutMs,
  );
  if (!useFleet) return await runSendAndWait();

  onTool?.('已启动 Fleet 并行编排模式');
  try {
    const fleetRes = await session.rpc.fleet.start({
      ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      wait: true,
    });
    if (fleetRes && fleetRes.started === false && !hasActivity()) {
      logger?.warn?.('[copilot-worker] session.rpc.fleet.start returned started=false; falling back to sendAndWait.');
      return await runSendAndWait();
    }
    if (lifecycle) {
      await lifecycle.waitIfBackgroundActive({ signal, isAborted, onTool });
    }
    return fleetRes;
  } catch (fleetErr) {
    if (signal?.aborted || isAborted()) throw fleetErr;
    const msg = String(fleetErr?.message || fleetErr || '');
    const isUnsupportedMethod = fleetErr?.code === -32601
      || /method not found|not supported|unknown method|invalid method|unimplemented/i.test(msg);
    if (isUnsupportedMethod && !hasActivity()) {
      logger?.warn?.('[copilot-worker] session.rpc.fleet.start unavailable; falling back to sendAndWait:', msg);
      return await runSendAndWait();
    }
    throw fleetErr;
  }
}
