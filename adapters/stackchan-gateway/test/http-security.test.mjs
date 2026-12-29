import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import {
  checkControlRequestAuth,
  checkDeviceWsAuth,
  checkStageRequestAuth,
  hasReverseProxyHeaders,
  isDirectLoopbackRequest,
  isDirectPrivateLanRequest,
  isPublicOrProxiedRequest,
  isRequestHttps,
  resolveDeviceVisionUrl,
} from '../src/httpHelpers.mjs';
import { isPrivateOrLoopbackHostname, parseHostHeader } from '../src/httpSecurity.mjs';
import { encodeWsFrame } from '../src/wsServer.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

function createMockReqRes({ method = 'GET', url = '/health', headers = {}, remoteAddress = '127.0.0.1', body = null } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress };
  req.resume = () => {
    queueMicrotask(() => {
      if (body) req.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body));
      req.emit('end');
    });
  };

  let statusCode = 0;
  let responseHeaders = {};
  let rawBody = '';
  const res = {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      responseHeaders = hdrs;
    },
    end(chunk = '') {
      rawBody += String(chunk);
    },
  };
  return {
    req,
    res,
    result: () => ({
      statusCode,
      headers: responseHeaders,
      json: rawBody ? JSON.parse(rawBody) : null,
    }),
  };
}

test('httpSecurity: detects reverse-proxy headers, blocks spoofed Host headers, and parses HTTPS scheme accurately', () => {
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/httpSecurity.mjs'));

  // parseHostHeader strict validation (rejects sub-delims, empty labels, and port 0)
  assert.deepEqual(parseHostHeader('sc.example.com'), { host: 'sc.example.com', hostname: 'sc.example.com' });
  assert.deepEqual(parseHostHeader('192.168.31.150:18790'), { host: '192.168.31.150:18790', hostname: '192.168.31.150' });
  assert.deepEqual(parseHostHeader('sc.example.com:80'), { host: 'sc.example.com', hostname: 'sc.example.com' });
  assert.equal(parseHostHeader('evil.example.com/inject'), null);
  assert.equal(parseHostHeader('user@evil.example.com'), null);
  assert.equal(parseHostHeader('sc.example.com\r\nX-Injected: 1'), null);
  assert.equal(parseHostHeader('evil.com,gateway.local'), null);
  assert.equal(parseHostHeader('evil.com;x.local'), null);
  assert.equal(parseHostHeader('.local'), null);
  assert.equal(parseHostHeader('..local'), null);
  assert.equal(parseHostHeader('sc.example.com:0'), null);
  assert.equal(parseHostHeader('127.0.0.1:0'), null);
  assert.equal(parseHostHeader(''), null);
  assert.equal(isPrivateOrLoopbackHostname('evil.com,gateway.local'), false);
  assert.equal(isPrivateOrLoopbackHostname('.local'), false);
  assert.equal(isPrivateOrLoopbackHostname('gateway.local'), true);

  // Reverse proxy header detection (Cloudflare + standard forwarded)
  for (const hdr of [
    { 'cf-connecting-ip': '198.51.100.7' },
    { 'cf-ray': '8f1234567890-HKG' },
    { 'cf-visitor': '{"scheme":"https"}' },
    { 'true-client-ip': '198.51.100.7' },
    { 'x-forwarded-for': '198.51.100.7' },
    { 'x-forwarded-host': 'sc.example.com' },
    { 'x-forwarded-proto': 'https' },
    { 'x-real-ip': '198.51.100.7' },
    { forwarded: 'for=198.51.100.7;proto=https' },
  ]) {
    const req = { headers: { host: '127.0.0.1:18790', ...hdr }, socket: { remoteAddress: '127.0.0.1' } };
    assert.equal(hasReverseProxyHeaders(req), true);
    assert.equal(isDirectLoopbackRequest(req), false);
    assert.equal(isPublicOrProxiedRequest(req), true);
  }

  // Direct loopback & direct LAN remain trusted
  const directLoopback = { headers: { host: '127.0.0.1:18790' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(isDirectLoopbackRequest(directLoopback), true);
  assert.equal(isDirectPrivateLanRequest(directLoopback), true);
  assert.equal(isPublicOrProxiedRequest(directLoopback), false);

  const directLan = { headers: { host: '192.168.31.150:18790' }, socket: { remoteAddress: '192.168.31.80' } };
  assert.equal(isDirectLoopbackRequest(directLan), false);
  assert.equal(isDirectPrivateLanRequest(directLan), true);
  assert.equal(isPublicOrProxiedRequest(directLan), false);

  // Raw TCP tunnel on 127.0.0.1 without X-Forwarded-* but with public Host is still NOT direct loopback/LAN
  const rawTunnel = { headers: { host: 'sc.example.com' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(isDirectLoopbackRequest(rawTunnel), false);
  assert.equal(isDirectPrivateLanRequest(rawTunnel), false);
  assert.equal(isPublicOrProxiedRequest(rawTunnel), true);

  // HTTPS scheme detection across X-Forwarded-Proto, CF-Visitor, Forwarded, and TLS socket
  assert.equal(isRequestHttps({ headers: { 'x-forwarded-proto': 'https, http' }, socket: {} }), true);
  assert.equal(isRequestHttps({ headers: { 'cf-visitor': '{"scheme":"https"}' }, socket: {} }), true);
  assert.equal(isRequestHttps({ headers: { forwarded: 'for=198.51.100.7;proto=https' }, socket: {} }), true);
  assert.equal(isRequestHttps({ headers: {}, socket: { encrypted: true } }), true);
  assert.equal(isRequestHttps({ headers: { 'x-forwarded-proto': 'http', 'cf-visitor': 'bad-json' }, socket: {} }), false);

  // resolveDeviceVisionUrl supports dual-mode LAN + public tunnel + fallback safety
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: 'sc.example.com', 'cf-visitor': '{"scheme":"https"}' }, socket: { remoteAddress: '127.0.0.1' } },
      'http://192.168.31.150:18790/vision/explain',
    ),
    'https://sc.example.com/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: '192.168.31.150:18790' }, socket: { remoteAddress: '192.168.31.80' } },
      'http://192.168.31.150:18790/vision/explain',
    ),
    'http://192.168.31.150:18790/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: 'proxy.example.com:443', 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '127.0.0.1' } },
      'https://proxy.example.com/custom/vision/explain',
    ),
    'https://proxy.example.com/custom/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: 'gateway.local', 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '192.168.31.80' } },
      'http://gateway.local/vision/explain',
    ),
    'https://gateway.local/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: 'evil.com,gateway.local' }, socket: { remoteAddress: '127.0.0.1' } },
      'http://192.168.31.150:18790/vision/explain',
    ),
    'http://192.168.31.150:18790/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: '127.0.0.1:18790' }, socket: { remoteAddress: '127.0.0.1' } },
      'http://192.168.31.150:18790/vision/explain',
    ),
    'http://192.168.31.150:18790/vision/explain',
  );
  assert.equal(
    resolveDeviceVisionUrl(
      { headers: { host: 'evil.example.com/bad' }, socket: { remoteAddress: '127.0.0.1' } },
      'http://192.168.31.150:18790/vision/explain',
    ),
    'http://192.168.31.150:18790/vision/explain',
  );
});

test('reverse-proxy requests on 127.0.0.1 NEVER bypass auth on /ws, /control/*, /vision/explain, /xiaozhi/ota/*, or /stage', async () => {
  const cfHeaders = {
    host: 'sc.example.com',
    'cf-connecting-ip': '198.51.100.22',
    'cf-ray': '8f1234567890-HKG',
    'cf-visitor': '{"scheme":"https"}',
    'x-forwarded-for': '198.51.100.22',
    'x-forwarded-proto': 'https',
  };

  // 1. Misconfigured gateway with empty tokens still fails closed for proxied 127.0.0.1 traffic
  const noTokReq = { headers: cfHeaders, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(checkDeviceWsAuth(noTokReq, new URL('https://sc.example.com/ws'), { deviceToken: '', controlToken: '' }), false);
  assert.equal(checkStageRequestAuth(noTokReq, new URL('https://sc.example.com/stage/ws'), { deviceToken: '', controlToken: '' }), false);

  const ctrlCall = createMockReqRes({ method: 'GET', url: '/control/session', headers: cfHeaders, remoteAddress: '127.0.0.1' });
  assert.equal(checkControlRequestAuth(ctrlCall.req, ctrlCall.res, { controlToken: '' }), false);
  assert.equal(ctrlCall.result().statusCode, 403);

  const openGw = createStackChanGateway({ deviceToken: 'SECRET_DEV_TOK', lanUrl: 'http://192.168.31.150:18790' });
  const otaCall = createMockReqRes({ method: 'GET', url: '/xiaozhi/ota/', headers: cfHeaders, remoteAddress: '127.0.0.1' });
  await openGw.handleHttpRequest(otaCall.req, otaCall.res);
  assert.equal(otaCall.result().statusCode, 403);

  // Loopback + any x-forwarded-* (including proto/prefix/server/client-cert) MUST NOT leak deviceToken on /xiaozhi/ota/
  for (const extra of [
    { 'x-forwarded-proto': 'https' },
    { 'x-forwarded-prefix': '/proxy' },
    { 'x-forwarded-server': 'edge.example.com' },
    { 'x-forwarded-client-cert': 'Hash=abc' },
  ]) {
    const otaProxyCall = createMockReqRes({
      method: 'GET',
      url: '/xiaozhi/ota/',
      headers: { host: '127.0.0.1:18790', ...extra },
      remoteAddress: '127.0.0.1',
    });
    await openGw.handleHttpRequest(otaProxyCall.req, otaProxyCall.res);
    assert.equal(otaProxyCall.result().statusCode, 403, `expected 403 for loopback OTA with ${Object.keys(extra)[0]}`);
    assert.equal(JSON.stringify(otaProxyCall.result().json).includes('SECRET_DEV_TOK'), false);
  }

  // Non-loopback LAN .local with non-proto x-forwarded-prefix MUST still be rejected 403
  const lanPrefixCall = createMockReqRes({
    method: 'GET',
    url: '/xiaozhi/ota/',
    headers: { host: 'gateway.local', 'x-forwarded-proto': 'https', 'x-forwarded-prefix': '/p' },
    remoteAddress: '192.168.31.80',
  });
  await openGw.handleHttpRequest(lanPrefixCall.req, lanPrefixCall.res);
  assert.equal(lanPrefixCall.result().statusCode, 403);

  // /xiaozhi/ota/app.bin with publicBaseUrl and empty otaToken MUST reject even from 127.0.0.1 (no fallback bypass)
  const pubNoOtaGw = createStackChanGateway({
    publicBaseUrl: 'https://sc.example.com',
    getCachedFirmware: () => ({ version: '1.6.2.13', sha256: 'abc', filePath: '/nonexistent' }),
  });
  const appBinCall = createMockReqRes({
    method: 'GET',
    url: '/xiaozhi/ota/app.bin',
    headers: { host: '127.0.0.1:18790' },
    remoteAddress: '127.0.0.1',
  });
  await pubNoOtaGw.handleHttpRequest(appBinCall.req, appBinCall.res);
  assert.equal(appBinCall.result().statusCode, 403);

  // Malformed Host header (evil.com,gateway.local) MUST NOT bypass loopback/LAN auth
  assert.equal(checkDeviceWsAuth({ headers: { host: 'evil.com,gateway.local' }, socket: { remoteAddress: '127.0.0.1' } }, new URL('http://localhost/ws'), {}), false);

  const visionCall = createMockReqRes({
    method: 'POST',
    url: '/vision/explain',
    headers: { ...cfHeaders, 'content-type': 'image/jpeg' },
    remoteAddress: '127.0.0.1',
    body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]),
  });
  await openGw.handleHttpRequest(visionCall.req, visionCall.res);
  assert.equal(visionCall.result().statusCode, 401);

  // 2. /health and /healthz return minimal { ok: true } for unauthenticated proxied/public calls, full status for local or controlToken
  const hardenedGw = createStackChanGateway({
    deviceToken: 'dev-secret-123',
    controlToken: 'ctrl-secret-456',
    otaToken: 'ota-secret-789',
    defaultSessionId: 's_private_session',
    lanUrl: 'http://192.168.31.150:18790',
  });

  // Unauthenticated proxied /healthz -> minimal { ok: true } only (zero session/STT/device leakage)
  const pubHealth = createMockReqRes({ method: 'GET', url: '/healthz', headers: cfHeaders, remoteAddress: '127.0.0.1' });
  await hardenedGw.handleHttpRequest(pubHealth.req, pubHealth.res);
  assert.equal(pubHealth.result().statusCode, 200);
  assert.deepEqual(pubHealth.result().json, { ok: true });

  // Unauthenticated direct public IP /health -> minimal { ok: true } only
  const directPubHealth = createMockReqRes({ method: 'GET', url: '/health', headers: { host: '203.0.113.10:18790' }, remoteAddress: '203.0.113.10' });
  await hardenedGw.handleHttpRequest(directPubHealth.req, directPubHealth.res);
  assert.equal(directPubHealth.result().statusCode, 200);
  assert.deepEqual(directPubHealth.result().json, { ok: true });

  // Proxied /health WITH valid controlToken -> full status returned
  const authedPubHealth = createMockReqRes({
    method: 'GET',
    url: '/health',
    headers: { ...cfHeaders, authorization: 'Bearer ctrl-secret-456' },
    remoteAddress: '127.0.0.1',
  });
  await hardenedGw.handleHttpRequest(authedPubHealth.req, authedPubHealth.res);
  assert.equal(authedPubHealth.result().statusCode, 200);
  assert.equal(authedPubHealth.result().json.activeSession.sessionId, 's_private_session');

  // Direct loopback /healthz (Docker HEALTHCHECK / local CLI) -> full status returned
  const localHealth = createMockReqRes({ method: 'GET', url: '/healthz', headers: { host: '127.0.0.1:18790' }, remoteAddress: '127.0.0.1' });
  await hardenedGw.handleHttpRequest(localHealth.req, localHealth.res);
  assert.equal(localHealth.result().statusCode, 200);
  assert.equal(localHealth.result().json.activeSession.sessionId, 's_private_session');

  // Proxied /xiaozhi/ota/ WITHOUT token MUST still be rejected 401 even when otaToken is configured
  const cfOtaUnauthed = createMockReqRes({
    method: 'GET',
    url: '/xiaozhi/ota/',
    headers: cfHeaders,
    remoteAddress: '127.0.0.1',
  });
  await hardenedGw.handleHttpRequest(cfOtaUnauthed.req, cfOtaUnauthed.res);
  assert.equal(cfOtaUnauthed.result().statusCode, 401);

  // Direct private LAN ESP32 /xiaozhi/ota/ WITHOUT token succeeds when otaToken is configured,
  // while wrong token still returns 401 and allowedDeviceMacs is still enforced.
  const lanOtaTokenless = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: { host: '192.168.31.150:18790', 'device-id': 'aa:bb:cc:dd:ee:ff' },
    remoteAddress: '192.168.31.81',
  });
  await hardenedGw.handleHttpRequest(lanOtaTokenless.req, lanOtaTokenless.res);
  assert.equal(lanOtaTokenless.result().statusCode, 200);
  assert.equal(lanOtaTokenless.result().json.websocket.url, 'ws://192.168.31.150:18790/ws');

  const lanOtaWrongTok = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/?token=wrong-secret',
    headers: { host: '192.168.31.150:18790', 'device-id': 'aa:bb:cc:dd:ee:ff' },
    remoteAddress: '192.168.31.81',
  });
  await hardenedGw.handleHttpRequest(lanOtaWrongTok.req, lanOtaWrongTok.res);
  assert.equal(lanOtaWrongTok.result().statusCode, 401);

  const macGw = createStackChanGateway({
    deviceToken: 'dev-secret-123',
    otaToken: 'ota-secret-789',
    allowedDeviceMacs: 'aa:bb:cc:dd:ee:ff',
    lanUrl: 'http://192.168.31.150:18790',
  });
  const lanBadMac = createMockReqRes({
    method: 'POST',
    url: '/xiaozhi/ota/',
    headers: { host: '192.168.31.150:18790', 'device-id': '11:22:33:44:55:66' },
    remoteAddress: '192.168.31.81',
  });
  await macGw.handleHttpRequest(lanBadMac.req, lanBadMac.res);
  assert.equal(lanBadMac.result().statusCode, 403);

  // Proxied /xiaozhi/ota/ WITH valid otaToken derives wss://sc.example.com/ws from CF-Visitor + Host
  const cfOtaAuthed = createMockReqRes({
    method: 'GET',
    url: '/xiaozhi/ota/',
    headers: { ...cfHeaders, 'x-ota-token': 'ota-secret-789' },
    remoteAddress: '127.0.0.1',
  });
  await hardenedGw.handleHttpRequest(cfOtaAuthed.req, cfOtaAuthed.res);
  assert.equal(cfOtaAuthed.result().statusCode, 200);
  assert.equal(cfOtaAuthed.result().json.websocket.url, 'wss://sc.example.com/ws');
});

test('gateway dynamically advertises per-connection /vision/explain URL for LAN vs Cloudflare Tunnel clients', async (t) => {
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-tok-dual',
    controlToken: 'ctrl-tok-dual',
    lanUrl: 'http://192.168.31.150:18790',
    lanPresenceProbe: false,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const connectAndReadVisionUrl = ({ hostHeader, extraHeaders = [] }) => new Promise((resolve, reject) => {
    const socket = net.connect(addr.port, '127.0.0.1');
    const wsKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Timed out waiting for MCP initialize')); }, 3000);

    socket.on('connect', () => {
      socket.write([
        'GET /ws HTTP/1.1',
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Authorization: Bearer dev-tok-dual',
        ...extraHeaders,
        '', '',
      ].join('\r\n'));
    });

    socket.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.subarray(0, idx).toString('utf8');
        if (!head.startsWith('HTTP/1.1 101')) {
          clearTimeout(timer);
          socket.destroy();
          return reject(new Error(`WS upgrade rejected: ${head.split('\r\n')[0]}`));
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({
          type: 'hello', version: 2, transport: 'websocket', features: { mcp: true },
        }), 'utf8'), { masked: true }));
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'mcp' && msg.payload?.method === 'initialize') {
            clearTimeout(timer);
            socket.destroy();
            resolve(msg.payload.params?.capabilities?.vision || null);
            return;
          }
        }
      }
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });

  // 1. Direct LAN robot gets http://192.168.31.150:18790/vision/explain
  const lanVision = await connectAndReadVisionUrl({
    hostHeader: '192.168.31.150:18790',
    extraHeaders: ['Device-Id: aa:bb:cc:dd:ee:10'],
  });
  assert.deepEqual(lanVision, {
    url: 'http://192.168.31.150:18790/vision/explain',
    token: 'dev-tok-dual',
  });

  // 2. Tunnel robot via Cloudflare gets https://sc.example.com/vision/explain dynamically on the SAME gateway
  const tunnelVision = await connectAndReadVisionUrl({
    hostHeader: 'sc.example.com',
    extraHeaders: [
      'Device-Id: aa:bb:cc:dd:ee:11',
      'CF-Connecting-IP: 198.51.100.33',
      'CF-Visitor: {"scheme":"https"}',
      'X-Forwarded-Proto: https',
    ],
  });
  assert.deepEqual(tunnelVision, {
    url: 'https://sc.example.com/vision/explain',
    token: 'dev-tok-dual',
  });
});

test('resolveClientRemoteAddress enforces loopback + STACKCHAN_PROXY_SECRET + valid IP literal (#1242)', async () => {
  const { resolveClientRemoteAddress, PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER } = await import('../src/httpSecurity.mjs');
  const secret = '0123456789abcdef0123456789abcdef';
  const prevSecret = process.env.STACKCHAN_PROXY_SECRET;
  process.env.STACKCHAN_PROXY_SECRET = secret;
  try {
    // 1. Valid loopback socket + matching secret -> trusts real peer IP (e.g. direct LAN robot 192.168.31.81)
    const trustedLan = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '192.168.31.150:18790', [PROXY_AUTH_HEADER]: secret, [PROXY_CLIENT_IP_HEADER]: '::ffff:192.168.31.81' },
    };
    assert.equal(resolveClientRemoteAddress(trustedLan), '::ffff:192.168.31.81');
    assert.equal(isDirectPrivateLanRequest(trustedLan), true);

    // 2. Valid loopback socket + matching secret forwarding public IP -> rejects private-LAN classification!
    const trustedPublic = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '192.168.31.150:18790', [PROXY_AUTH_HEADER]: secret, [PROXY_CLIENT_IP_HEADER]: '203.0.113.42' },
    };
    assert.equal(resolveClientRemoteAddress(trustedPublic), '203.0.113.42');
    assert.equal(isDirectPrivateLanRequest(trustedPublic), false);

    // 3. Wrong secret or non-loopback socket falls back strictly to raw socket.remoteAddress
    assert.equal(resolveClientRemoteAddress({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { [PROXY_AUTH_HEADER]: 'wrong-secret', [PROXY_CLIENT_IP_HEADER]: '192.168.31.81' },
    }), '127.0.0.1');
    assert.equal(resolveClientRemoteAddress({
      socket: { remoteAddress: '203.0.113.9' },
      headers: { [PROXY_AUTH_HEADER]: secret, [PROXY_CLIENT_IP_HEADER]: '192.168.31.81' },
    }), '203.0.113.9');

    // 4. Valid proxy secret with missing or malformed x-stackchan-client-ip MUST fail CLOSED (''), never fail open to loopback
    for (const badReq of [
      { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:18790', [PROXY_AUTH_HEADER]: secret } },
      { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:18790', [PROXY_AUTH_HEADER]: secret, [PROXY_CLIENT_IP_HEADER]: 'not-an-ip' } },
    ]) {
      assert.equal(resolveClientRemoteAddress(badReq), '');
      assert.equal(isDirectLoopbackRequest(badReq), false);
      assert.equal(isDirectPrivateLanRequest(badReq), false);
    }
  } finally {
    if (prevSecret === undefined) delete process.env.STACKCHAN_PROXY_SECRET;
    else process.env.STACKCHAN_PROXY_SECRET = prevSecret;
  }
});

