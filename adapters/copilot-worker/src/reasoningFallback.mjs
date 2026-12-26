// Pure helpers for zero-side-effect reasoningEffort downgrade when Copilot SDK
// accepts an effort at session open/resume time but rejects it during sendAndWait.

import { withAbortSignal } from '../../shared/abortable.mjs';

const REASONING_KEY_RE = /\breasoning(?:\s+effort|Effort|_effort)?\b|\beffort\b/i;
const UNSUPPORTED_RE = /\bnot\s+supported\b|\bunsupported\b|\binvalid\s+(?:param|value|option|effort|reasoning)\b|\bunknown\s+option\b|\bdoes\s+not\s+support\b/i;

const DOWNGRADE_LADDER = Object.freeze({
  max: 'xhigh',
  xhigh: 'high',
  high: '',
  medium: '',
  low: '',
});

export function isSendReasoningEffortUnsupportedError(err, isAuthError = null) {
  const msg = String((err && err.message) || err || '');
  if (!msg) return false;
  if (typeof isAuthError === 'function' && isAuthError(msg)) return false;
  return REASONING_KEY_RE.test(msg) && UNSUPPORTED_RE.test(msg);
}

export function nextFallbackReasoningEffort(currentEffort) {
  const key = String(currentEffort || '').trim().toLowerCase();
  return Object.hasOwn(DOWNGRADE_LADDER, key) ? DOWNGRADE_LADDER[key] : '';
}

export async function applySessionReasoningEffortDowngrade({
  session,
  model = '',
  currentEffort = '',
  signal = null,
  lifecycleTimeoutMs = 15000,
  withBoundedTimeout = (promise) => promise,
  isAuthError = null,
  logger = console,
} = {}) {
  if (!session || !currentEffort || signal?.aborted) return { ok: false, nextEffort: '' };

  let candidate = nextFallbackReasoningEffort(currentEffort);
  for (let step = 0; step < 4; step += 1) {
    if (signal?.aborted) return { ok: false, nextEffort: '' };
    const applyFn = candidate
      ? (typeof session?.rpc?.model?.setReasoningEffort === 'function'
        ? () => session.rpc.model.setReasoningEffort({ reasoningEffort: candidate })
        : (model && typeof session?.setModel === 'function'
          ? () => session.setModel(model, { reasoningEffort: candidate })
          : null))
      : (model && typeof session?.setModel === 'function'
        ? () => session.setModel(model)
        : (typeof session?.rpc?.model?.setReasoningEffort === 'function'
          ? () => session.rpc.model.setReasoningEffort({ reasoningEffort: '' })
          : null));

    if (!applyFn) {
      if (!candidate) return { ok: false, nextEffort: '' };
      candidate = nextFallbackReasoningEffort(candidate);
      continue;
    }

    try {
      await withBoundedTimeout(
        withAbortSignal(() => Promise.resolve().then(applyFn), signal),
        lifecycleTimeoutMs,
        `Copilot SDK 降级推理档位超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
      );
      if (signal?.aborted) return { ok: false, nextEffort: '' };
      logger?.warn?.(
        `[copilot-worker] sendAndWait rejected reasoningEffort=${currentEffort} for model=${model || 'default'}; downgraded to ${candidate || 'default'} and retrying cleanly.`,
      );
      return { ok: true, nextEffort: candidate };
    } catch (err) {
      if (signal?.aborted) return { ok: false, nextEffort: '' };
      const msg = String((err && err.message) || err || '');
      if (typeof isAuthError === 'function' && isAuthError(msg)) throw err;
      if (candidate && isSendReasoningEffortUnsupportedError(err, isAuthError)) {
        candidate = nextFallbackReasoningEffort(candidate);
        continue;
      }
      return { ok: false, nextEffort: '' };
    }
  }
  return { ok: false, nextEffort: '' };
}

export async function runSdkSendWithEffortFallback({
  runOnce,
  guardPromise,
  settlePromise,
  session,
  model,
  initialEffort,
  state,
  telemetry,
  signal,
  isAborted,
  lifecycleTimeoutMs,
  withBoundedTimeout,
  isAuthError,
  logger,
}) {
  let effectiveEffort = initialEffort || '';
  let fellBack = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let sendErr = null;
    const sendPromise = Promise.resolve(runOnce());
    // Prevent unhandled rejection if guardPromise settles first and sendPromise rejects later.
    sendPromise.catch(() => {});
    try {
      await Promise.race([sendPromise, guardPromise, settlePromise]);
    } catch (err) {
      sendErr = err;
    }
    const turnErr = sendErr || (state.errors.length > 0 ? new Error(state.errors[0]) : null);
    const zeroSideEffect = state.fullText.length === 0 && !state.sawToolRound
      && !(state.activeSubagents?.size > 0) && telemetry.snapshot().toolCalls === 0;
    if (turnErr && !signal?.aborted && !isAborted() && effectiveEffort && zeroSideEffect
      && isSendReasoningEffortUnsupportedError(turnErr, isAuthError)) {
      const downgraded = await applySessionReasoningEffortDowngrade({
        session, model, currentEffort: effectiveEffort, signal,
        lifecycleTimeoutMs, withBoundedTimeout, isAuthError, logger,
      });
      if (downgraded.ok && !signal?.aborted && !isAborted()) {
        fellBack = true;
        telemetry.recordEffortFallback();
        effectiveEffort = downgraded.nextEffort;
        state.errors.length = 0;
        continue;
      }
    }
    if (sendErr) throw sendErr;
    return { effectiveEffort, fellBack };
  }
  return { effectiveEffort, fellBack };
}
