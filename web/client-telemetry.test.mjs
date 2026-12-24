import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const scriptPath = path.resolve(import.meta.dirname, 'client-telemetry.js');
const scriptSource = fs.readFileSync(scriptPath, 'utf8');

function loadModule(sandboxExtras = {}) {
  const sandbox = {
    Date,
    Math,
    Object,
    Array,
    Set,
    Number,
    String,
    Boolean,
    JSON,
    Promise,
    ...sandboxExtras,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptSource, sandbox, { filename: 'web/client-telemetry.js' });
  return sandbox.HubClientTelemetry;
}

test('allowlist accepts all 10 UX/health event types and rejects unknown types', () => {
  const { ALLOWED_EVENT_TYPES, sanitizeTelemetryEvent } = loadModule();
  assert.equal(ALLOWED_EVENT_TYPES.length, 10);
  for (const type of ALLOWED_EVENT_TYPES) {
    const ev = sanitizeTelemetryEvent(type, { sessionId: 'sess-1' }, 1700000000000);
    assert.equal(ev?.type, type);
    assert.equal(ev?.sessionId, 'sess-1');
    assert.equal(ev?.recordedAt, '2023-11-14T22:13:20.000Z');
  }
  assert.equal(sanitizeTelemetryEvent('prompt.raw_text', { prompt: 'hello' }), null);
  assert.equal(sanitizeTelemetryEvent('', {}), null);
  assert.equal(sanitizeTelemetryEvent(null, {}), null);
});

test('sanitization strips prompts, secrets, nested payloads, and redacts sensitive tokens', () => {
  const { sanitizeTelemetryEvent } = loadModule();

  const stopEv = sanitizeTelemetryEvent('turn.stop_clicked', {
    turnId: 'turn-1',
    sessionId: 'sess-1',
    hostId: 'host-1',
    model: 'gpt-5',
    adapterType: 'copilot-cli',
    storageMode: 'cloud',
    elapsedMs: 1234.6,
    hadFirstToken: true,
    prompt: 'super secret user prompt',
    content: 'assistant reply body',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl',
    nested: { a: 1 },
    message: 'should be dropped for non-error events',
  }, 1700000000000);

  assert.deepEqual(JSON.parse(JSON.stringify(stopEv)), {
    type: 'turn.stop_clicked',
    recordedAt: '2023-11-14T22:13:20.000Z',
    turnId: 'turn-1',
    sessionId: 'sess-1',
    hostId: 'host-1',
    model: 'gpt-5',
    adapterType: 'copilot-cli',
    storageMode: 'cloud',
    meta: {
      elapsedMs: 1235,
      hadFirstToken: true,
    },
  });

  const errEv = sanitizeTelemetryEvent('client.error', {
    kind: 'error',
    message: 'Failed fetch https://example.com?token=secret123 Bearer abcdef123456 ghp_1234567890abcdef ' + 'x'.repeat(200),
    viewportWidth: 390,
    isStandalonePwa: true,
  }, 1700000000000);

  assert.equal(errEv.meta.viewportWidth, 390);
  assert.equal(errEv.meta.isStandalonePwa, true);
  assert.ok(errEv.meta.message.length <= 120);
  assert.ok(!errEv.meta.message.includes('secret123'));
  assert.ok(!errEv.meta.message.includes('abcdef123456'));
  assert.ok(!errEv.meta.message.includes('ghp_1234567890abcdef'));
  assert.ok(errEv.meta.message.includes('[redacted]'));
});

test('batching flushes on maxBatchSize and interval timer with keepalive POST', async () => {
  const { createClientTelemetry } = loadModule();
  const calls = [];
  let intervalCb = null;
  let cleared = 0;

  const telemetry = createClientTelemetry({
    maxBatchSize: 2,
    flushIntervalMs: 15000,
    now: () => 1700000000000,
    setIntervalImpl: (cb) => {
      intervalCb = cb;
      return 42;
    },
    clearIntervalImpl: () => {
      cleared += 1;
      intervalCb = null;
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    },
  });

  assert.equal(telemetry.record('reply.copied', { sessionId: 's1' }), true);
  assert.equal(telemetry.pendingCount(), 1);
  assert.equal(calls.length, 0);
  assert.equal(typeof intervalCb, 'function');

  // Second event hits maxBatchSize=2 and triggers flush
  assert.equal(telemetry.record('model.switched', { fromModel: 'a', toModel: 'b' }), true);
  await Promise.resolve();
  assert.equal(telemetry.pendingCount(), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/telemetry/events');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.keepalive, true);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.events.length, 2);
  assert.equal(body.events[0].type, 'reply.copied');
  assert.equal(body.events[1].type, 'model.switched');
  assert.ok(cleared >= 1);

  // Interval flush when queue has 1 event
  telemetry.record('ws.reconnected', { wasDegraded: false });
  assert.equal(telemetry.pendingCount(), 1);
  intervalCb();
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(telemetry.pendingCount(), 0);

  // Empty flush is a no-op
  assert.equal(await telemetry.flush(), false);
  assert.equal(calls.length, 2);
  telemetry.destroy();
});

test('flush silently handles 401, 404, and network errors without throwing', async () => {
  const { createClientTelemetry } = loadModule();

  for (const fetchImpl of [
    async () => ({ ok: false, status: 404 }),
    async () => ({ ok: false, status: 401 }),
    async () => { throw new TypeError('Failed to fetch'); },
  ]) {
    const t = createClientTelemetry({
      fetchImpl,
      setIntervalImpl: () => 1,
      clearIntervalImpl: () => {},
    });
    t.record('ws.fallback_polling', { wasDegraded: true });
    const ok = await t.flush();
    assert.equal(ok, false);
    assert.equal(t.pendingCount(), 0);
    t.destroy();
  }
});

test('unload flush uses sendBeacon without calling fetch', async () => {
  const { createClientTelemetry } = loadModule();
  let fetchCalls = 0;
  const beacons = [];
  const t = createClientTelemetry({
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: true, status: 204 };
    },
    sendBeaconImpl: (url, payload) => {
      beacons.push({ url, payload });
      return true;
    },
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
  });
  t.record('reply.copied', { sessionId: 's-beacon' });
  const ok = await t.flush({ useBeacon: true });
  assert.equal(ok, true);
  assert.equal(fetchCalls, 0);
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, '/api/telemetry/events');
  const parsed = JSON.parse(beacons[0].payload);
  assert.equal(parsed.events[0].type, 'reply.copied');
  t.destroy();
});

test('persistPending hands off queued events across pagehide via sessionStorage', async () => {
  const { createClientTelemetry } = loadModule();
  const store = new Map();
  const storageImpl = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const t1 = createClientTelemetry({
    storageImpl,
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
  });
  t1.record('turn.stop_clicked', { sessionId: 's-persist', elapsedMs: 500 });
  assert.equal(t1.persistPending(), true);
  assert.equal(t1.pendingCount(), 0);
  t1.destroy();

  const calls = [];
  const t2 = createClientTelemetry({
    storageImpl,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    },
    setIntervalImpl: () => 2,
    clearIntervalImpl: () => {},
  });
  assert.equal(t2.pendingCount(), 1);
  assert.equal(await t2.flush(), true);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).events[0].type, 'turn.stop_clicked');
  t2.destroy();
});
