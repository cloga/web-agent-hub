import crypto from 'node:crypto';

export function queryGatewayActivity(proc, { timeoutMs = 600, otaDownloads = 0 } = {}) {
  const fallback = () => ({ supported: false, busy: otaDownloads > 0, reasons: otaDownloads > 0 ? ['ota_download'] : [] });
  if (proc?.exitCode != null || proc?.signalCode != null) {
    return Promise.resolve({ supported: true, exited: true, busy: false, reasons: [], connectedDevices: 0 });
  }
  if (!proc || typeof proc.send !== 'function' || proc.connected === false) return Promise.resolve(fallback());
  const requestId = crypto.randomBytes(6).toString('hex');
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.off?.('message', onMsg);
      proc.off?.('exit', onExit);
      resolve(res);
    };
    const onMsg = (msg) => {
      if (!msg || typeof msg !== 'object' || msg.type !== 'activity_state') return;
      if (msg.requestId && msg.requestId !== requestId) return;
      const reasons = Array.isArray(msg.reasons) ? msg.reasons.map(String) : [];
      finish({
        supported: true,
        busy: Boolean(msg.busy || otaDownloads > 0),
        reasons,
        connectedDevices: Math.max(0, Math.floor(Number(msg.connectedDevices) || 0)),
      });
    };
    const onExit = () => finish({ supported: true, exited: true, busy: false, reasons: [], connectedDevices: 0 });
    proc.on?.('message', onMsg);
    proc.once?.('exit', onExit);
    const timer = setTimeout(() => finish(fallback()), Math.max(50, Number(timeoutMs) || 600));
    timer.unref?.();
    try { proc.send({ type: 'query_activity', requestId }); }
    catch { finish(fallback()); }
  });
}

export function createGatewayRetirement({
  timeoutMs,
  policy,
  pollIntervalMs,
  busyGraceMs = 30_000,
  queryActivity,
  getConnectedCount,
  stopProc,
  onChange,
  logger,
}) {
  let child = null;
  let timer = null;
  let state = null;
  let stopPromise = null;

  function start(proc, port) {
    if (!proc) return;
    if (child) throw new Error('Previous gateway child is still draining');
    child = proc;
    const safeTimeoutMs = Math.max(100, Number(timeoutMs) || 30 * 60_000);
    const safeBusyGraceMs = Math.min(safeTimeoutMs, Math.max(100, Number(busyGraceMs) || 30_000));
    const now = Date.now();
    const deadline = now + safeTimeoutMs;
    const hardDeadline = deadline + safeBusyGraceMs;
    const initialConnected = Math.max(0, Number(getConnectedCount(port)) || 0);
    state = {
      state: 'draining',
      port,
      startedAt: new Date(now).toISOString(),
      deadlineAt: new Date(deadline).toISOString(),
      policy,
      connectedDevices: initialConnected,
    };
    try { proc.send?.({ type: 'begin_retirement' }); }
    catch (err) { logger?.warn?.(`[stackchan-supervisor] retirement IPC failed: ${err?.message || err}`); }
    onChange?.();

    const finish = () => {
      if (child !== proc) return;
      child = null;
      if (timer) { clearTimeout(timer); timer = null; }
      state = { ...state, state: 'retired', finishedAt: new Date().toISOString(), connectedDevices: 0 };
      onChange?.();
    };
    proc.once?.('exit', finish);

    const poll = async () => {
      timer = null;
      if (child !== proc) return;
      const activity = await queryActivity(proc);
      if (child !== proc) return;
      const prevState = state.state;
      const prevConnected = state.connectedDevices;
      const connectedDevices = Math.max(
        Math.max(0, Number(getConnectedCount(port)) || 0),
        Math.max(0, Number(activity.connectedDevices) || 0),
      );
      state.connectedDevices = connectedDevices;
      const nowMs = Date.now();
      const expired = nowMs >= deadline;
      const idleAndEmpty = connectedDevices === 0 && ((activity.supported && !activity.busy) || expired);
      const forcedRestart = expired && policy === 'restart' && (!activity.busy || nowMs >= hardDeadline);

      if (activity.exited || idleAndEmpty || forcedRestart) {
        state.state = forcedRestart && connectedDevices > 0 ? 'restarting' : 'retiring';
        onChange?.();
        logger?.log?.(`[stackchan-supervisor] retiring previous child: ${state.state}, hardware=${connectedDevices}`);
        const stopping = Promise.resolve(stopProc(proc, { sendDrainFirst: true }));
        stopPromise = stopping;
        try {
          await stopping;
        } finally {
          if (stopPromise === stopping) stopPromise = null;
        }
        finish();
        return;
      }

      state.state = expired ? 'retained' : 'draining';
      if (state.state !== prevState || state.connectedDevices !== prevConnected) {
        onChange?.();
      }
      timer = setTimeout(() => { void poll(); }, Math.max(20, Number(pollIntervalMs) || 500));
      timer.unref?.();
    };
    void poll();
  }

  async function stop() {
    if (timer) { clearTimeout(timer); timer = null; }
    const pendingStop = stopPromise;
    const proc = child;
    child = null;
    if (pendingStop) {
      await pendingStop;
      return;
    }
    if (proc) {
      await stopProc(proc, { sendDrainFirst: true });
      if (state && state.state !== 'retired') {
        state = { ...state, state: 'retired', finishedAt: new Date().toISOString(), connectedDevices: 0 };
      }
    }
  }

  return {
    start,
    stop,
    hasChild: () => Boolean(child),
    getState: () => (state ? { ...state } : null),
  };
}
