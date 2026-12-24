import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { createHttp1Fetch, http1Fetch } from '../../shared/http1Fetch.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { createWorkerMemoryWatchdog } from '../src/memoryWatchdog.mjs';
import { CopilotWorkerSupervisor } from '../src/supervisor.mjs';

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('http1Fetch: performs HTTP/1.1 POST JSON, gzip decode, and AbortSignal cancellation', async () => {
  let received = null;
  const { baseUrl, close } = await startServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      return;
    }
    if (req.url === '/gzip') {
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, compressed: true })));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(payload);
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received = {
        httpVersion: req.httpVersion,
        method: req.method,
        token: req.headers['x-hub-host-token'],
        body: Buffer.concat(chunks).toString('utf8'),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echo: JSON.parse(received.body) }));
    });
  });

  try {
    const fetch1 = createHttp1Fetch();
    const headers = new Headers({ 'X-Hub-Host-Token': 'secret-1', 'Content-Type': 'application/json' });
    const postRes = await fetch1(`${baseUrl}/echo`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(postRes.ok, true);
    assert.equal(postRes.status, 200);
    assert.deepEqual(await postRes.json(), { echo: { hello: 'world' } });
    assert.equal(received.httpVersion, '1.1');
    assert.equal(received.token, 'secret-1');

    const gzipRes = await fetch1(`${baseUrl}/gzip`);
    assert.deepEqual(await gzipRes.json(), { ok: true, compressed: true });

    // ReadableStream body supports async iteration and cancel() (required by adoPr.mjs readJson)
    const streamRes = await fetch1(`${baseUrl}/gzip`);
    assert.ok(streamRes.body && typeof streamRes.body.cancel === 'function');
    const bodyChunks = [];
    for await (const chunk of streamRes.body) bodyChunks.push(Buffer.from(chunk));
    assert.deepEqual(JSON.parse(Buffer.concat(bodyChunks).toString('utf8')), { ok: true, compressed: true });

    const cancelRes = await fetch1(`${baseUrl}/gzip`);
    await cancelRes.body.cancel();

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(() => fetch1(`${baseUrl}/gzip`, { signal: preAborted.signal }), { name: 'AbortError' });

    const inflight = new AbortController();
    setTimeout(() => inflight.abort(), 40);
    await assert.rejects(() => fetch1(`${baseUrl}/slow`, { signal: inflight.signal }), { name: 'AbortError' });
  } finally {
    await close();
  }
});

test('http1Fetch: handles manual, error, and cross-origin follow redirects while stripping sensitive headers', async () => {
  let targetHeaders = null;
  const target = await startServer((req, res) => {
    targetHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('reached');
  });
  const source = await startServer((req, res) => {
    res.writeHead(302, { Location: `${target.baseUrl}/final` });
    res.end();
  });

  try {
    const fetch1 = createHttp1Fetch();

    const manualRes = await fetch1(`${source.baseUrl}/start`, { redirect: 'manual' });
    assert.equal(manualRes.status, 302);
    assert.equal(manualRes.headers.get('location'), `${target.baseUrl}/final`);

    await assert.rejects(() => fetch1(`${source.baseUrl}/start`, { redirect: 'error' }), TypeError);

    const followed = await fetch1(`${source.baseUrl}/start`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer top-secret',
        'X-Hub-Host-Token': 'host-secret',
        'X-Custom-Safe': 'keep-me',
      },
      body: 'payload',
    });
    assert.equal(followed.status, 200);
    assert.equal(followed.redirected, true);
    assert.equal(await followed.text(), 'reached');
    assert.equal(targetHeaders.authorization, undefined);
    assert.equal(targetHeaders['x-hub-host-token'], undefined);
    assert.equal(targetHeaders['x-custom-safe'], 'keep-me');
  } finally {
    await source.close();
    await target.close();
  }
});

test('WebAgentHubBridge and CopilotWorkerSupervisor default to http1Fetch instead of globalThis.fetch', () => {
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://example.test',
    hostId: 'h1',
    hostToken: 'tok',
    displayName: 'Test',
    runner: { async runTurn() {} },
  });
  assert.equal(bridge.fetchImpl, http1Fetch);

  const supervisor = new CopilotWorkerSupervisor({
    autoUpdate: false,
    memoryWatchdogLimitMb: 0,
  });
  assert.equal(supervisor.fetchImpl, http1Fetch);
});

test('createWorkerMemoryWatchdog: requires consecutive strikes, resets on drop, and kills runaway worker', async () => {
  const readings = [5000, 1000, 4200, 4300];
  let idx = 0;
  const killed = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 424242,
    exitCode: null,
    signalCode: null,
    kill(sig) { killed.push(sig); },
  });
  const logs = [];
  const watchdog = createWorkerMemoryWatchdog({
    limitMb: 4096,
    strikes: 2,
    readMemoryBytes: async () => (readings[idx++] ?? 0) * 1024 * 1024,
    getTargets: () => [{ child: fakeChild, pid: fakeChild.pid, role: 'active-worker' }],
    onLimitExceeded: ({ child }) => child.kill('SIGKILL'),
    logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });

  // Strike 1 (5000 MB) -> warn only
  assert.equal((await watchdog.checkOnce()).length, 0);
  assert.deepEqual(killed, []);

  // Drops below limit (1000 MB) -> resets strikes
  assert.equal((await watchdog.checkOnce()).length, 0);
  assert.deepEqual(killed, []);

  // Strike 1 again (4200 MB) -> warn only
  assert.equal((await watchdog.checkOnce()).length, 0);
  assert.deepEqual(killed, []);

  // Strike 2 (4300 MB) -> triggers SIGKILL
  const triggered = await watchdog.checkOnce();
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].pid, 424242);
  assert.deepEqual(killed, ['SIGKILL']);
  assert.ok(logs.some((line) => line.includes('exceeded memory watchdog limit')));
});
