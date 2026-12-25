export function normalizeContextTier(raw) {
  const normalized = String(raw || '').trim().toLowerCase();
  return normalized === 'default' || normalized === 'long_context' ? normalized : '';
}

export function isReasoningEffortUnsupportedError(err, isAuthError) {
  const msg = String((err && err.message) || err || '');
  if (!msg || (typeof isAuthError === 'function' && isAuthError(msg))) return false;
  if (/context[\s_-]*tier|long[\s_-]*context/i.test(msg) && !/reasoning|effort/i.test(msg)) return false;
  return /reasoning|effort|unsupported|invalid\s+param|unknown\s+option|not\s+supported/i.test(msg);
}

export function isContextTierUnsupportedError(err, isAuthError) {
  const msg = String((err && err.message) || err || '');
  if (!msg || (typeof isAuthError === 'function' && isAuthError(msg))) return false;
  if (/reasoning|effort/i.test(msg) && !/context[\s_-]*tier|long[\s_-]*context/i.test(msg)) return false;
  return /context[\s_-]*tier|long[\s_-]*context|unsupported|invalid\s+param|unknown\s+option|not\s+supported/i.test(msg);
}

export function planWarmContextTierTransition({ prevContextTier = '', prevContextTierFallback = false, requestedContextTier = '' }) {
  const contextTierChanged = requestedContextTier !== prevContextTier;
  const resetToDefault = contextTierChanged && Boolean(prevContextTier) && !prevContextTierFallback && !requestedContextTier;
  return {
    contextTierChanged,
    setModelContextTier: requestedContextTier || (resetToDefault ? 'default' : ''),
    resetContextTierToDefault: resetToDefault,
    inheritFallback: Boolean(requestedContextTier) && !contextTierChanged && Boolean(prevContextTierFallback),
  };
}

export async function switchWarmModelWithFallbacks({
  wsSession,
  targetModel,
  reasoningEffort,
  setModelContextTier,
  requestedContextTier,
  lifecycleTimeoutMs,
  withBoundedTimeout,
  isAuthError,
  isClientDisconnect,
  logger,
  onEffortFallback,
  onContextTierFallback,
}) {
  let switchOpts = {
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(setModelContextTier ? { contextTier: setModelContextTier } : {}),
  };
  while (true) {
    try {
      const hasOpts = Object.keys(switchOpts).length > 0;
      await withBoundedTimeout(
        wsSession.setModel(targetModel, hasOpts ? switchOpts : undefined),
        lifecycleTimeoutMs,
        `Copilot SDK 切换模型超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
      );
      return true;
    } catch (switchErr) {
      const switchMsg = switchErr?.message || String(switchErr || '');
      if (isAuthError(switchMsg) || isClientDisconnect(switchMsg)) throw switchErr;
      if (switchOpts.contextTier && isContextTierUnsupportedError(switchErr, isAuthError)) {
        if (requestedContextTier) onContextTierFallback?.();
        logger.warn(`[copilot-worker] Warm session setModel(${targetModel}) rejected contextTier=${switchOpts.contextTier}, retrying without contextTier:`, switchMsg);
        const { contextTier: _droppedTier, ...nextOpts } = switchOpts;
        switchOpts = nextOpts;
        continue;
      }
      if (switchOpts.reasoningEffort && isReasoningEffortUnsupportedError(switchErr, isAuthError)) {
        onEffortFallback?.();
        logger.warn(`[copilot-worker] Warm session setModel(${targetModel}) rejected reasoningEffort=${switchOpts.reasoningEffort}, retrying without reasoningEffort:`, switchMsg);
        const { reasoningEffort: _droppedEffort, ...nextOpts } = switchOpts;
        switchOpts = nextOpts;
        continue;
      }
      throw switchErr;
    }
  }
}

export async function openSdkSessionWithOptionFallbacks({
  openFn,
  initialOpts,
  timeoutLabel,
  label,
  abortSignal,
  lifecycleTimeoutMs,
  withBoundedTimeout,
  withAbortSignal,
  isAuthError,
  isClientDisconnect,
  isStreamingUnsupported,
  isAutopilotExecutionUnsupported,
  requestedContextTier,
  logger,
  onEffortFallback,
  onContextTierFallback,
}) {
  let currentOpts = initialOpts;
  while (true) {
    try {
      return await withBoundedTimeout(
        withAbortSignal(() => openFn(currentOpts), abortSignal),
        lifecycleTimeoutMs,
        timeoutLabel,
      );
    } catch (err) {
      const errMsg = err && err.message ? err.message : String(err || '');
      if (abortSignal?.aborted || isAuthError(errMsg) || isClientDisconnect(errMsg)) throw err;
      if (currentOpts.streaming && isStreamingUnsupported(err)) {
        logger.warn(`[copilot-worker] SDK ${label} rejected streaming option, retrying without streaming:`, errMsg);
        const { streaming: _droppedStreaming, ...nextOpts } = currentOpts;
        currentOpts = nextOpts;
        continue;
      }
      if (currentOpts.execution && isAutopilotExecutionUnsupported(err)) {
        logger.warn(`[copilot-worker] SDK ${label} rejected execution.autopilot, retrying without execution:`, errMsg);
        const { execution: _droppedExec, ...nextOpts } = currentOpts;
        currentOpts = nextOpts;
        continue;
      }
      if (currentOpts.contextTier && isContextTierUnsupportedError(err, isAuthError)) {
        if (requestedContextTier) onContextTierFallback?.();
        logger.warn(`[copilot-worker] SDK ${label} rejected contextTier=${currentOpts.contextTier}, retrying without contextTier:`, errMsg);
        const { contextTier: _droppedTier, ...nextOpts } = currentOpts;
        currentOpts = nextOpts;
        continue;
      }
      if (currentOpts.reasoningEffort && isReasoningEffortUnsupportedError(err, isAuthError)) {
        onEffortFallback?.();
        logger.warn(`[copilot-worker] SDK ${label} rejected reasoningEffort=${currentOpts.reasoningEffort}, retrying without reasoningEffort:`, errMsg);
        const { reasoningEffort: _droppedEffort, ...nextOpts } = currentOpts;
        currentOpts = nextOpts;
        continue;
      }
      throw err;
    }
  }
}
