export function stripFleetSlashPrefix(text) {
  const raw = String(text || '');
  const match = raw.match(/^\s*\/(?:fleet|team)(?:\s+([\s\S]*))?$/i);
  return match ? String(match[1] || '').trim() : raw;
}

export const DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS = 12_000;
const AUTOPILOT_STOPPED_SETTLE_GRACE_MS = 1_500;
const TERMINAL_AUTOPILOT_REASONS = new Set(['aborted', 'error', 'background_timeout']);
const DEFERRED_TERMINAL_EVENTS = new Set([
  'session.task_complete',
  'session.autopilot_stopped',
  'assistant.turn_end',
  'session.usage_checkpoint',
  'session.idle',
]);

export function hasActiveSdkBackgroundTasks(taskList) {
  const tasks = Array.isArray(taskList?.tasks) ? taskList.tasks : (Array.isArray(taskList) ? taskList : null);
  if (!tasks) return true;
  return tasks.some((t) => {
    const status = String(t?.status || '').toLowerCase();
    return (status === 'running' || status === 'idle') && t?.attachmentMode !== 'detached';
  });
}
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
  checkBackgroundTasksActive = null,
  onBackgroundTasksReconciled = null,
} = {}) {
  const safeGraceMs = Number.isFinite(Number(graceMs)) ? Math.max(0, Math.floor(Number(graceMs))) : DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS;
  let timer = null;
  let armedMs = null;
  let terminalSeen = false;
  let pendingSettleDelayMs = null;
  let stashedTerminal = null;
  const deferredTerminalEvents = [];
  let backgroundTaskActive = false;
  let backgroundWakePending = false;
  let bgWakeOrIdleSeen = false;
  let bgCheckSeq = 0;
  let activeRequestId = null;
  let deliverySeq = 0;
  let latestDeliveredSeq = 0;
  let awaitingPostSteerTurn = false;
  const pendingSteers = new Set();
  const earlyDeliveredMessages = new Map();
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

  const cancelInternal = ({ resetTerminal = true, clearStash = resetTerminal } = {}) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      armedMs = null;
    }
    if (resetTerminal) {
      terminalSeen = false;
      pendingSettleDelayMs = null;
    }
    if (clearStash) {
      stashedTerminal = null;
      deferredTerminalEvents.length = 0;
    }
  };

  const cancel = ({ resetTerminal = true } = {}) => cancelInternal({ resetTerminal, clearStash: resetTerminal });

  const arm = (delayMs) => {
    pendingSettleDelayMs = pendingSettleDelayMs === null ? delayMs : Math.min(pendingSettleDelayMs, delayMs);
    if (disposed || settled || safeGraceMs <= 0 || backgroundTaskActive || backgroundWakePending || awaitingPostSteerTurn || isSteerPending()) return;
    if (!canSettle()) {
      cancelInternal({ resetTerminal: false, clearStash: false });
      return;
    }
    const targetMs = Math.max(1, Math.min(safeGraceMs, pendingSettleDelayMs));
    if (timer && armedMs !== null && armedMs <= targetMs) return;
    if (timer) clearTimeout(timer);
    armedMs = targetMs;
    timer = setTimeout(() => {
      timer = null;
      armedMs = null;
      if (disposed || settled || !terminalSeen || backgroundTaskActive || backgroundWakePending || awaitingPostSteerTurn || isSteerPending() || !canSettle()) return;
      settled = true;
      onSettle?.();
      resolvePromise?.({ settledByTaskCompleteGrace: true });
    }, targetMs);
    timer.unref?.();
  };

  const matchPendingSteer = (evData) => {
    const evClientTurnId = typeof evData.clientTurnId === 'string' && evData.clientTurnId.trim() ? evData.clientTurnId.trim() : null;
    const evMessageId = typeof evData.messageId === 'string' && evData.messageId.trim() ? evData.messageId.trim() : null;
    const evContent = typeof evData.content === 'string' ? evData.content : null;
    if (evClientTurnId !== null) {
      for (const s of pendingSteers) {
        if (!s.delivered && s.clientTurnId === evClientTurnId) return { matched: s, evMessageId };
      }
      return { matched: null, evMessageId };
    }
    if (evMessageId !== null) {
      for (const s of pendingSteers) {
        if (!s.delivered && s.messageId === evMessageId) return { matched: s, evMessageId };
      }
      if (hasInFlightSteer()) earlyDeliveredMessages.set(evMessageId, { turnStarted: false, seq: 0 });
      return { matched: null, evMessageId };
    }
    if (evContent !== null) {
      for (const s of pendingSteers) {
        if (!s.delivered && s.clientTurnId === null && s.prompt !== null && s.prompt === evContent) return { matched: s, evMessageId: null };
      }
      return { matched: null, evMessageId: null };
    }
    for (const s of pendingSteers) {
      if (!s.delivered && s.clientTurnId === null && s.messageId === null && s.prompt === null) return { matched: s, evMessageId: null };
    }
    return { matched: null, evMessageId: null };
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
        bgCheckSeq += 1;
        backgroundTaskActive = false;
        onBackgroundTasksReconciled?.(false);
        if (backgroundWakePending) cancelInternal({ resetTerminal: false, clearStash: false });
        else maybeReArm();
      } else if (typeof checkBackgroundTasksActive === 'function') {
        const seq = ++bgCheckSeq;
        bgWakeOrIdleSeen = false;
        backgroundTaskActive = true;
        backgroundWakePending = true;
        cancelInternal({ resetTerminal: false, clearStash: false });
        let checkPromise;
        try { checkPromise = Promise.resolve(checkBackgroundTasksActive()); } catch (err) { checkPromise = Promise.reject(err); }
        checkPromise.then((active) => {
          if (disposed || settled || seq !== bgCheckSeq) return;
          if (active === false) {
            backgroundTaskActive = false;
            if (bgWakeOrIdleSeen) {
              backgroundWakePending = false;
              onBackgroundTasksReconciled?.(false, { wakeOrIdleSeen: true });
              maybeReArm();
            } else {
              onBackgroundTasksReconciled?.(false);
              cancelInternal({ resetTerminal: false, clearStash: false });
            }
          } else {
            backgroundTaskActive = true;
            cancelInternal({ resetTerminal: false, clearStash: false });
          }
        }).catch(() => {
          if (disposed || settled || seq !== bgCheckSeq) return;
          backgroundTaskActive = true;
          cancelInternal({ resetTerminal: false, clearStash: false });
        });
      } else {
        bgCheckSeq += 1;
        backgroundTaskActive = true;
        backgroundWakePending = true;
        cancel();
      }
      return;
    }
    const isRoot = !ev.agentId && !ev.agent_id;
    if (!isRoot) return;
    if (evType === 'user.message') {
      cancel();
      const hasInternalSource = typeof evData.source === 'string' && evData.source.trim().length > 0;
      if (evData.isAutopilotContinuation === true || hasInternalSource) return;
      const { matched, evMessageId } = matchPendingSteer(evData);
      const seq = ++deliverySeq;
      latestDeliveredSeq = seq;
      activeRequestId = evMessageId || matched?.messageId || null;
      if (!matched && evMessageId && earlyDeliveredMessages.has(evMessageId)) {
        earlyDeliveredMessages.get(evMessageId).seq = seq;
      }
      if (matched) {
        matched.delivered = true;
        matched.deliveredSeq = seq;
        awaitingPostSteerTurn = true;
        if (evMessageId && !matched.messageId) matched.messageId = evMessageId;
        if (matched.dispatched) pendingSteers.delete(matched);
      }
      return;
    }
    if (SETTLE_CANCEL_EVENTS.has(evType)) {
      if (evType === 'assistant.turn_start') {
        awaitingPostSteerTurn = false;
        for (const entry of earlyDeliveredMessages.values()) entry.turnStarted = true;
        bgWakeOrIdleSeen = true;
        if (!backgroundTaskActive) backgroundWakePending = false;
      }
      cancel();
      return;
    }
    if (evType === 'tool.execution_complete') {
      const name = String(evData.toolName || evData.name || '').trim().toLowerCase();
      if (name === 'task_complete' && evData.success === false) cancel();
      else maybeReArm();
      return;
    }
    if (hasUndeliveredSteer()) {
      if (DEFERRED_TERMINAL_EVENTS.has(evType)) deferredTerminalEvents.push(ev);
      return;
    }
    if (evType === 'session.autopilot_stopped') {
      const evRequestId = typeof evData.requestId === 'string' && evData.requestId.trim() ? evData.requestId.trim() : null;
      if (evRequestId !== null && activeRequestId !== null && evRequestId !== activeRequestId) return;
      if (awaitingPostSteerTurn) {
        if (evRequestId !== null && activeRequestId !== null && evRequestId === activeRequestId) {
          awaitingPostSteerTurn = false;
        } else {
          return;
        }
      }
      if (evData.reason === 'task_complete') {
        terminalSeen = true;
        arm(AUTOPILOT_STOPPED_SETTLE_GRACE_MS);
      } else {
        cancel();
      }
      return;
    }
    if (awaitingPostSteerTurn) return;
    if (evType === 'session.task_complete') {
      const outcome = String(evData.outcome || '').trim().toLowerCase();
      if (outcome === 'continue' || (evData.success === false && outcome !== 'blocked')) {
        cancel();
        return;
      }
      terminalSeen = true;
      return;
    }
    if (evType === 'session.idle' && evData.aborted !== true) {
      bgWakeOrIdleSeen = true;
      if (!backgroundTaskActive) backgroundWakePending = false;
      if (terminalSeen) arm(safeGraceMs);
      return;
    }
    if (terminalSeen && (evType === 'assistant.turn_end' || evType === 'session.usage_checkpoint')) {
      arm(safeGraceMs);
    }
  };

  const beginSteer = (meta = {}) => {
    const token = {
      delivered: false,
      deliveredSeq: 0,
      dispatched: false,
      clientTurnId: typeof meta?.clientTurnId === 'string' && meta.clientTurnId.trim() ? meta.clientTurnId.trim() : null,
      prompt: typeof meta?.prompt === 'string' ? meta.prompt : null,
      messageId: null,
    };
    if (stashedTerminal === null && terminalSeen) {
      stashedTerminal = { terminalSeen: true, pendingSettleDelayMs };
    }
    pendingSteers.add(token);
    cancelInternal({ resetTerminal: true, clearStash: false });
    return token;
  };

  const markSteerDispatched = (token, messageId = null) => {
    const target = token && pendingSteers.has(token) ? token : [...pendingSteers].find((s) => !s.dispatched);
    let resolvedEarly = false;
    if (target) {
      target.dispatched = true;
      if (typeof messageId === 'string' && messageId.trim()) {
        const cleanId = messageId.trim();
        target.messageId = cleanId;
        if (target.delivered && target.deliveredSeq === latestDeliveredSeq) activeRequestId = cleanId;
        if (!target.delivered && earlyDeliveredMessages.has(cleanId)) {
          const early = earlyDeliveredMessages.get(cleanId);
          earlyDeliveredMessages.delete(cleanId);
          target.delivered = true;
          target.deliveredSeq = early.seq;
          if (early.seq === latestDeliveredSeq) {
            activeRequestId = cleanId;
            if (!early.turnStarted) awaitingPostSteerTurn = true;
          }
          resolvedEarly = true;
        }
      }
      if (target.delivered) pendingSteers.delete(target);
    }
    if (!hasInFlightSteer()) {
      earlyDeliveredMessages.clear();
    }
    if (resolvedEarly && pendingSteers.size === 0 && deferredTerminalEvents.length > 0) {
      const replay = deferredTerminalEvents.splice(0);
      for (const ev of replay) observe(ev);
    }
    maybeReArm();
  };

  const abortSteer = (token) => {
    const target = token && pendingSteers.has(token) ? token : [...pendingSteers].find((s) => !s.dispatched);
    if (target) {
      const wasDelivered = target.delivered;
      pendingSteers.delete(target);
      if (wasDelivered) {
        stashedTerminal = null;
        deferredTerminalEvents.length = 0;
      }
    }
    if (!hasInFlightSteer()) earlyDeliveredMessages.clear();
    if (pendingSteers.size === 0) {
      if (!terminalSeen && stashedTerminal !== null) {
        terminalSeen = stashedTerminal.terminalSeen;
        pendingSettleDelayMs = stashedTerminal.pendingSettleDelayMs;
        stashedTerminal = null;
      }
      const replay = deferredTerminalEvents.splice(0);
      for (const ev of replay) observe(ev);
    }
    maybeReArm();
  };

  const dispose = () => {
    disposed = true;
    bgCheckSeq += 1;
    earlyDeliveredMessages.clear();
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
  let sawSubagentWakePending = false;
  let sawBackgroundTasksChanged = false;
  let sawBackgroundWakePending = false;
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
    sawSubagentWakePending = false;
    sawBackgroundWakePending = false;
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
      sawSubagentWakePending = true;
      sawTerminalIdle = false;
      return;
    }
    if (evType === 'subagent.completed' || evType === 'subagent.failed') {
      const subKey = String(evData.toolCallId || evData.agentId || ev.agentId || ev.agent_id || '').trim();
      if (subKey && pendingSubagents.has(subKey)) pendingSubagents.delete(subKey);
      else if (anonPendingSubagents > 0) anonPendingSubagents -= 1;
      return;
    }
    if (evType === 'session.background_tasks_changed') {
      const hasZeroActive = evData.activeCount === 0
        || (Array.isArray(evData.tasks) && evData.tasks.length === 0);
      if (hasZeroActive) {
        sawBackgroundTasksChanged = false;
      } else {
        sawBackgroundTasksChanged = true;
        sawBackgroundWakePending = true;
        sawTerminalIdle = false;
      }
      return;
    }
    if (!isRoot) return;
    if (evType === 'assistant.turn_start') {
      sawAutopilotStopped = false;
      sawTerminalIdle = false;
      if (pendingCount() === 0) sawSubagentWakePending = false;
      if (!sawBackgroundTasksChanged) sawBackgroundWakePending = false;
      return;
    }
    if (evType === 'abort' || evType === 'session.error') {
      markTerminal();
      return;
    }
    if (evType === 'session.autopilot_stopped') {
      sawAutopilotStopped = true;
      if (TERMINAL_AUTOPILOT_REASONS.has(evData.reason) || (pendingCount() === 0 && !sawBackgroundTasksChanged && !sawSubagentWakePending && !sawBackgroundWakePending)) markTerminal();
      return;
    }
    if (evType === 'session.idle') {
      if (evData.aborted === true) markTerminal();
      else if ((evData.mode !== 'autopilot' || sawAutopilotStopped) && pendingCount() === 0) markTerminal();
    }
  };

  const reconcileBackgroundTasks = (active, opts = null) => {
    if (active === false) {
      sawBackgroundTasksChanged = false;
      if (opts?.wakeOrIdleSeen === true) {
        sawBackgroundWakePending = false;
        if (!needsDrain()) finishDrain();
      }
    }
  };

  const needsDrain = () => !sawTerminalIdle && (pendingCount() > 0 || sawBackgroundTasksChanged || sawSubagentWakePending || sawBackgroundWakePending);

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

  return { observe, pendingCount, needsDrain, reconcileBackgroundTasks, waitIfBackgroundActive, dispose };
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
