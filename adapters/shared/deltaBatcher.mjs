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
