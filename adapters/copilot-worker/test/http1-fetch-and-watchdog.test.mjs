import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { createHttp1Fetch, http1Fetch, resolveProxyUrl } from '../../shared/http1Fetch.mjs';
import { authorizeGitHubDevice, refreshGitHubAccessToken } from '../../shared/githubDeviceFlow.mjs';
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

test('http1Fetch: resolves HTTP_PROXY/HTTPS_PROXY/NO_PROXY and tunnels HTTP proxy requests', async () => {
  assert.equal(
    resolveProxyUrl(new URL('https://api.github.com/user'), { HTTPS_PROXY: 'http://127.0.0.1:7890' })?.href,
    'http://127.0.0.1:7890/',
  );
  assert.equal(
    resolveProxyUrl(new URL('https://api.github.com/user'), { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '.github.com' }),
    null,
  );
  assert.equal(
    resolveProxyUrl(new URL('http://example.com/a'), { HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'example.com:8080' })?.href,
    'http://127.0.0.1:7890/',
  );
  assert.equal(
    resolveProxyUrl(new URL('http://example.com:8080/a'), { HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'example.com:8080' }),
    null,
  );

  let proxySeen = null;
  const proxy = await startServer((req, res) => {
    proxySeen = {
      method: req.method,
      url: req.url,
      host: req.headers.host,
      proxyAuth: req.headers['proxy-authorization'],
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ viaProxy: true }));
  });
  proxy.server.on('connect', (req, clientSocket) => {
    clientSocket.write('HTTP/1.1 407 Proxy Auth Required\r\n\r\n');
    clientSocket.destroy();
  });

  try {
    const proxyUrl = new URL(proxy.baseUrl);
    proxyUrl.username = 'alice';
    proxyUrl.password = 'secret';
    const proxiedFetch = createHttp1Fetch({
      env: { HTTP_PROXY: proxyUrl.href, HTTPS_PROXY: proxyUrl.href },
    });

    const res = await proxiedFetch('http://example.test/ping');
    assert.equal(res.ok, true);
    assert.deepEqual(await res.json(), { viaProxy: true });
    assert.equal(proxySeen.url, 'http://example.test/ping');
    assert.equal(proxySeen.host, 'example.test');
    assert.equal(proxySeen.proxyAuth, `Basic ${Buffer.from('alice:secret').toString('base64')}`);

    // HTTPS target through proxy uses CONNECT and surfaces non-200 failure cleanly.
    await assert.rejects(
      () => proxiedFetch('https://api.github.com/user'),
      /Proxy CONNECT failed with HTTP 407/,
    );
  } finally {
    await proxy.close();
  }

  // End-to-end 200 Connection Established CONNECT tunnel to an IP-literal HTTPS target:
  // proves https.request uses tunnelSocket (does not bypass proxy), allows IP literals without
  // ERR_INVALID_ARG_VALUE, and handles TLS handshake errors without crashing the process.
  let receivedClientHello = false;
  let connectAuthority = '';
  const sinkServer = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      // TLS ClientHello record starts with 0x16 (handshake)
      receivedClientHello = chunk.length > 0 && chunk[0] === 0x16;
      sock.end('NOT_TLS\r\n');
    });
  });
  await new Promise((resolve) => sinkServer.listen(0, '127.0.0.1', resolve));
  const sinkPort = sinkServer.address().port;

  const tunnelProxy = await startServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  tunnelProxy.server.on('connect', (req, clientSocket, head) => {
    connectAuthority = req.url;
    const upstream = net.connect(sinkPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  try {
    const tunnelFetch = createHttp1Fetch({ env: { HTTPS_PROXY: tunnelProxy.baseUrl } });
    // Target port 1 is unreachable directly; only the CONNECT tunnel can accept the TLS handshake.
    await assert.rejects(
      () => tunnelFetch('https://127.0.0.1:1/test'),
      (err) => err && err.code !== 'ERR_INVALID_ARG_VALUE' && err.code !== 'ECONNREFUSED',
    );
    assert.equal(connectAuthority, '127.0.0.1:1');
    assert.equal(receivedClientHello, true, 'TLS ClientHello must travel through the CONNECT tunnel socket');
  } finally {
    await tunnelProxy.close();
    await new Promise((resolve) => sinkServer.close(() => resolve()));
  }
});

test('githubDeviceFlow: sends User-Agent on device code, token poll, /user lookup, and token refresh', async () => {
  const seen = [];
  const fakeFetch = async (url, init = {}) => {
    seen.push({ url: String(url), ua: init.headers?.['User-Agent'] || init.headers?.['user-agent'] || '' });
    if (String(url).includes('/login/device/code')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            verification_uri: 'https://github.com/login/device',
            user_code: 'ABCD-1234',
            device_code: 'a'.repeat(40),
            interval: 1,
            expires_in: 300,
          };
        },
      };
    }
    if (String(url).includes('/login/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            token_type: 'bearer',
            access_token: 'gho_123456789012345678901234567890',
            refresh_token: 'ghr_123456789012345678901234567890',
            expires_in: 28800,
          };
        },
      };
    }
    if (String(url) === 'https://api.github.com/user') {
      return {
        ok: true,
        status: 200,
        async json() { return { login: 'cloga' }; },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const controller = new AbortController();
  const auth = await authorizeGitHubDevice({
    clientId: 'Ov23liTestClientId',
    signal: controller.signal,
    expiresAt: Date.now() + 60_000,
    onCode: () => {},
    fetchImpl: fakeFetch,
    wait: async () => {},
  });
  assert.equal(auth.login, 'cloga');

  const refreshed = await refreshGitHubAccessToken({
    clientId: 'Ov23liTestClientId',
    refreshToken: 'ghr_123456789012345678901234567890',
    signal: controller.signal,
    fetchImpl: fakeFetch,
  });
  assert.equal(refreshed.token, 'gho_123456789012345678901234567890');

  assert.equal(seen.length, 4);
  for (const call of seen) {
    assert.equal(call.ua, 'web-agent-hub', `${call.url} must include User-Agent`);
  }
});
