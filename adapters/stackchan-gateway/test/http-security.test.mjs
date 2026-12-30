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

  // 1b. Real xiaozhi-esp32 (78/esp-ml307 web_socket.cc:154) omits :port in WS Host header ("Host: 192.168.31.150") -> MUST still preserve :18790!
  const esp32PortlessLanVision = await connectAndReadVisionUrl({
    hostHeader: '192.168.31.150',
    extraHeaders: ['Device-Id: aa:bb:cc:dd:ee:12'],
  });
  assert.deepEqual(esp32PortlessLanVision, {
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

test('resolveDeviceVisionUrl preserves non-80 LAN port for portless ESP32 Host headers on dual-entry & rollingProxy gateways (#1260)', async (t) => {
  const { PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER } = await import('../src/httpSecurity.mjs');
  const { createSupervisorEdgeProxy } = await import('../src/supervisorProxy.mjs');
  const secret = 'fedcba9876543210fedcba9876543210';
  const prevSecret = process.env.STACKCHAN_PROXY_SECRET;
  process.env.STACKCHAN_PROXY_SECRET = secret;
  t.after(() => {
    if (prevSecret === undefined) delete process.env.STACKCHAN_PROXY_SECRET;
    else process.env.STACKCHAN_PROXY_SECRET = prevSecret;
  });

  // 1. Dual-entry gateway behind supervisorProxy (ephemeral child localPort 44711, publicBaseUrl set, lanUrl :18790) + ESP32 portless Host
  const proxiedLanReq = {
    socket: { remoteAddress: '127.0.0.1', localPort: 44711 },
    headers: { host: '192.168.31.150', [PROXY_AUTH_HEADER]: secret, [PROXY_CLIENT_IP_HEADER]: '192.168.31.81' },
  };
  assert.equal(
    resolveDeviceVisionUrl(proxiedLanReq, 'https://sc.example.com/vision/explain', {
      lanUrl: 'http://192.168.31.150:18790',
      externalPort: 18790,
    }),
    'http://192.168.31.150:18790/vision/explain',
  );

  // 2. Direct LAN socket without lanUrl/externalPort borrows socket.localPort (non-proxied)
  assert.equal(
    resolveDeviceVisionUrl(
      { socket: { remoteAddress: '192.168.31.81', localPort: 18790 }, headers: { host: '192.168.31.150' } },
      'https://sc.example.com/vision/explain',
    ),
    'http://192.168.31.150:18790/vision/explain',
  );

  // 3. Explicit :80 Host header must NOT be overwritten with :18790
  assert.equal(
    resolveDeviceVisionUrl(
      { socket: { remoteAddress: '192.168.31.81', localPort: 18790 }, headers: { host: '192.168.31.150:80' } },
      'https://sc.example.com/vision/explain',
      { lanUrl: 'http://192.168.31.150:18790', externalPort: 18790 },
    ),
    'http://192.168.31.150/vision/explain',
  );

  // 4. Cloudflare Tunnel HTTPS request MUST NEVER receive :18790 even when lanUrl/externalPort are configured
  assert.equal(
    resolveDeviceVisionUrl(
      {
        socket: { remoteAddress: '127.0.0.1', localPort: 44711 },
        headers: { host: 'sc.example.com', 'cf-visitor': '{"scheme":"https"}', 'x-forwarded-proto': 'https', 'cf-connecting-ip': '198.51.100.33' },
      },
      'https://sc.example.com/vision/explain',
      { lanUrl: 'http://192.168.31.150:18790', externalPort: 18790 },
    ),
    'https://sc.example.com/vision/explain',
  );

  // 5. End-to-end: rollingProxy + dual-entry gateway + ESP32 portless WS Host -> MCP vision.url -> capturePhoto -> chunked multipart JPEG -> frameCount=1
  const proxy = createSupervisorEdgeProxy({ host: '127.0.0.1', port: 0, proxySecret: secret, logger: { log() {}, warn() {} } });
  const proxyAddr = await proxy.start();
  t.after(() => proxy.close());
  const extPort = proxyAddr.port;

  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    externalPort: extPort,
    deviceToken: 'dev-cam-e2e',
    publicBaseUrl: 'https://sc.example.com',
    lanUrl: `http://192.168.31.150:${extPort}`,
    lanPresenceProbe: false,
    logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  });
  const childAddr = await gateway.start();
  t.after(() => gateway.stop());
  proxy.setTarget({ host: '127.0.0.1', port: childAddr.port });

  const wsRes = await new Promise((resolve, reject) => {
    const sock = net.connect(extPort, '127.0.0.1');
    const wsKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    let visionCap = null;
    const msgs = [];
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('E2E WS timeout')); }, 4000);

    sock.on('connect', () => {
      sock.write([
        'GET /ws HTTP/1.1',
        'Host: 192.168.31.150', // exact 78/esp-ml307 web_socket.cc:154 portless Host header!
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Authorization: Bearer dev-cam-e2e',
        'Device-Id: dc:b4:d9:77:28:7c',
        '', '',
      ].join('\r\n'));
    });

    sock.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        upgraded = true;
        buf = buf.subarray(idx + 4);
        sock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({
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
          msgs.push(msg);
          if (msg.type === 'mcp' && msg.payload?.method === 'initialize') {
            visionCap = msg.payload.params?.capabilities?.vision || null;
            clearTimeout(timer);
            resolve({ sock, visionCap, msgs });
          }
        }
      }
    });
    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  t.after(() => wsRes.sock.destroy());

  assert.deepEqual(wsRes.visionCap, {
    url: `http://192.168.31.150:${extPort}/vision/explain`,
    token: 'dev-cam-e2e',
  });

  // Trigger capturePhoto, intercept self.camera.take_photo, and upload chunked multipart JPEG to the resolved port via proxy
  const resolvedUrl = new URL(wsRes.visionCap.url);
  assert.equal(Number(resolvedUrl.port), extPort);
  const capturePromise = gateway.capturePhoto({ deviceId: 'dc:b4:d9:77:28:7c', question: 'check desk', timeoutMs: 4000 });
  await new Promise((r) => setTimeout(r, 30));

  const boundary = '----ESP32_CAMERA_BOUNDARY';
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024, 0x33), Buffer.from([0xff, 0xd9])]);
  const chunk = (b) => {
    const bb = Buffer.isBuffer(b) ? b : Buffer.from(b, 'utf8');
    return Buffer.concat([Buffer.from(`${bb.length.toString(16)}\r\n`), bb, Buffer.from('\r\n')]);
  };
  await new Promise((resolve, reject) => {
    const up = net.connect(Number(resolvedUrl.port), '127.0.0.1');
    let resp = '';
    up.on('connect', () => {
      up.write(
        `POST ${resolvedUrl.pathname} HTTP/1.1\r\n` +
        `Host: ${resolvedUrl.host}\r\n` +
        `Authorization: Bearer ${wsRes.visionCap.token}\r\n` +
        `Device-Id: dc:b4:d9:77:28:7c\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\n` +
        `Transfer-Encoding: chunked\r\n` +
        `Connection: close\r\n\r\n`,
      );
      up.write(chunk(`--${boundary}\r\nContent-Disposition: form-data; name="question"\r\n\r\ncheck desk\r\n`));
      up.write(chunk(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="camera.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
      up.write(chunk(jpeg));
      up.write(chunk(`\r\n--${boundary}--\r\n`));
      up.write('0\r\n\r\n');
    });
    up.on('data', (d) => { resp += d.toString('utf8'); });
    up.on('end', () => {
      assert.match(resp, /^HTTP\/1\.1 200 /);
      resolve();
    });
    up.on('error', reject);
  });

  const capRes = await capturePromise;
  assert.equal(capRes.ok, true);
  assert.equal(capRes.frameCount, 1);

  // 6. Negative path: unauthorized /vision/explain logs a diagnostic warning into gateway recentLogs
  await new Promise((resolve, reject) => {
    const bad = net.connect(extPort, '127.0.0.1');
    let resp = '';
    bad.on('connect', () => {
      bad.write(`POST /vision/explain HTTP/1.1\r\nHost: 192.168.31.150:${extPort}\r\nAuthorization: Bearer wrong\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    bad.on('data', (d) => { resp += d.toString('utf8'); });
    bad.on('end', () => { assert.match(resp, /^HTTP\/1\.1 401 /); resolve(); });
    bad.on('error', reject);
  });
  const logs = gateway.getDiagnostics({ logLimit: 20 }).recentLogs.map((l) => l.message).join('\n');
  assert.match(logs, /\/vision\/explain.*401/);

  // 7. Unhandled device MCP payload.error and fire-and-forget result.isError replies are logged AND redacted in both base logs and diagnostics
  const baseWarns = [];
  const gwRedacted = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-cam-red',
    lanPresenceProbe: false,
    logger: { log() {}, info() {}, warn: (...a) => baseWarns.push(a.join(' ')), error() {}, debug() {} },
  });
  const redAddr = await gwRedacted.start();
  t.after(() => gwRedacted.stop());
  const redSock = await new Promise((resolve, reject) => {
    const s = net.connect(redAddr.port, '127.0.0.1');
    const wsKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    s.on('connect', () => {
      s.write([
        'GET /ws HTTP/1.1', `Host: 127.0.0.1:${redAddr.port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`, 'Sec-WebSocket-Version: 13', 'Authorization: Bearer dev-cam-red', 'Device-Id: red-cam', '', '',
      ].join('\r\n'));
    });
    s.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        upgraded = true;
        buf = buf.subarray(idx + 4);
        s.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', version: 2, features: { mcp: true } }), 'utf8'), { masked: true }));
        resolve(s);
      }
    });
    s.on('error', reject);
  });
  t.after(() => redSock.destroy());
  await new Promise((r) => setTimeout(r, 30));
  // Fire-and-forget camera error via JSON-RPC error AND via result.isError carrying bearer/query tokens
  redSock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({
    type: 'mcp',
    payload: { jsonrpc: '2.0', id: 9101, error: { code: -32000, message: 'POST http://192.168.31.150/vision/explain?token=SECRET_Q1 failed Authorization: Bearer SECRET_B1' } },
  }), 'utf8'), { masked: true }));
  await new Promise((r) => setTimeout(r, 20));
  redSock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({
    type: 'mcp',
    payload: { jsonrpc: '2.0', id: 9102, result: { isError: true, content: [{ type: 'text', text: 'Camera upload failed Bearer SECRET_B2 ?token=SECRET_Q2' }] } },
  }), 'utf8'), { masked: true }));
  const mcpLogDeadline = Date.now() + 2000;
  while (Date.now() < mcpLogDeadline && (!baseWarns.some((l) => l.includes('device MCP error (red-cam)')) || !baseWarns.some((l) => l.includes('Camera upload failed')))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const allBaseLogs = baseWarns.join('\n');
  const allDiagLogs = gwRedacted.getDiagnostics({ logLimit: 30 }).recentLogs.map((l) => l.message).join('\n');
  assert.match(allBaseLogs, /device MCP error \(red-cam\)/);
  assert.match(allBaseLogs, /Camera upload failed/);
  assert.match(allDiagLogs, /Camera upload failed/);
  for (const leaked of ['SECRET_Q1', 'SECRET_B1', 'SECRET_B2', 'SECRET_Q2']) {
    assert.equal(allBaseLogs.includes(leaked), false, `base logger must redact ${leaked}`);
    assert.equal(allDiagLogs.includes(leaked), false, `diagnostics recentLogs must redact ${leaked}`);
  }

  // 8. /vision/explain 400 catch path redacts token-bearing error messages in both base logs and HTTP response
  const fakeReq = new (await import('node:events')).EventEmitter();
  fakeReq.method = 'POST';
  fakeReq.url = '/vision/explain';
  fakeReq.headers = { host: `127.0.0.1:${redAddr.port}`, authorization: 'Bearer dev-cam-red' };
  fakeReq.socket = { remoteAddress: '127.0.0.1', localPort: redAddr.port };
  const fakeResChunks = [];
  let fakeStatus = 0;
  const fakeRes = {
    writeHead(code) { fakeStatus = code; },
    end(b) { if (b) fakeResChunks.push(Buffer.from(b)); },
  };
  const handleErrPromise = gwRedacted.handleHttpRequest(fakeReq, fakeRes);
  queueMicrotask(() => fakeReq.emit('error', new Error('stream failed Bearer SECRET_ERR_TOK ?token=SECRET_ERR_Q')));
  await handleErrPromise;
  assert.equal(fakeStatus, 400);
  const fakeResBody = Buffer.concat(fakeResChunks).toString('utf8');
  const postErrBase = baseWarns.join('\n');
  for (const leaked of ['SECRET_ERR_TOK', 'SECRET_ERR_Q']) {
    assert.equal(fakeResBody.includes(leaked), false, `400 body must redact ${leaked}`);
    assert.equal(postErrBase.includes(leaked), false, `400 base log must redact ${leaked}`);
  }

  // 9. In-flight capturePhoto waiter cancels immediately on device disconnect and gateway.stop() without dangling ref'd timer
  const t0 = Date.now();
  const pendingCap = gwRedacted.capturePhoto({ deviceId: 'red-cam', question: 'wait forever', timeoutMs: 10_000 });
  await new Promise((r) => setTimeout(r, 25));
  redSock.destroy();
  const capAfterDisconnect = await pendingCap;
  assert.equal(capAfterDisconnect.frameCount, 0);
  assert.ok(Date.now() - t0 < 2000, 'capturePhoto waiter must cancel immediately on disconnect');

  const gwStop = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    deviceToken: 'dev-cam-stop',
    lanPresenceProbe: false,
    logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  });
  const stopAddr = await gwStop.start();
  const stopSock = await new Promise((resolve, reject) => {
    const s = net.connect(stopAddr.port, '127.0.0.1');
    const wsKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    s.on('connect', () => {
      s.write([
        'GET /ws HTTP/1.1', `Host: 127.0.0.1:${stopAddr.port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`, 'Sec-WebSocket-Version: 13', 'Authorization: Bearer dev-cam-stop', 'Device-Id: stop-cam', '', '',
      ].join('\r\n'));
    });
    s.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded && buf.includes('\r\n\r\n')) {
        upgraded = true;
        s.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', version: 2, features: { mcp: true } }), 'utf8'), { masked: true }));
        resolve(s);
      }
    });
    s.on('error', reject);
  });
  t.after(() => stopSock.destroy());
  await new Promise((r) => setTimeout(r, 30));
  const tStop = Date.now();
  const pendingStopCap = gwStop.capturePhoto({ deviceId: 'stop-cam', question: 'shutdown test', timeoutMs: 10_000 });
  await new Promise((r) => setTimeout(r, 25));
  await gwStop.stop();
  const capAfterStop = await pendingStopCap;
  assert.equal(capAfterStop.frameCount, 0);
  assert.ok(Date.now() - tStop < 2000, 'capturePhoto waiter must cancel immediately on gateway.stop()');

  // 10. speakToDevice synchronous send failure cleans up its ref'd subtitle-delay timer immediately
  const { speakToDevice } = await import('../src/deviceSpeaker.mjs');
  let sendCalls = 0;
  const failingDev = {
    id: 'fail-sync',
    conn: {
      readyState: 'open',
      sendJson() {
        sendCalls += 1;
        if (sendCalls === 2) throw new Error('socket write failed synchronously');
      },
      sendBinary() {},
    },
  };
  await assert.rejects(
    () => speakToDevice(failingDev, '你好', { ttsStartSubtitleDelayMs: 10_000 }),
    /socket write failed synchronously/,
  );
});

