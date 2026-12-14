const TRACE_LIMIT = 80;
export const TOOL_TRACE_ID_LIMIT = 4096;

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
    const { id, phase, success } = event;
    const name = typeof event.name === 'string' && /^[\w.:-]{1,80}$/.test(event.name) ? event.name : '';
    let row = this.#calls.get(id);
    if (!row && (typeof id !== 'string' || !id.trim() || id.length > 256 || this.#calls.size >= TOOL_TRACE_ID_LIMIT)) {
      if (name !== 'report_intent' && !this.#incomplete) {
        this.#incomplete = true;
        this.#revision++;
      }
      return;
    }
    if (!row) {
      row = { name: '', start: null, end: null, status: '', ordinal: 0, revision: 0 };
      this.#calls.set(id, row);
    }
    if (!row.ordinal && (row.name === 'report_intent' || name === 'report_intent')) {
      if (row.status) {
        this.#pending--;
        this.#revision++;
        row.status = '';
      }
      row.name = 'report_intent';
      return;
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
    };
    if (row.ordinal && next.name === row.name && next.start === row.start
      && next.end === row.end && next.status === row.status) return;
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

  #step({ name, start, end, status, ordinal, revision }) {
    return {
      label: name || '工具',
      ordinal,
      revision,
      at: start ?? end,
      status: status || 'running',
      ...(start !== null && end !== null && end >= start ? { durationMs: end - start } : {}),
    };
  }

  summary() {
    return { traceRevision: this.#revision, totalCount: this.#count,
      traceIncomplete: this.#incomplete || this.#pending > 0 };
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
