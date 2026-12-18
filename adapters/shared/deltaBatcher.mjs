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
 * Uses leading + trailing coalescing by default: the first chunk after an idle window
 * flushes synchronously for minimal TTFT, while bursts within `intervalMs` coalesce.
 */
export class DeltaBatcher {
  constructor(onFlush, { intervalMs = 120, maxChars = 240, leading = true, now = () => Date.now() } = {}) {
    this.onFlush = onFlush;
    this.intervalMs = Math.max(0, Number(intervalMs) || 0);
    this.maxChars = Math.max(1, Number(maxChars) || 240);
    this.leading = leading !== false;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.buffer = '';
    this.timer = null;
    this.lastFlushAt = -Infinity;
  }

  push(chunk) {
    if (!chunk) return;
    const text = String(chunk);
    const now = this._now();
    if (this.leading && !this.timer && !this.buffer && (now - this.lastFlushAt >= this.intervalMs)) {
      this.lastFlushAt = now;
      this.onFlush(text);
      return;
    }
    this.buffer += text;
    if (this.buffer.length >= this.maxChars) {
      this.flush();
      return;
    }
    if (!this.timer) {
      const elapsed = now - this.lastFlushAt;
      const delay = this.leading && Number.isFinite(elapsed)
        ? Math.max(1, this.intervalMs - Math.max(0, elapsed))
        : this.intervalMs;
      this.timer = setTimeout(() => this.flush(), delay);
    }
  }

  flush() {
    const text = this.buffer;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = '';
    if (text) {
      this.lastFlushAt = this._now();
      this.onFlush(text);
    }
  }

  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = '';
    this.lastFlushAt = -Infinity;
  }

  dispose() {
    this.flush();
  }
}
