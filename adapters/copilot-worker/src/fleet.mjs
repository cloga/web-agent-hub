export function stripFleetSlashPrefix(text) {
  const raw = String(text || '');
  const match = raw.match(/^\s*\/fleet(?:\s+([\s\S]*))?$/i);
  return match ? String(match[1] || '').trim() : raw;
}

const TERMINAL_AUTOPILOT_REASONS = new Set(['aborted', 'error', 'background_timeout']);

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
      return;
    }
    if (evType === 'session.background_tasks_changed') {
      sawBackgroundTasksChanged = true;
      sawTerminalIdle = false;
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
