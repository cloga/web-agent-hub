// DSH-specific reasoningEffort downgrade and bounded zero-side-effect retries.

import {
  isUnsupportedReasoningEffortError,
  nextFallbackReasoningEffort,
  normalizeReasoningEffortForModel,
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

  let { effort: candidate } = normalizeReasoningEffortForModel(selection.model, selection.reasoningEffort);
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
  const selection = effectiveSelection || commonOptions?.agentOptions;
  let { effort } = normalizeReasoningEffortForModel(selection?.model, selection?.reasoningEffort);
  let effortFallback = false;
  while (true) {
    const agentOptions = effort ? { ...selection, reasoningEffort: effort } : stripReasoningEffort(selection);
    try {
      const handle = await runOpen(selection ? { ...commonOptions, agentOptions } : commonOptions);
      return { handle, effectiveReasoningEffort: effort, effortFallback };
    } catch (err) {
      if (!effort || !isUnsupportedReasoningEffortError(err)) throw err;
      const next = nextFallbackReasoningEffort(effort);
      logger?.warn?.(`[web-agent-hub] DSH agent open rejected reasoningEffort=${effort}; retrying with ${next || 'default'}.`);
      effort = next;
      effortFallback = true;
    }
  }
}

function setDshRetryEffort(agent, fallbackSelection, nextEffort) {
  if (!agent?.model || typeof agent.model.select !== 'function') return false;
  const current = typeof agent.model.current === 'function'
    ? agent.model.current()
    : (agent.model.selection || fallbackSelection);
  const base = (current && current.provider && current.model) ? current : fallbackSelection;
  if (!base || !base.provider || !base.model) return false;
  agent.model.select(nextEffort ? { ...base, reasoningEffort: nextEffort } : stripReasoningEffort(base));
  return true;
}

export function clearDshAgentReasoningEffort(agent, fallbackSelection = null) {
  return setDshRetryEffort(agent, fallbackSelection, '');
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
  while (true) {
    try {
      const result = await runOnce();
      return { result, effectiveReasoningEffort, effortFallback };
    } catch (err) {
      const zeroSideEffect = !err?.partialText && !err?.sawToolCall;
      if (
        !signal?.aborted
        && effectiveReasoningEffort
        && zeroSideEffect
        && isUnsupportedReasoningEffortError(err)
      ) {
        let next = effectiveReasoningEffort === 'none' ? nextFallbackReasoningEffort(effectiveReasoningEffort) : '';
        let changed = false;
        try {
          changed = setDshRetryEffort(agent, fallbackSelection, next);
        } catch (clearErr) {
          if (next && !signal?.aborted && isUnsupportedReasoningEffortError(clearErr)) {
            next = '';
            changed = clearDshAgentReasoningEffort(agent, fallbackSelection);
          } else {
            logger?.warn?.('[web-agent-hub] Failed to change reasoningEffort before DSH retry:', clearErr?.message || clearErr);
          }
        }
        if (changed && !signal?.aborted) {
          logger?.warn?.(
            `[web-agent-hub] DSH turn rejected reasoningEffort=${effectiveReasoningEffort}; ${next ? `set ${next}` : 'cleared reasoningEffort'} and retrying turn once cleanly.`,
          );
          effectiveReasoningEffort = next;
          effortFallback = true;
          continue;
        }
      }
      throw err;
    }
  }
}
