import { createHash } from 'node:crypto';
import { MAX_TOOL_EXECUTIONS, safeToolErrorKind, safeToolIdentifier, summarizeToolExecutions } from './tool-telemetry.mjs';

const TRACE_LIMIT = 80;
const RAW_TRACE_ID_MAX = 256;
const MAX_TRACE_ID_INPUT = 65536;
export const TOOL_TRACE_ID_LIMIT = MAX_TOOL_EXECUTIONS;

function normalizeTraceId(id) {
  if (typeof id !== 'string') return '';
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > MAX_TRACE_ID_INPUT) return '';
  if (trimmed.length <= RAW_TRACE_ID_MAX) return trimmed;
  return `sha256:${createHash('sha256').update(trimmed).digest('hex')}`;
}

function eventTime(value) {
  const at = typeof value === 'string' && value ? Date.parse(value) : value;
  return Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000 ? at : null;
}

export class ToolTrace {
  #calls = new Map();
  #count = 0;
  #revision = 0;
  #incomplete = false;
  #pending = 0;

  record(event) {
    if (event?.phase !== 'start' && event?.phase !== 'finish') return;
    const { phase, success } = event;
    const id = normalizeTraceId(event.id);
    const name = safeToolIdentifier(event.name);
    let row = id ? this.#calls.get(id) : undefined;
    if (!row && (!id || this.#calls.size >= TOOL_TRACE_ID_LIMIT)) {
      if ((name !== 'report_intent' || success === false) && !this.#incomplete) {
        this.#incomplete = true;
        this.#revision++;
      }
      return;
    }
    if (!row) {
      row = { name: '', start: null, end: null, status: '', errorKind: '', ordinal: 0, revision: 0 };
      this.#calls.set(id, row);
    }
    const at = eventTime(event.at);
    const status = phase === 'finish'
      ? success === false ? 'failed' : success === true ? 'success' : 'finished'
      : '';
    const next = {
      ...row,
      name: row.name || name,
      start: phase === 'start' ? row.start ?? at : row.start,
      end: phase === 'finish' ? row.end ?? at : row.end,
      status: row.status && row.status !== 'finished' ? row.status : status || row.status,
      errorKind: row.errorKind || (status === 'failed' ? safeToolErrorKind(event.errorKind) : ''),
    };
    if (!row.ordinal && next.name === 'report_intent' && next.status !== 'failed') {
      if (row.status && !row.name) {
        this.#pending--;
        this.#revision++;
      }
      this.#calls.set(id, next);
      return;
    }
    if (row.ordinal && next.name === row.name && next.start === row.start
      && next.end === row.end && next.status === row.status && next.errorKind === row.errorKind) return;
    if (!row.ordinal && phase === 'finish' && !next.name) {
      if (!row.status) {
        this.#pending++;
        this.#revision++;
      }
      this.#calls.set(id, next);
      return;
    }
    if (!row.ordinal && row.status) this.#pending--;
    next.ordinal ||= ++this.#count;
    next.revision = ++this.#revision;
    this.#calls.set(id, next);
    if (next.ordinal > this.#count - TRACE_LIMIT) return this.#step(next);
  }

  #step({ name, start, end, status, errorKind, ordinal, revision }) {
    return {
      label: name || '工具',
      ordinal,
      revision,
      at: start ?? end,
      status: status || 'running',
      ...(status === 'failed' ? { errorKind: errorKind || 'tool_error' } : {}),
      ...(start !== null && end !== null && end >= start ? { durationMs: end - start } : {}),
    };
  }

  summary() {
    return { traceRevision: this.#revision, totalCount: this.#count,
      traceIncomplete: this.#incomplete || this.#pending > 0 };
  }

  telemetry() {
    return summarizeToolExecutions(Array.from(this.#calls.values()).filter(({ ordinal }) => ordinal));
  }

  snapshot() {
    return {
      ...this.summary(),
      tools: Array.from(this.#calls.values()).filter(({ ordinal }) => ordinal > Math.max(0, this.#count - TRACE_LIMIT))
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((row) => this.#step(row)),
    };
  }
}
