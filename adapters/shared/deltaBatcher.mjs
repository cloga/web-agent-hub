export function boundArchivedText(text, limit = 4000) {
  const clean = text.trim();
  if (clean.length <= limit) return clean;
  let end = limit - 1;
  let opening = null;
  for (const run of clean.matchAll(/`+/g)) {
    if (run.index >= end) break;
    if (run.index + run[0].length > end) {
      end = opening?.index ?? run.index;
      break;
    }
    if (!opening) opening = run;
    else if (opening[0].length === run[0].length) opening = null;
  }
  if (opening) end = opening.index;
  if (/[\uD800-\uDBFF]$/.test(clean.slice(0, end))) end--;
  return `${clean.slice(0, end).trimEnd()}…`;
}

/**
 * Coalesces rapid token deltas to keep Azure Web PubSub Free Tier message usage low.
 */
export class DeltaBatcher {
  constructor(onFlush, { intervalMs = 120, maxChars = 240 } = {}) {
    this.onFlush = onFlush;
    this.intervalMs = intervalMs;
    this.maxChars = maxChars;
    this.buffer = '';
    this.timer = null;
  }

  push(chunk) {
    if (!chunk) return;
    this.buffer += String(chunk);
    if (this.buffer.length >= this.maxChars) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  flush() {
    const text = this.buffer;
    this.clear();
    if (text) this.onFlush(text);
  }

  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = '';
  }

  dispose() {
    this.flush();
  }
}
