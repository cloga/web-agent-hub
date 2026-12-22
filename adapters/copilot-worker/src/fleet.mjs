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
  hasOutput = () => false,
  onTool,
  logger,
}) {
  const useFleet = fleetMode === true && typeof session?.rpc?.fleet?.start === 'function';
  const effectivePrompt = useFleet ? stripFleetSlashPrefix(prompt) : String(prompt || '');
  const runSendAndWait = () => session.sendAndWait(
    {
      prompt: effectivePrompt,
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
    if (fleetRes && fleetRes.started === false) {
      logger?.warn?.('[copilot-worker] session.rpc.fleet.start returned started=false; falling back to sendAndWait.');
      return await runSendAndWait();
    }
    return fleetRes;
  } catch (fleetErr) {
    if (signal?.aborted || isAborted()) throw fleetErr;
    const msg = String(fleetErr?.message || fleetErr || '');
    if (/method not found|not supported|unknown method|invalid method|fleet/i.test(msg) && !hasOutput()) {
      logger?.warn?.('[copilot-worker] session.rpc.fleet.start unavailable; falling back to sendAndWait:', msg);
      return await runSendAndWait();
    }
    throw fleetErr;
  }
}
