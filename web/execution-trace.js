(function () {
  'use strict';

  const EXECUTION_TRACE_LIMIT = 80;

  function mergeStreamText(stream, payload = {}, snapshot = false) {
    const current = stream.textEpoch || 0;
    const incoming = Number.isSafeInteger(payload?.textEpoch) && payload.textEpoch >= 0 ? payload.textEpoch : 0;
    const previous = { text: stream.text, ...(current ? { textEpoch: current } : {}),
      ...(Number.isSafeInteger(stream.textEnd) ? { textEnd: stream.textEnd } : {}) };
    if (incoming < current) return previous;
    const text = String((snapshot ? payload?.text : payload?.delta) || '');
    if (Number.isSafeInteger(payload?.textEnd) && payload.textEnd >= text.length) {
      const textEnd = payload.textEnd;
      if (incoming > current) return { text, textEpoch: incoming, textEnd };
      const seen = stream.textEnd ?? stream.text.length;
      const incomingStart = textEnd - text.length;
      const seenStart = seen - stream.text.length;
      if (snapshot && incomingStart < seenStart) {
        if (textEnd < seenStart) return previous;
        return { text: text + stream.text.slice(Math.max(0, textEnd - seenStart)),
          textEpoch: incoming, textEnd: Math.max(textEnd, seen) };
      }
      if (textEnd <= seen) return previous;
      return { text: (incomingStart <= seen ? stream.text : '') + text.slice(Math.max(0, seen - incomingStart)),
        textEpoch: incoming, textEnd };
    }
    if (incoming > current) return { text, textEpoch: incoming };
    return { ...(current ? { textEpoch: current } : {}), text: snapshot
      ? (text.length >= stream.text.length ? text : stream.text)
      : stream.text + text };
  }

  function executionStepLabel(step) {
    return typeof step === 'string' ? step : typeof step?.label === 'string' ? step.label : '';
  }

  function mergeStreamTextWithProgress(stream, payload = {}, snapshot = false) {
    const merged = mergeStreamText(stream, payload, snapshot);
    const snapshotCount = !snapshot ? 0 : Number.isSafeInteger(payload?.traceRevision) ? traceCount(payload)
      : Array.isArray(payload?.tools) ? payload.tools.length : 0;
    return { ...merged, ...window.LiveStreamTimeline.recordText(stream, merged, payload, traceCount(stream), snapshotCount) };
  }

  function executionStepAt(value) {
    const at = typeof value === 'number' ? value
      : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
    return Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? at : null;
  }

  function normalizeExecutionStep(step) {
    const display = { label: executionStepLabel(step), at: executionStepAt(step?.at) };
    if (!Number.isSafeInteger(step?.ordinal) || step.ordinal < 1
      || !Number.isSafeInteger(step.revision) || step.revision < 1) return display;
    return { ...display, ordinal: step.ordinal, revision: step.revision, status: step.status,
      ...(globalThis.HubToolTelemetry?.safeKind(step.errorKind) ? { errorKind: step.errorKind } : {}),
      ...(Number.isSafeInteger(step.durationMs) && step.durationMs >= 0 ? { durationMs: step.durationMs } : {}) };
  }

  function formatExecutionStepTime(at) {
    const timestamp = executionStepAt(at);
    if (timestamp === null) return '--:--:--';
    const date = new Date(timestamp);
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((part) => String(part).padStart(2, '0')).join(':');
  }

  function traceCount(stream) {
    return Number.isSafeInteger(stream?.totalCount) && stream.totalCount >= 0
      ? stream.totalCount : (Array.isArray(stream?.tools) ? stream.tools.length : 0);
  }

  function hasExecutionEvidence(trace) {
    return Boolean(trace?.tools?.length || traceCount(trace) > 0 || trace?.timelineNotes?.length);
  }

  function appendExecutionStep(stream, label, payload = {}) {
    const trace = Number.isSafeInteger(payload.traceRevision) || Number.isSafeInteger(stream.traceRevision)
      ? mergeIdentifiedTrace(stream, payload, payload.step ? [payload.step] : []) : { tools: stream.tools };
    if (payload.runawayAlert && window.LiveStreamTimeline.isAlertEcho(label, payload.runawayAlert)) return trace;
    const count = trace.totalCount ?? traceCount(stream);
    const note = payload.step || payload.queued ? {} : window.LiveStreamTimeline.noteFromHint(stream, label, count, payload.steeredTurnId || '');
    const steerPoint = payload.steeredTurnId ? window.LiveStreamTimeline.recordSteerPoint?.(stream, payload.steeredTurnId, count, { authoritative: true }) : null;
    return { ...trace, tool: label, ...note, ...steerPoint };
  }

  function snapshotToolHint(stream, payload, fallback = '') {
    const label = String(payload.tool || '');
    const alertEcho = payload.runawayAlert && window.LiveStreamTimeline.isAlertEcho(label, payload.runawayAlert);
    return (!alertEcho && label) || stream.tool || fallback;
  }

  function mergeIdentifiedTrace(stream, payload, incoming) {
    const currentRevision = Number.isSafeInteger(stream.traceRevision) ? stream.traceRevision : 0;
    const incomingRevision = Number.isSafeInteger(payload.traceRevision) ? payload.traceRevision : 0;
    const traceRevision = Math.max(currentRevision, incomingRevision);
    const totalCount = Math.max(Number.isSafeInteger(stream.traceRevision) ? traceCount(stream) : 0,
      Number.isSafeInteger(payload.traceRevision) ? traceCount({ ...payload, tools: [] }) : 0);
    const rows = new Map();
    for (const raw of [...stream.tools, ...incoming]) {
      const step = normalizeExecutionStep(raw);
      if (step.ordinal > Math.max(0, totalCount - EXECUTION_TRACE_LIMIT) && step.ordinal <= totalCount) {
        const existing = rows.get(step.ordinal);
        if (!existing || step.revision >= existing.revision) {
          rows.set(step.ordinal, existing?.at != null && step.at === null ? { ...step, at: existing.at } : step);
        } else if (existing.at === null && step.at !== null) {
          rows.set(step.ordinal, { ...existing, at: step.at });
        }
      }
    }
    return {
      traceRevision, totalCount,
      traceStartedAt: stream.traceStartedAt || payload.traceStartedAt,
      traceIncomplete: typeof payload.traceIncomplete === 'boolean' && incomingRevision >= currentRevision
        ? payload.traceIncomplete : stream.traceIncomplete === true,
      tools: [...rows.values()].sort((a, b) => a.ordinal - b.ordinal),
    };
  }

  function restoreExecutionTrace(stream, payload) {
    const incoming = Array.isArray(payload.tools) ? payload.tools.map(normalizeExecutionStep) : [];
    if (Number.isSafeInteger(payload.traceRevision) || Number.isSafeInteger(stream.traceRevision)) {
      return mergeIdentifiedTrace(stream, payload, incoming);
    }
    const tools = Array.isArray(payload.tools) ? incoming.slice(-EXECUTION_TRACE_LIMIT) : stream.tools;
    return { tools, totalCount: tools.length };
  }

  function combineExecutionTraces(parts, turnId) {
    const fn = (typeof window !== 'undefined' ? window.LiveStreamTimeline : globalThis.LiveStreamTimeline)?.combineTraces;
    if (fn) return fn(parts, turnId, { traceCount, normalizeExecutionStep, hasExecutionEvidence });
    const list = parts.filter((part) => hasExecutionEvidence(part));
    if (list.length <= 1) return list[0] || null;
    const tools = [], steered = new Set(); let totalCount = 0;
    for (const part of list) { totalCount += traceCount(part); for (const id of part.steeredTurnIds || []) if (id) steered.add(id); for (const raw of part.tools || []) { const s = normalizeExecutionStep(raw, tools.length + 1); if (s) tools.push(s); } }
    return { ...list.at(-1), turnId: turnId || list.at(-1).turnId || '', tools, totalCount: Math.max(totalCount, tools.length), ...(steered.size ? { steeredTurnIds: [...steered] } : {}) };
  }

  window.HubExecutionTrace = Object.freeze({
    EXECUTION_TRACE_LIMIT, executionStepLabel, executionStepAt, normalizeExecutionStep, formatExecutionStepTime,
    traceCount, hasExecutionEvidence, mergeStreamTextWithProgress, appendExecutionStep, snapshotToolHint,
    mergeIdentifiedTrace, restoreExecutionTrace, combineExecutionTraces,
  });
})();
