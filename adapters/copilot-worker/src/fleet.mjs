export function stripFleetSlashPrefix(text) {
  const raw = String(text || '');
  const match = raw.match(/^\s*\/fleet(?:\s+([\s\S]*))?$/i);
  return match ? String(match[1] || '').trim() : raw;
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
