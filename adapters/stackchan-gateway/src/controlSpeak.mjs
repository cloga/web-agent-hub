/**
 * /control/speak coordinator:
 * - AudioFocus ALERT-channel arbitration (preempts CONTENT, yields to DIALOG)
 * - 5-second identical-text deduplication
 * - Primary / most-recently-active open hardware device routing when deviceId is omitted
 */

export const DEFAULT_CONTROL_SPEAK_DEDUP_MS = 5000;
const MAX_DEDUP_ENTRIES = 64;

export function selectPrimarySpeakTarget(devices, deviceId = '') {
  if (!devices || typeof devices.values !== 'function') return [];
  const requested = String(deviceId || '').trim();
  if (requested) {
    const dev = devices.get(requested);
    return dev && dev.conn?.readyState === 'open' ? [dev] : [];
  }
  const openDevices = Array.from(devices.values()).filter((d) => d?.conn?.readyState === 'open');
  if (openDevices.length <= 1) return openDevices;
  let best = openDevices[0];
  let bestTs = Date.parse(best.lastSeenAt || '') || 0;
  for (let i = 1; i < openDevices.length; i += 1) {
    const dev = openDevices[i];
    const ts = Date.parse(dev.lastSeenAt || '') || 0;
    if (ts >= bestTs) {
      best = dev;
      bestTs = ts;
    }
  }
  return [best];
}

function createCombinedSignal(externalSignal, focusSignal) {
  const ctrl = new AbortController();
  const cleanups = [];
  const attach = (sig) => {
    if (!sig) return;
    if (sig.aborted) {
      if (!ctrl.signal.aborted) ctrl.abort(sig.reason);
      return;
    }
    const onAbort = () => {
      if (!ctrl.signal.aborted) ctrl.abort(sig.reason);
    };
    sig.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener('abort', onAbort));
  };
  attach(externalSignal);
  attach(focusSignal);
  return {
    signal: ctrl.signal,
    cleanup() {
      for (const fn of cleanups) fn();
    },
  };
}

export function createControlSpeakCoordinator({
  audioFocus,
  AUDIO_CHANNELS,
  dedupWindowMs = DEFAULT_CONTROL_SPEAK_DEDUP_MS,
  focusWaitTimeoutMs = 15_000,
  nowImpl = () => Date.now(),
} = {}) {
  const recentSpoken = new Map();

  function pruneExpired(now) {
    for (const [key, ts] of recentSpoken.entries()) {
      if (now - ts >= dedupWindowMs) recentSpoken.delete(key);
    }
    while (recentSpoken.size > MAX_DEDUP_ENTRIES) {
      const oldest = recentSpoken.keys().next().value;
      if (oldest === undefined) break;
      recentSpoken.delete(oldest);
    }
  }

  function checkAndRecordDedup(text, targetKey) {
    const clean = String(text || '').trim();
    if (!clean || dedupWindowMs <= 0) return false;
    const now = nowImpl();
    pruneExpired(now);
    const key = `${targetKey || '*'}\0${clean}`;
    const prevTs = recentSpoken.get(key);
    if (prevTs !== undefined && now - prevTs < dedupWindowMs) {
      return true;
    }
    recentSpoken.set(key, now);
    return false;
  }

  async function waitForForeground(handle, externalSignal) {
    if (handle.getFocus() === 'foreground') return true;
    if (handle.getFocus() === 'none' || externalSignal?.aborted) return false;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(100, Number(focusWaitTimeoutMs) || 15_000));
      timer.unref?.();
      externalSignal?.addEventListener?.('abort', onAbort, { once: true });
      handle._onFocusChange = (focus) => {
        if (focus === 'foreground') done(true);
        else if (focus === 'none') done(false);
      };
    });
  }

  async function runControlSpeak({ text = '', targetKey = '', signal = null, execute } = {}) {
    if (checkAndRecordDedup(text, targetKey)) {
      return { ok: true, deduplicated: true };
    }
    if (!audioFocus || !AUDIO_CHANNELS?.ALERT) {
      return execute(signal);
    }
    const state = { _onFocusChange: null };
    const focusHandle = audioFocus.acquire(AUDIO_CHANNELS.ALERT, {
      owner: 'control_speak',
      onFocusChange: (focus) => { state._onFocusChange?.(focus); },
    });
    focusHandle._onFocusChange = null;
    try {
      let isForeground = focusHandle.getFocus() === 'foreground';
      if (!isForeground) {
        const proxyHandle = {
          getFocus: () => focusHandle.getFocus(),
          set _onFocusChange(fn) { state._onFocusChange = fn; },
        };
        isForeground = await waitForForeground(proxyHandle, signal);
        state._onFocusChange = null;
      }
      if (!isForeground || signal?.aborted || focusHandle.getFocus() !== 'foreground') {
        return { ok: true, deviceCount: 0, spokenSentences: 0, sentPackets: 0, preempted: true };
      }
      const combined = createCombinedSignal(signal, focusHandle.getSignal());
      try {
        return await execute(combined.signal);
      } finally {
        combined.cleanup();
      }
    } finally {
      focusHandle.release('done');
    }
  }

  return {
    runControlSpeak,
    clearDedup() { recentSpoken.clear(); },
  };
}
