// DSH-specific reasoningEffort downgrade & zero-side-effect single-retry helpers.

import {
  isUnsupportedReasoningEffortError,
  nextFallbackReasoningEffort,
  stripReasoningEffort,
} from '../../shared/reasoningFallback.mjs';

export function selectDshModelWithEffortFallback({
  agent,
  selection,
  requestedModel = '',
  resetToDefault = false,
  logger = null,
} = {}) {
  if (!agent?.model || typeof agent.model.select !== 'function' || !selection?.provider || !selection?.model) {
    return { effectiveReasoningEffort: '', effortFallback: false };
  }

  let candidate = selection.reasoningEffort || '';
  let effortFallback = false;
  for (let step = 0; step < 4; step += 1) {
    const attemptSelection = candidate
      ? { ...stripReasoningEffort(selection), reasoningEffort: candidate }
      : stripReasoningEffort(selection);
    try {
      agent.model.select(attemptSelection);
      return { effectiveReasoningEffort: candidate, effortFallback };
    } catch (err) {
      if (candidate && isUnsupportedReasoningEffortError(err)) {
        const nextEffort = nextFallbackReasoningEffort(candidate);
        logger?.warn?.(
          `[web-agent-hub] DSH model.select rejected reasoningEffort=${candidate} for ${selection.provider}/${selection.model}; retrying with ${nextEffort || 'default'}.`,
        );
        candidate = nextEffort;
        effortFallback = true;
        continue;
      }
      if (requestedModel) {
        throw new Error(`切换模型 ${requestedModel} 失败：${err && err.message ? err.message : err}`);
      }
      if (resetToDefault) throw new Error('切换至 DSH 默认模型失败。', { cause: err });
      logger?.warn?.('[web-agent-hub] Failed to apply reasoningEffort on DSH agent:', err && err.message ? err.message : err);
      return { effectiveReasoningEffort: '', effortFallback };
    }
  }
  return { effectiveReasoningEffort: '', effortFallback };
}

export function applyDshAgentModelSelection({
  agent,
  requestedModel = '',
  requestedReasoningEffort = '',
  resetToDefault = false,
  isExternalSession = false,
  defaultSelection = null,
  effectiveSelection = null,
  parseModelSelection,
  logger = null,
} = {}) {
  if (!agent?.model || typeof agent.model.select !== 'function') {
    return { effectiveReasoningEffort: '', effortFallback: false };
  }
  const currentSelection = typeof agent.model.current === 'function'
    ? agent.model.current()
    : (agent.model.selection || defaultSelection);
  if (!requestedModel && !requestedReasoningEffort && !resetToDefault) {
    if (isExternalSession || !currentSelection?.reasoningEffort || !currentSelection.provider || !currentSelection.model) {
      return { effectiveReasoningEffort: '', effortFallback: false };
    }
    try {
      agent.model.select(stripReasoningEffort(currentSelection));
    } catch (err) {
      logger?.warn?.('[web-agent-hub] Failed to clear reasoningEffort on DSH agent:', err && err.message ? err.message : err);
    }
    return { effectiveReasoningEffort: '', effortFallback: false };
  }
  const targetSelection = requestedModel || resetToDefault
    ? effectiveSelection
    : parseModelSelection(requestedModel, currentSelection, requestedReasoningEffort);
  return selectDshModelWithEffortFallback({ agent, selection: targetSelection, requestedModel, resetToDefault, logger });
}

export async function openDshAgentWithEffortFallback({
  runOpen,
  commonOptions,
  effectiveSelection,
  logger = null,
} = {}) {
  try {
    return {
      handle: await runOpen(commonOptions),
      effectiveReasoningEffort: effectiveSelection?.reasoningEffort || '',
      effortFallback: false,
    };
  } catch (err) {
    if (!effectiveSelection?.reasoningEffort || !isUnsupportedReasoningEffortError(err)) throw err;
    logger?.warn?.(`[web-agent-hub] DSH agent open rejected reasoningEffort=${effectiveSelection.reasoningEffort}; retrying without reasoningEffort.`);
    return {
      handle: await runOpen({ ...commonOptions, agentOptions: stripReasoningEffort(effectiveSelection) }),
      effectiveReasoningEffort: '',
      effortFallback: true,
    };
  }
}

export function clearDshAgentReasoningEffort(agent, fallbackSelection = null) {
  if (!agent?.model || typeof agent.model.select !== 'function') return false;
  const current = typeof agent.model.current === 'function'
    ? agent.model.current()
    : (agent.model.selection || fallbackSelection);
  const base = (current && current.provider && current.model) ? current : fallbackSelection;
  if (!base || !base.provider || !base.model) return false;
  agent.model.select(stripReasoningEffort(base));
  return true;
}

export async function runDshTurnWithEffortFallback({
  agent,
  initialEffort = '',
  initialFallback = false,
  fallbackSelection = null,
  signal = null,
  logger = null,
  runOnce,
}) {
  let effectiveReasoningEffort = initialEffort || '';
  let effortFallback = Boolean(initialFallback);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await runOnce();
      return { result, effectiveReasoningEffort, effortFallback };
    } catch (err) {
      const zeroSideEffect = !err?.partialText && !err?.sawToolCall;
      if (
        attempt === 0
        && !signal?.aborted
        && effectiveReasoningEffort
        && zeroSideEffect
        && isUnsupportedReasoningEffortError(err)
      ) {
        let cleared = false;
        try {
          cleared = clearDshAgentReasoningEffort(agent, fallbackSelection);
        } catch (clearErr) {
          logger?.warn?.('[web-agent-hub] Failed to clear reasoningEffort before DSH retry:', clearErr && clearErr.message ? clearErr.message : clearErr);
        }
        if (cleared && !signal?.aborted) {
          logger?.warn?.(
            `[web-agent-hub] DSH turn rejected reasoningEffort=${effectiveReasoningEffort}; cleared reasoningEffort and retrying turn once cleanly.`,
          );
          effectiveReasoningEffort = '';
          effortFallback = true;
          continue;
        }
      }
      throw err;
    }
  }
  throw new Error('DSH turn retry exhausted.');
}
