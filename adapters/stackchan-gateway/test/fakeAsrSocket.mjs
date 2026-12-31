import { EventEmitter } from 'node:events';

export function createFakeWebSocketClass({ json = false } = {}) {
  const instances = [];
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url, opts = {}) {
      super();
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      instances.push(this);
    }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open', {});
    }
    receiveText(data) { this.emit('message', { data }); }
    receiveJson(obj) { this.receiveText(JSON.stringify(obj)); }
    fail(message = 'socket boom') { this.emit('error', { message }); }
    send(data) { this.sent.push(json ? JSON.parse(data) : data); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', {});
    }
  }
  return { FakeWebSocket, instances };
}

export const createFakeVolcWebSocketClass = () => createFakeWebSocketClass({ json: true });
export const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));
