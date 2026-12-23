export function resetCopilotReplyEvidence(state) {
  state.replyModelCandidate = null;
  state.replyModelEvidence = null;
}

export function recordCopilotReplyModel(state, data, normText) {
  const model = typeof data?.model === 'string' ? data.model.trim() : '';
  const hasTaskCompleteRequest = Array.isArray(data?.toolRequests) && data.toolRequests.some((req) => (
    String(req?.name || req?.toolName || req?.function?.name || '').trim().toLowerCase() === 'task_complete'
  ));
  if (normText && normText === state.fullText.trim()) {
    // Session/model-change events are configuration; only this completed primary message identifies its producer.
    const candidate = state.replyModelCandidate;
    state.replyModelCandidate = {
      text: normText,
      model: candidate?.text === normText && candidate.model !== model ? '' : model,
    };
  }
  if ((normText && state.fullText.trim()) || hasTaskCompleteRequest) {
    const prev = state.replyModelEvidence;
    if (!prev) {
      state.replyModelEvidence = { model, conflict: !model };
    } else if (prev.conflict || !model || prev.model !== model) {
      state.replyModelEvidence = { model: '', conflict: true };
    }
  }
}

export function copilotReplyEvidence(state) {
  const fullTrimmed = state.fullText.trim();
  if (!fullTrimmed) return undefined;
  const candidate = state.replyModelCandidate;
  if (candidate && candidate.text === fullTrimmed) {
    return candidate.model && candidate.model.toLowerCase() !== 'auto'
      ? { source: 'primary-assistant-response', model: candidate.model }
      : undefined;
  }
  const evidence = state.replyModelEvidence;
  if (evidence && !evidence.conflict && evidence.model && evidence.model.toLowerCase() !== 'auto'
    && (state.textAfterLastWorkTool || state.taskCompleteToolCalled)) {
    return { source: 'primary-assistant-response', model: evidence.model };
  }
  return undefined;
}
