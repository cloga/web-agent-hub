import { stripHostTaskContexts } from '../../shared/hostTaskContext.mjs';
import { sanitizeRelayText, stripSystemInjections } from './sanitize.mjs';

export const DEFAULT_HISTORY_CHUNK_BYTES = 512 * 1024;
export const DEFAULT_HISTORY_MAX_SCAN_BYTES = 32 * 1024 * 1024;
export const DEFAULT_HISTORY_MAX_SCAN_MS = 4000;
export const DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_HISTORY_MAX_MESSAGE_CHARS = 3000;
export const DEFAULT_HISTORY_MAX_TOTAL_CHARS = 150000;
const TYPE_PREFIX_SCAN_BYTES = 1024;

export const ACTIVE_TURN_EVENT_TYPES = new Set([
  'user.message',
  'assistant.turn_start',
  'assistant.message',
  'assistant.message_delta',
  'assistant.reasoning',
  'tool.execution_start',
  'tool.execution_complete',
  'subagent.started',
  'subagent.completed',
]);

export const HISTORY_DATA_EVENT_TYPES = new Set([
  'user.message',
  'assistant.message',
  'session.task_complete',
  'tool.execution_start',
]);

export const HISTORY_BOUNDARY_EVENT_TYPES = new Set([
  'session.idle',
  'session.shutdown',
  'session.error',
  'abort',
]);

// Events that only clear `turnEnded` without contributing message content.
export const HISTORY_ACTIVE_SIGNAL_TYPES = new Set([
  'assistant.turn_start',
  'assistant.message_delta',
  'assistant.reasoning',
  'tool.execution_complete',
  'subagent.started',
  'subagent.completed',
]);

export const HISTORY_RELEVANT_EVENT_TYPES = new Set([
  ...HISTORY_DATA_EVENT_TYPES,
  ...HISTORY_BOUNDARY_EVENT_TYPES,
  ...HISTORY_ACTIVE_SIGNAL_TYPES,
]);

const NEEDLE_AGENT_ID = Buffer.from('"agentId"');
const NEEDLE_AGENT_ID_SNAKE = Buffer.from('"agent_id"');
const NEEDLE_CHECKPOINT = Buffer.from('"checkpoint"');

export function hasCopilotWorkToolRequests(requests) {
  return Array.isArray(requests) && requests.some((req) => {
    const name = String(req?.name || req?.toolName || '').trim().toLowerCase();
    return name !== 'task_complete' && name !== 'report_intent';
  });
}

function isJsonWs(b) {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function skipWs(buf, pos, limit) {
  let i = pos;
  while (i < limit && isJsonWs(buf[i])) i += 1;
  return i;
}

function skipJsonString(buf, pos, limit) {
  let i = pos + 1;
  while (i < limit) {
    const b = buf[i];
    if (b === 0x5c) {
      i += 2;
      continue;
    }
    if (b === 0x22) return i + 1;
    i += 1;
  }
  return -1;
}

function skipJsonValue(buf, pos, limit) {
  if (pos >= limit) return -1;
  const first = buf[pos];
  if (first === 0x22) return skipJsonString(buf, pos, limit);
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = pos;
    while (i < limit) {
      const b = buf[i];
      if (b === 0x22) {
        i = skipJsonString(buf, i, limit);
        if (i < 0) return -1;
        continue;
      }
      if (b === 0x7b || b === 0x5b) depth += 1;
      else if (b === 0x7d || b === 0x5d) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return -1;
  }
  let i = pos;
  while (i < limit) {
    const b = buf[i];
    if (b === 0x2c || b === 0x7d || b === 0x5d || isJsonWs(b)) return i;
    i += 1;
  }
  return -1;
}

/**
 * Fast Buffer-level top-level `"type"` extractor at brace depth 1.
 * Returns:
 * - `string` when top-level `"type"` is deterministically known (`""` if absent or non-string),
 * - `null` when the line does not begin with a JSON object `{`,
 * - `undefined` when scanning hit `maxPrefixBytes` or escapes (caller should fall back to bounded JSON.parse).
 */
export function extractTopLevelEventType(buf, start = 0, end = buf.length, maxPrefixBytes = TYPE_PREFIX_SCAN_BYTES) {
  let i = skipWs(buf, start, end);
  if (i >= end || buf[i] !== 0x7b) return null;
  const limit = Math.min(end, i + maxPrefixBytes);
  i = skipWs(buf, i + 1, limit);
  if (i >= limit) return undefined;
  if (buf[i] === 0x7d) return '';

  while (i < limit) {
    if (buf[i] !== 0x22) return undefined;
    const keyStart = i + 1;
    let keyEnd = keyStart;
    while (keyEnd < limit) {
      const b = buf[keyEnd];
      if (b === 0x5c || b >= 0x80) return undefined;
      if (b === 0x22) break;
      keyEnd += 1;
    }
    if (keyEnd >= limit) return undefined;

    const isTypeKey = (keyEnd - keyStart) === 4
      && buf[keyStart] === 0x74 // t
      && buf[keyStart + 1] === 0x79 // y
      && buf[keyStart + 2] === 0x70 // p
      && buf[keyStart + 3] === 0x65; // e

    i = skipWs(buf, keyEnd + 1, limit);
    if (i >= limit || buf[i] !== 0x3a) return undefined;
    i = skipWs(buf, i + 1, limit);
    if (i >= limit) return undefined;

    if (isTypeKey) {
      if (buf[i] !== 0x22) return '';
      const valStart = i + 1;
      let valEnd = valStart;
      while (valEnd < limit) {
        const b = buf[valEnd];
        if (b === 0x5c || b >= 0x80) return undefined;
        if (b === 0x22) return buf.toString('ascii', valStart, valEnd);
        valEnd += 1;
      }
      return undefined;
    }

    i = skipJsonValue(buf, i, limit);
    if (i < 0) return undefined;
    i = skipWs(buf, i, limit);
    if (i >= limit) return undefined;
    if (buf[i] === 0x7d) return '';
    if (buf[i] !== 0x2c) return undefined;
    i = skipWs(buf, i + 1, limit);
  }
  return undefined;
}

export function compactHistoryEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.checkpoint === true) return null;
  if (String(ev.agentId || ev.agent_id || '').trim()) return null;
  const etype = String(ev.type || '');
  if (!HISTORY_RELEVANT_EVENT_TYPES.has(etype)) return null;
  if (HISTORY_ACTIVE_SIGNAL_TYPES.has(etype) || HISTORY_BOUNDARY_EVENT_TYPES.has(etype)) {
    return { type: etype };
  }
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const base = { type: etype, id: ev.id, timestamp: ev.timestamp, ts: ev.ts };

  if (etype === 'user.message') {
    return {
      ...base,
      data: {
        content: data.content,
        text: data.text,
        transformedContent: data.transformedContent,
        delivery: data.delivery,
        interactionId: data.interactionId,
        messageId: data.messageId,
        isAutopilotContinuation: data.isAutopilotContinuation,
        source: data.source,
      },
    };
  }
  if (etype === 'assistant.message') {
    const toolRequests = Array.isArray(data.toolRequests)
      ? data.toolRequests.map((req) => ({ name: req?.name, toolName: req?.toolName }))
      : undefined;
    return {
      ...base,
      data: {
        content: data.content,
        text: data.text,
        messageId: data.messageId,
        ...(toolRequests ? { toolRequests } : {}),
      },
    };
  }
  if (etype === 'session.task_complete') {
    return {
      ...base,
      data: {
        summary: data.summary,
        outcome: data.outcome,
        success: data.success,
      },
    };
  }
  if (etype === 'tool.execution_start') {
    const toolName = String(data.toolName || '');
    const tArgs = data.arguments && typeof data.arguments === 'object' ? data.arguments : null;
    const compactArgs = (toolName === 'ask_user' || toolName === 'exit_plan_mode') && tArgs
      ? { message: tArgs.message, question: tArgs.question, summary: tArgs.summary }
      : undefined;
    return {
      ...base,
      data: {
        toolName: data.toolName,
        name: data.name,
        toolCallId: data.toolCallId,
        ...(compactArgs ? { arguments: compactArgs } : {}),
      },
    };
  }
  return null;
}

export function parseFilteredLineBuffer(buf, start = 0, end = buf.length, maxSingleLineBytes = DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES) {
  let s = start;
  let e = end;
  while (s < e && isJsonWs(buf[s])) s += 1;
  while (e > s && isJsonWs(buf[e - 1])) e -= 1;
  if (s >= e || (e - s) > maxSingleLineBytes) return null;

  const fastType = extractTopLevelEventType(buf, s, e);
  if (fastType === null) return null;
  if (typeof fastType === 'string') {
    if (!HISTORY_RELEVANT_EVENT_TYPES.has(fastType)) return null;
    if (HISTORY_ACTIVE_SIGNAL_TYPES.has(fastType) || HISTORY_BOUNDARY_EVENT_TYPES.has(fastType)) {
      if (buf[e - 1] === 0x7d) {
        const slice = buf.subarray(s, e);
        if (slice.indexOf(NEEDLE_AGENT_ID) === -1
          && slice.indexOf(NEEDLE_AGENT_ID_SNAKE) === -1
          && slice.indexOf(NEEDLE_CHECKPOINT) === -1) {
          return { type: fastType };
        }
      }
    }
  }

  let ev;
  try {
    ev = JSON.parse(buf.toString('utf8', s, e));
  } catch {
    return null;
  }
  return compactHistoryEvent(ev);
}

export function pushCoalescedEvent(list, ev) {
  if (!ev) return;
  if (HISTORY_ACTIVE_SIGNAL_TYPES.has(ev.type)
    && list.length > 0
    && HISTORY_ACTIVE_SIGNAL_TYPES.has(list[list.length - 1].type)) {
    return;
  }
  list.push(ev);
}

export function isVisibleMessageCandidate(ev) {
  if (!ev) return false;
  if (ev.type === 'user.message' || ev.type === 'session.task_complete') return true;
  if (ev.type === 'assistant.message') return !hasCopilotWorkToolRequests(ev.data?.toolRequests);
  if (ev.type === 'tool.execution_start') {
    const tName = String(ev.data?.toolName || '');
    return tName === 'ask_user' || tName === 'exit_plan_mode';
  }
  return false;
}

function normalizeForDedup(s) {
  return s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function createHistoryParserState({ maxMessageChars = DEFAULT_HISTORY_MAX_MESSAGE_CHARS } = {}) {
  return {
    maxMessageChars: Math.max(1, Math.floor(Number(maxMessageChars) || DEFAULT_HISTORY_MAX_MESSAGE_CHARS)),
    out: [],
    turnStart: 0,
    hasReply: false,
    turnEnded: false,
    transition: null,
    plainReplies: [],
    syntheticToolRows: new Set(),
    trimmedCount: 0,
  };
}

export function cloneHistoryParserState(state) {
  const rowMap = new Map();
  const out = state.out.map((row) => {
    const copy = { ...row };
    rowMap.set(row, copy);
    return copy;
  });
  const plainReplies = [];
  for (const item of state.plainReplies) {
    const mapped = rowMap.get(item.row);
    if (mapped) plainReplies.push({ row: mapped, entry: [...item.entry] });
  }
  const syntheticToolRows = new Set();
  for (const row of state.syntheticToolRows) {
    const mapped = rowMap.get(row);
    if (mapped) syntheticToolRows.add(mapped);
  }
  return {
    maxMessageChars: state.maxMessageChars,
    out,
    turnStart: state.turnStart,
    hasReply: state.hasReply,
    turnEnded: state.turnEnded,
    transition: state.transition ? [...state.transition] : null,
    plainReplies,
    syntheticToolRows,
    trimmedCount: state.trimmedCount || 0,
  };
}

export function serializeHistoryParserState(state) {
  const indexByRow = new Map();
  const out = state.out.map((row, idx) => {
    indexByRow.set(row, idx);
    return { ...row };
  });
  const plainReplies = [];
  for (const item of state.plainReplies) {
    const index = indexByRow.get(item.row);
    if (index !== undefined) plainReplies.push({ index, entry: [...item.entry] });
  }
  const syntheticToolRowIndices = [];
  for (const row of state.syntheticToolRows) {
    const index = indexByRow.get(row);
    if (index !== undefined) syntheticToolRowIndices.push(index);
  }
  return {
    maxMessageChars: state.maxMessageChars,
    out,
    turnStart: state.turnStart,
    hasReply: state.hasReply,
    turnEnded: state.turnEnded,
    transition: state.transition ? [...state.transition] : null,
    plainReplies,
    syntheticToolRowIndices,
    trimmedCount: state.trimmedCount || 0,
  };
}

export function deserializeHistoryParserState(snapshot) {
  const state = createHistoryParserState({ maxMessageChars: snapshot?.maxMessageChars });
  if (!snapshot || !Array.isArray(snapshot.out)) return state;
  state.out = snapshot.out.map((row) => ({ ...row }));
  state.turnStart = Math.max(0, Math.min(state.out.length, Number(snapshot.turnStart) || 0));
  state.hasReply = Boolean(snapshot.hasReply);
  state.turnEnded = Boolean(snapshot.turnEnded);
  state.transition = Array.isArray(snapshot.transition) ? [...snapshot.transition] : null;
  state.trimmedCount = Math.max(0, Number(snapshot.trimmedCount) || 0);
  if (Array.isArray(snapshot.plainReplies)) {
    for (const item of snapshot.plainReplies) {
      const row = state.out[item?.index];
      if (row && Array.isArray(item.entry)) {
        state.plainReplies.push({ row, entry: [...item.entry] });
      }
    }
  }
  if (Array.isArray(snapshot.syntheticToolRowIndices)) {
    for (const idx of snapshot.syntheticToolRowIndices) {
      const row = state.out[idx];
      if (row) state.syntheticToolRows.add(row);
    }
  }
  return state;
}

export function pruneHistoryParserState(state, keepMessages = 200) {
  const retain = Math.max(60, Math.floor(Number(keepMessages) || 200));
  if (state.out.length <= retain * 2) return;
  let safeCutoff = state.turnStart;
  for (const item of state.plainReplies) {
    const idx = state.out.indexOf(item.row);
    if (idx >= 0 && idx < safeCutoff) safeCutoff = idx;
  }
  const desiredCutoff = state.out.length - retain;
  const cutoff = Math.min(safeCutoff, desiredCutoff);
  if (cutoff <= 0) return;
  const removed = state.out.splice(0, cutoff);
  for (const row of removed) state.syntheticToolRows.delete(row);
  state.turnStart = Math.max(0, state.turnStart - cutoff);
  state.trimmedCount += cutoff;
}

function pushAssistant(state, sanitized, id, ts, { isTaskCompleteSummary = false, isSyntheticToolRow = false } = {}) {
  const maxMessageChars = state.maxMessageChars;
  const content = sanitized.slice(0, maxMessageChars).trim();
  if (!content) return;
  const contentTruncated = sanitized.length > maxMessageChars;
  state.hasReply = true;
  const normContent = normalizeForDedup(content);
  const prev = state.out.length > state.turnStart ? state.out[state.out.length - 1] : null;
  if (prev?.role === 'assistant') {
    const normPrev = normalizeForDedup(prev.content);
    if (normPrev === normContent) return;
    if (isTaskCompleteSummary) {
      // Avoid a second bubble when the summary repeats or complements the visible reply
      // (mirrors runner.mjs finalizeCopilotText so history sync matches Hub turn.done).
      const turnJoined = state.out.slice(state.turnStart).filter((row) => row.role === 'assistant')
        .map((row) => normalizeForDedup(row.content)).join('\n\n');
      if (turnJoined.includes(normContent)) return;
      if (!state.syntheticToolRows.has(prev)) {
        if (normContent.includes(normPrev) && (normPrev.length >= 16 || normContent.startsWith(normPrev))) {
          prev.content = content;
          if (contentTruncated) prev.contentTruncated = true;
          else delete prev.contentTruncated;
          return;
        }
        const combined = `${prev.content}\n\n${content}`;
        prev.content = combined.slice(0, maxMessageChars).trim();
        if (contentTruncated || combined.length > maxMessageChars) prev.contentTruncated = true;
        return;
      }
    }
  }
  const row = {
    messageId: String(id || `a_${state.trimmedCount + state.out.length}`),
    role: 'assistant',
    content,
    createdAt: ts,
    ...(contentTruncated ? { contentTruncated } : {}),
  };
  if (isSyntheticToolRow) state.syntheticToolRows.add(row);
  state.out.push(row);
  return row;
}

function archivePlainReplies(state) {
  if (!state.plainReplies.length) return;
  // A work request can arrive in a separate, empty assistant message.
  for (const { row } of state.plainReplies) {
    const index = state.out.indexOf(row);
    if (index >= 0) {
      state.out.splice(index, 1);
      if (index < state.turnStart) state.turnStart -= 1;
    }
  }
  state.transition = state.plainReplies.at(-1).entry;
  state.plainReplies = [];
  state.hasReply = state.out.slice(state.turnStart).some((row) => row.role === 'assistant');
}

function finishTurn(state) {
  if (state.transition && !state.hasReply) pushAssistant(state, ...state.transition);
  state.transition = null;
  state.plainReplies = [];
  state.hasReply = false;
}

export function applyHistoryEvent(state, ev) {
  if (!ev || typeof ev !== 'object' || ev.checkpoint === true) return;
  // Strictly isolate subagent output from main conversation transcript
  if (String(ev.agentId || ev.agent_id || '').trim()) return;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const etype = String(ev.type || '');
  const ts = String(ev.timestamp || ev.ts || '');
  const maxMessageChars = state.maxMessageChars;
  const cleanAssistant = (text) => sanitizeRelayText(text || '', maxMessageChars + 1);
  if (etype !== 'user.message' && ACTIVE_TURN_EVENT_TYPES.has(etype)) state.turnEnded = false;

  if (etype === 'user.message') {
    // Copilot CLI Autopilot injects empty internal continuation user.message events
    // mid-turn; never let them split turnStart or prematurely close the active turn.
    if (data.isAutopilotContinuation === true || String(data.source || '').trim().toLowerCase() === 'autopilot') {
      return;
    }
    const authored = String(data.content ?? data.text ?? '');
    const extension = typeof data.transformedContent === 'string' && data.transformedContent.startsWith(authored)
      ? data.transformedContent.slice(authored.length) : '';
    const separateScope = /^(?:\r\n?|\n){2}\[Host /.test(extension) && !stripHostTaskContexts(extension);
    const display = separateScope ? authored : stripHostTaskContexts(authored);
    const sanitized = sanitizeRelayText(stripSystemInjections(display), maxMessageChars + 1);
    const content = sanitized.slice(0, maxMessageChars).trimEnd();
    if (!content) return;
    // Immediate steering can log a user message without ending the active turn.
    if (state.turnEnded || (!state.transition && !state.plainReplies.length)) finishTurn(state);
    state.turnStart = state.out.length;
    state.turnEnded = false;
    state.out.push({
      messageId: String(ev.id || data.messageId || `u_${state.trimmedCount + state.out.length}`),
      role: 'user',
      content,
      ...(sanitized.length > maxMessageChars ? { contentTruncated: true } : {}),
      ...(['idle', 'steering'].includes(data.delivery) ? { delivery: data.delivery } : {}),
      ...(typeof data.interactionId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(data.interactionId)
        ? { interactionId: data.interactionId } : {}),
      hostTaskContextChecked: true,
      createdAt: ts,
    });
  } else if (etype === 'assistant.message') {
    const content = cleanAssistant(data.content || data.text);
    const id = ev.id || data.messageId;
    if (hasCopilotWorkToolRequests(data.toolRequests)) {
      archivePlainReplies(state);
      if (content.slice(0, maxMessageChars).trim()) state.transition = [content, id, ts];
    } else {
      const row = pushAssistant(state, content, id, ts);
      if (row) state.plainReplies.push({ row, entry: [content, row.messageId, ts] });
    }
  } else if (etype === 'session.task_complete') {
    // Autopilot mode delivers final replies via `session.task_complete.summary`
    const outcome = String(data.outcome || '').trim().toLowerCase();
    state.turnEnded = outcome !== 'continue' && (data.success !== false || outcome === 'blocked');
    if (state.turnEnded) {
      state.plainReplies = [];
      pushAssistant(state, cleanAssistant(data.summary), ev.id || `tc_${state.trimmedCount + state.out.length}`, ts, { isTaskCompleteSummary: true });
    }
  } else if (etype === 'tool.execution_start') {
    if (hasCopilotWorkToolRequests([data])) archivePlainReplies(state);
    const tName = String(data.toolName || '');
    const tArgs = data.arguments && typeof data.arguments === 'object' ? data.arguments : {};
    if (tName === 'ask_user' && (tArgs.message || tArgs.question)) {
      pushAssistant(state, cleanAssistant(`❓ ${tArgs.message || tArgs.question}`), ev.id || data.toolCallId, ts, { isSyntheticToolRow: true });
    } else if (tName === 'exit_plan_mode' && tArgs.summary) {
      pushAssistant(state, cleanAssistant(`📋 **执行计划**\n\n${tArgs.summary}`), ev.id || data.toolCallId, ts, { isSyntheticToolRow: true });
    }
  } else if (HISTORY_BOUNDARY_EVENT_TYPES.has(etype)) {
    // assistant.turn_end only ends a model round; more work can follow.
    state.turnEnded = true;
  }
}

export function boundHistoryMessages(messages, limit = 40, maxTotalChars = DEFAULT_HISTORY_MAX_TOTAL_CHARS) {
  const safeLimit = Math.max(1, Math.floor(Number(limit) || 40));
  const safeMaxChars = Math.max(1, Math.floor(Number(maxTotalChars) || DEFAULT_HISTORY_MAX_TOTAL_CHARS));
  const sliced = messages.slice(-safeLimit);
  // Keep total Web PubSub payload comfortably under Azure's 1 MB frame limit
  const bounded = [];
  let total = 0;
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const len = sliced[i].content.length + 160;
    if (total + len > safeMaxChars && bounded.length > 0) break;
    total += len;
    bounded.push({ ...sliced[i] });
  }
  return bounded.reverse();
}

export function finalizeHistoryMessages(state, {
  limit = 40,
  maxTotalChars = DEFAULT_HISTORY_MAX_TOTAL_CHARS,
  trailingEvent = null,
} = {}) {
  const copy = cloneHistoryParserState(state);
  if (trailingEvent) applyHistoryEvent(copy, trailingEvent);
  if (copy.turnEnded) finishTurn(copy);
  return boundHistoryMessages(copy.out, limit, maxTotalChars);
}

export function hasSafeEarlyStop(chunksEventsReversed, trailingEvent, { limit, maxMessageChars, maxTotalChars }) {
  const state = createHistoryParserState({ maxMessageChars });
  for (let i = chunksEventsReversed.length - 1; i >= 0; i -= 1) {
    for (const ev of chunksEventsReversed[i]) applyHistoryEvent(state, ev);
  }
  if (trailingEvent) applyHistoryEvent(state, trailingEvent);
  if (state.turnEnded) finishTurn(state);
  const out = state.out;
  if (out.length < limit + 4) {
    let total = 0;
    let firstKeptIdx = out.length;
    for (let i = out.length - 1; i >= 0 && (out.length - i) <= limit; i -= 1) {
      const len = out[i].content.length + 160;
      if (total + len > maxTotalChars && firstKeptIdx < out.length) {
        return out.slice(0, firstKeptIdx).some((m) => m.role === 'user');
      }
      total += len;
      firstKeptIdx = i;
    }
    return false;
  }
  const cutoff = out.length - limit;
  for (let i = 0; i <= cutoff; i += 1) {
    if (out[i].role === 'user') return true;
  }
  return false;
}
