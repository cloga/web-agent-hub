import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { createFrameStore, createScreenImage, encodeFrame, convertImage, loadImage, publicAddress } from '../src/screenImage.mjs';
import { createScreenTargets } from '../src/screenTargets.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createGatewayHttpHandler } from '../src/httpHelpers.mjs';
import { createHttpControlClient, MCP_TOOLS } from '../src/mcpServer.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';
import { forwardControlToDrainingChild } from '../src/supervisorDrain.mjs';
import { createSupervisorEdgeProxy } from '../src/supervisorProxy.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAKklEQVR4nO3NQQ0AAAjEMEjw75gEE9yvE7D2VrYJ/wEAAAAAAAAAAMBbBwOEAXu0pSyZAAAAAElFTkSuQmCC', 'base64');
const url = 'https://img.example/pic.png';
const address = '93.184.216.34';
const resolve = async () => [{ address }];
const response = (chunks, headers = {}, statusCode = 200) => Object.assign(Readable.from(chunks), { headers, statusCode });
const req = { headers: { host: '192.168.1.2:18790' }, socket: { remoteAddress: '192.168.1.3' }, method: 'GET' };

test('IPv6 requires the whole global-unicast prefix at the first and redirected hop', async () => {
  for (const ip of ['2::1', '3::1', '200::1', '300::1', '0200::1', '1fff:ffff::1', '4000::1', '2001:db8::1', '3ffe::1', '3fff::1']) {
    assert.equal(publicAddress(ip), false, ip);
    await assert.rejects(loadImage(`https://[${ip}]/image`, '', { request: assert.fail }), /BLOCKED_ADDRESS/);
    await assert.rejects(loadImage(url, '', {
      resolve: (host) => host === 'img.example' ? resolve() : [{ address }, { address: ip }],
      request: () => response([], { location: 'https://other.example/' }, 301),
    }), /BLOCKED_ADDRESS/);
  }
  for (const ip of ['2000::1', '2606:4700:4700::1111', '3000::1']) assert.equal(publicAddress(ip), true);
});

test('screen image resolves and pins every hop, rejecting mixed DNS, non-public addresses and the fourth redirect', async () => {
  for (const ip of ['127.0.0.1', '0.0.0.0', '10.0.0.1', '172.31.1.9', '192.168.1.1', '100.127.255.255',
    '169.254.169.254', '168.63.129.16', '224.1.1.1', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:a00:1', '2002:7f00::1']) {
    assert.equal(publicAddress(ip), false, ip);
  }
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  for (const raw of ['file:///tmp/a', '/tmp/a', 'https://u:p@img.example/', 'http://2130706433/', 'http://[::1]/', 'http://a/%00']) {
    await assert.rejects(loadImage(raw, '', { resolve, request: assert.fail }), /IMAGE_/);
  }
  let calls = 0;
  const request = async (_url, pinned) => {
    assert.equal(pinned, address);
    calls++;
    return response([], { location: 'https://other.example/image' }, 302);
  };
  await assert.rejects(loadImage(url, '', {
    resolve: async (host) => host === 'img.example' ? resolve() : [{ address }, { address: '10.0.0.1' }], request,
  }), /BLOCKED_ADDRESS/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(loadImage(url, '', { resolve, request }), /TOO_MANY_REDIRECTS/);
  assert.equal(calls, 4);
});

test('download bounds both advertised and streamed bytes and validates magic', async () => {
  const load = (chunks, headers) => loadImage(url, '', { resolve, request: () => response(chunks, headers) });
  await assert.rejects(load([png], { 'content-length': '8388609' }), /IMAGE_TOO_LARGE/);
  await assert.rejects(load([png, Buffer.alloc(8 * 1024 * 1024)]), /IMAGE_TOO_LARGE/);
  await assert.rejects(load([Buffer.from('<svg/>')]), /IMAGE_INVALID_DATA/);
  for (const data of [png, Buffer.from('ffd8ffe0', 'hex'), Buffer.from('GIF89a'), Buffer.from('RIFFxxxxWEBP')]) {
    assert.deepEqual(await load([data]), data);
  }
});

test('attachment downloads stay at the Hub and require a matching acknowledged session', async () => {
  const path = `/api/attachments/${'m'.repeat(120)}/${'a'.repeat(120)}`;
  let session = 'other';
  const { fetchScreenAttachment } = createHubClient({ hubUrl: 'https://hub.example', hostToken: 'test', fetchImpl: async (target, opts) => {
    assert.equal(target, `https://hub.example${path}`);
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers['X-Hub-Host-Token'], 'test');
    assert.equal(opts.headers['X-Hub-Screen-Session'], 'current');
    return new Response(png, { headers: { 'X-Hub-Screen-Session': session } });
  } });
  const load = (raw, sid) => loadImage(raw, sid, { fetchAttachment: fetchScreenAttachment, request: assert.fail });
  await assert.rejects(load(path, ''), /DENIED/);
  await assert.rejects(load(path, 'current'), /DENIED/);
  await assert.rejects(load('/api/attachments/me/..', 'current'), /INVALID_URL/);
  await assert.rejects(load('/api/attachments/me/abc:123/file', 'current'), /INVALID_URL/);
  await assert.rejects(load(`/api/attachments/me/${'a'.repeat(121)}`, 'current'), /INVALID_URL/);
  assert.throws(() => fetchScreenAttachment(`${path}a`, 'current'), /DENIED/);
  session = 'current';
  assert.deepEqual(await load(path, 'current'), png);
});

test('local control pins attachment downloads to the active session even if the caller supplies another one', async () => {
  const path = '/api/attachments/me/p.png';
  let active = 'bound';
  const hub = createHubClient({ hubUrl: 'https://hub.example', hostToken: 'fixture', fetchImpl: async (target, init) => {
    assert.equal(target, `https://hub.example${path}`);
    assert.equal(init.headers['X-Hub-Screen-Session'], 'bound');
    return new Response(png, { headers: { 'X-Hub-Screen-Session': 'bound' } });
  } });
  const screenImage = createScreenImage({
    selectTargetDevices: () => [{ conn: { req }, mcpTools: new Set(['self.screen.show_image']) }],
    fetchAttachment: hub.fetchScreenAttachment, convert: () => Buffer.alloc(153612), callDeviceMcp: () => true,
  });
  const handler = createGatewayHttpHandler({ screenImage, checkControlAuth: (r) => r.headers.Authorization === 'Bearer fixture',
    sessionRouter: { getActiveSession: () => ({ sessionId: active }) } });
  const client = createHttpControlClient({ controlToken: 'fixture', fetchImpl: async (url, init) => {
    const request = Object.assign(Readable.from([Buffer.from(init.body)]), {
      method: init.method, url: new URL(url).pathname, headers: init.headers, socket: { remoteAddress: '127.0.0.1' },
    });
    let response;
    await handler(request, { writeHead(status) { this.status = status; }, end(data) { response = new Response(data, { status: this.status }); } });
    return response;
  } });
  assert.equal((await client.showImage({ url: path, sessionId: 'other' })).displayed, true);
  active = '';
  assert.equal((await client.showImage({ url: path, sessionId: 'bound' })).code, 'IMAGE_ATTACHMENT_DENIED');
});

test('image commands only forward to a matching preserved device and survive a lost child', async (t) => {
  const preserved = [];
  const attempts = [];
  const green = createStackChanGateway({
    port: 0, logger: {}, lanPresenceProbe: false, getPreservedDevices: () => preserved,
    forwardToDraining: async (path, body) => {
      attempts.push({ path, body });
      if (attempts.length === 1) return { ok: true, cleared: true };
      if (attempts.length === 2) return null;
      if (attempts.length === 3) throw Object.assign(new Error('Unavailable'), { statusCode: 503 });
      return { ok: false, error: 'Gateway is draining' };
    },
  });
  t.after(() => green.stop());
  const run = async (payload) => projectConnectorCommandResult('device_show_image',
    await executeConnectorCommand('device_show_image', payload, green));
  const offline = { code: 'IMAGE_DEVICE_OFFLINE' };
  assert.deepEqual(await run({ clear: true }), offline);
  preserved.push({ deviceId: 'blue', status: 'preserved', connected: true });
  assert.deepEqual(await run({ clear: true, deviceId: 'other' }), offline);
  assert.deepEqual(await run({ clear: true, __drainForwarded: true }), offline);
  const body = { clear: true, deviceId: 'blue' };
  assert.deepEqual(await run(body), { cleared: true });
  assert.deepEqual(attempts, [{ path: '/control/show-image', body }]);
  assert.deepEqual(await run(body), offline);
  assert.deepEqual(await run(body), offline);
  assert.deepEqual(await green.showImage(body), { ok: false, code: 'IMAGE_DEVICE_FAILED' });
});

test('rolling image preview uses the preserved WebSocket and its one-use LAN frame through the edge', {
  timeout: 15_000, skip: spawnSync('ffmpeg', ['-version']).status !== 0,
}, async (t) => {
  const prior = process.env.STACKCHAN_PROXY_SECRET;
  const proxySecret = randomUUID();
  process.env.STACKCHAN_PROXY_SECRET = proxySecret;
  t.after(() => { if (prior === undefined) delete process.env.STACKCHAN_PROXY_SECRET; else process.env.STACKCHAN_PROXY_SECRET = prior; });

  // Only the edge sees synthetic LAN peers. All traffic stays on loopback.
  const host = '127.0.0.1';
  const bluePeer = req.socket.remoteAddress;
  const greenPeer = req.headers.host.split(':')[0];
  let peer = bluePeer;
  const createServer = http.createServer;
  const edgeServer = t.mock.method(http, 'createServer', (...args) => createServer(...args).on('connection', (socket) => {
    Object.defineProperty(socket, 'remoteAddress', { value: peer });
  }));
  const edge = createSupervisorEdgeProxy({ port: 0, proxySecret, logger: {} });
  edgeServer.mock.restore();
  const { port } = await edge.start();
  t.after(() => edge.close());
  const controlToken = randomUUID();
  const options = { port: 0, logger: {}, lanPresenceProbe: false, controlToken, lanUrl: `http://${greenPeer}:${port}` };
  const sessions = [];
  const blue = createStackChanGateway({
    ...options, defaultSessionId: 'active',
    hubClient: { fetchScreenAttachment: async (_path, sessionId) => {
      sessions.push(sessionId);
      return new Response(png, { headers: { 'x-hub-screen-session': 'authorized' } });
    } },
  });
  const blueAddr = await blue.start();
  t.after(() => blue.stop());
  edge.setTarget(blueAddr);
  const connect = async (deviceId) => {
    const ws = new WebSocket(`ws://${host}:${port}/ws?deviceId=${deviceId}&token=${controlToken}`);
    t.after(() => ws.close());
    await once(ws, 'open');
    return ws;
  };
  const device = await connect('blue');
  const discovered = Promise.withResolvers();
  const frames = [];
  const previews = [];
  const read = async (path, headers = {}) => {
    const request = http.get({ host, port, path, headers, agent: false });
    const [res] = await once(request, 'response');
    const bytes = Buffer.concat(await res.toArray());
    frames.push({ status: res.statusCode, bytes });
  };
  device.onmessage = async ({ data }) => {
    const { type, payload } = JSON.parse(data);
    if (type !== 'mcp') return;
    const reply = (result) => device.send(JSON.stringify({ type, payload: { jsonrpc: '2.0', id: payload.id, result } }));
    if (payload.method === 'tools/list') {
      reply({ tools: [{ name: 'self.screen.show_image' }] });
      discovered.resolve();
    } else if (payload.method === 'tools/call' && payload.params.name === 'self.screen.show_image') {
      const args = payload.params.arguments;
      previews.push({ clear: args.clear, duration: args.duration_ms, hasFrame: Boolean(args.url) });
      const acknowledge = () => reply({ content: [{ type: 'text', text: 'true' }] });
      if (args.clear) return acknowledge();
      const frame = new URL(args.url);
      assert.equal(frame.port, String(port));
      assert.match(frame.pathname, /^\/screen-image\/[a-f0-9]{48}$/);
      peer = greenPeer;
      await read(frame.pathname, { 'x-stackchan-client-ip': bluePeer });
      peer = bluePeer;
      await read(frame.pathname, { 'x-forwarded-for': bluePeer });
      await read(frame.pathname);
      await read(frame.pathname);
      acknowledge();
    }
  };
  device.send(JSON.stringify({ type: 'hello', version: 2, features: { mcp: true } }));
  await discovered.promise;
  const green = createStackChanGateway({
    ...options, getPreservedDevices: () => edge.getStats().devices.filter((d) => d.status === 'preserved'),
    forwardToDraining: (controlPath, payload) => forwardControlToDrainingChild({
      drainingBackend: edge.getDrainingTarget(), controlPath, payload, controlToken,
    }),
  });
  const greenAddr = await green.start();
  t.after(() => green.stop());
  const backends = [];
  for (const [name, gateway] of Object.entries({ blue, green })) {
    gateway.httpServer.on('request', (request) => {
      if (request.url.startsWith('/screen-image/')) backends.push(name);
    });
  }
  edge.setTarget(greenAddr);
  edge.setDrainingTarget(blueAddr);
  assert.equal(green.getActivityState().connectedDevices, 0);
  assert.equal(green.getStatus().connectedDevices[0].preservedOnDrainingChild, true);
  const body = { url: '/api/attachments/fixture/preview.png', sessionId: 'authorized' };
  peer = host;
  const external = await fetch(`http://${host}:${port}/control/show-image`, {
    method: 'POST', headers: { connection: 'close', authorization: `Bearer ${controlToken}`, 'x-stackchan-drain-forward': '1' },
    body: JSON.stringify({ ...body, __drainForwarded: true }),
  });
  assert.equal((await external.json()).code, 'IMAGE_ATTACHMENT_DENIED');
  const show = (payload) => executeConnectorCommand('device_show_image', payload, green);
  assert.equal((await show({ url: body.url })).code, 'IMAGE_ATTACHMENT_DENIED');
  assert.equal((await show(body)).displayed, true);
  peer = greenPeer;
  await connect('green');
  const publicUrl = `https://${address}/preview.png`;
  t.mock.method(https, 'get', (target, options, done) => {
    if (target.pathname === '/report') {
      assert.equal(options.agent, false);
      assert.equal(options.headers.Accept, 'text/html,text/plain');
      done(response([Buffer.from('<p>Report</p>')], { 'content-type': 'text/html' }));
    } else {
      assert.equal(target.href, publicUrl);
      done(response([png]));
    }
    return new EventEmitter();
  });
  assert.deepEqual(await show({ url: publicUrl, durationSec: 30, deviceId: 'blue' }),
    { ok: true, displayed: true, cleared: false, durationSec: 30 });
  assert.equal((await show({ clear: true, deviceId: 'blue' })).cleared, true);
  assert.deepEqual(previews, [
    { clear: false, duration: 10000, hasFrame: true },
    { clear: false, duration: 30000, hasFrame: true },
    { clear: true, duration: 10000, hasFrame: false },
  ]);
  assert.deepEqual(sessions, ['active', 'active', 'authorized']);
  assert.deepEqual(backends, ['blue', 'blue', 'blue', 'blue', 'green', 'blue', 'blue', 'blue']);
  assert.deepEqual(frames.map((f) => f.status), [404, 404, 200, 404, 404, 404, 200, 404]);
  for (const { bytes } of frames.filter((f) => f.status === 200)) {
    assert.equal(bytes.length, 153612);
    assert.equal(bytes.toString('ascii', 0, 4), 'SCIM');
    assert.equal(bytes.readUInt16LE(12 + (120 * 320 + 160) * 2), 0xf800);
  }
  const push = (payload) => executeConnectorCommand('screen_push', {
    target: 'stackchan', deviceId: edge.getStats().devices.find((d) => d.status === 'preserved').deviceId, ...payload,
  }, green);
  assert.equal((await push({ kind: 'image', ...body })).displayed, true);
  assert.equal((await push({ kind: 'card', title: 'Status', bullets: ['Ready'] })).displayed, true);
  assert.equal((await push({ kind: 'webpage', url: `https://${address}/report` })).displayed, true);
  assert.equal((await push({ clear: true })).cleared, true);
  assert.deepEqual(frames.slice(-8).map((f) => f.status), [404, 404, 200, 404, 404, 404, 200, 404]);
  assert.equal(frames.at(-2).bytes.toString('ascii', 0, 4), 'SCIM');
});

test('SCIM header, RGB565 native byte order, transparency and exact length', () => {
  const pixels = Buffer.alloc(320 * 240 * 4);
  pixels.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0]);
  const frame = encodeFrame(pixels);
  assert.equal(frame.length, 153612);
  assert.equal(frame.subarray(0, 20).toString('hex'), '5343494d01004001f000000000f8e0071f000000');
  assert.throws(() => encodeFrame(pixels.subarray(1)), /TRANSCODE_FAILED/);
});

test('ffmpeg letterboxes a square PNG and rejects truncated data', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, async () => {
  const frame = await convertImage(png);
  for (const x of [0, 39, 40, 279, 280, 319]) {
    assert.equal(frame.readUInt16LE(12 + (120 * 320 + x) * 2), x >= 40 && x <= 279 ? 0xf800 : 0);
  }
  await assert.rejects(convertImage(png.subarray(0, 12)), /TRANSCODE_FAILED/);
});

test('early stdin EPIPE still requires a clean ffmpeg exit and exact first frame', async () => {
  const run = (code, error, size = 307200) => (_bin, _args, _opts, done) => {
    const stdin = new EventEmitter();
    stdin.end = () => {
      stdin.emit('error', Object.assign(new Error(code), { code }));
      queueMicrotask(() => done(error, Buffer.alloc(size)));
    };
    return { stdin };
  };
  assert.equal((await convertImage(png, run('EPIPE', null))).length, 153612);
  assert.equal((await convertImage(png, run('EOF', null))).length, 153612);
  for (const runner of [run('EPIPE', new Error('decode failed')), run('EPIPE', null, 1), run('EIO', null)]) {
    await assert.rejects(convertImage(png, runner), /TRANSCODE_FAILED/);
  }
});

test('real multi-frame GIF larger than the pipe buffer yields a preview', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, async () => {
  const gif = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=3',
    '-threads', '1', '-f', 'gif', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(gif.status, 0, gif.stderr.toString());
  assert.ok(gif.stdout.length > 65536);
  const frame = await convertImage(gif.stdout);
  assert.equal(frame.length, 153612);
  assert.ok(frame.subarray(12).some((byte) => byte));
});

function fetchFrame(store, id, overrides = {}) {
  const res = { writeHead(status) { this.status = status; return this; }, end(data) { this.data = data; } };
  store.serve({ ...req, url: `/screen-image/${id}`, ...overrides }, res);
  return res;
}

test('one-use frames require the direct LAN peer; stale and excess frames fail closed', () => {
  let now = 0;
  const store = createFrameStore(() => now);
  const put = () => store.put(png, req.socket.remoteAddress);
  const id = put();
  for (const override of [{ method: 'HEAD' }, { socket: { remoteAddress: '192.168.1.4' } },
    { headers: { ...req.headers, 'x-forwarded-for': '192.168.1.3' } }]) assert.equal(fetchFrame(store, id, override).status, 404);
  assert.equal(fetchFrame(store, id).data, png);
  assert.equal(fetchFrame(store, id).status, 404);
  const ids = Array.from({ length: 4 }, put);
  assert.throws(put, /IMAGE_BUSY/);
  now = 60_000;
  assert.equal(fetchFrame(store, ids[0]).status, 404);
  assert.equal(fetchFrame(store, put()).status, 200);
  store.close();
});

test('trusted supervisor preserves LAN peer and uses a private IPv4 fallback for mDNS; unresolved origins fail before fetch', async (t) => {
  const prior = process.env.STACKCHAN_PROXY_SECRET;
  t.after(() => { if (prior === undefined) delete process.env.STACKCHAN_PROXY_SECRET; else process.env.STACKCHAN_PROXY_SECRET = prior; });
  const secret = 'test-screen-proxy-value';
  process.env.STACKCHAN_PROXY_SECRET = secret;
  const headers = { host: 'hub.local', 'x-stackchan-proxy-auth': secret, 'x-stackchan-client-ip': req.socket.remoteAddress };
  const socket = { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', localPort: 32123 };
  const device = { conn: { req: { headers, socket } }, mcpTools: new Set(['self.screen.show_image']) };
  let calls = 0;
  const run = (lanUrl) => createScreenImage({
    selectTargetDevices: () => [device], lanUrl,
    load: () => { calls++; return png; }, convert: () => Buffer.alloc(153612),
    callDeviceMcp: (_device, _name, args) => {
      assert.match(args.url, /^http:\/\/192\.168\.1\.2:18790\/screen-image\//);
      return true;
    },
  }).showImage({ url });
  const lan = 'http://192.168.1.2:18790';
  assert.equal((await run(lan)).ok, true);
  assert.equal((await run('http://203.0.113.2:18790')).code, 'IMAGE_LAN_REQUIRED');
  headers.host = '';
  assert.equal((await run('')).code, 'IMAGE_LAN_REQUIRED');
  assert.equal((await run('invalid')).code, 'IMAGE_LAN_REQUIRED');
  headers['x-stackchan-proxy-auth'] = 'wrong';
  assert.equal((await run(lan)).code, 'IMAGE_LAN_REQUIRED');
  assert.equal(calls, 1);
});

test('empty device vision URL and absent connection yield a LAN error without fetching', async () => {
  const device = { conn: { req: { headers: {}, socket: req.socket } }, mcpTools: new Set(['self.screen.show_image']) };
  const gateway = createScreenImage({ selectTargetDevices: () => [device], load: assert.fail });
  assert.equal((await gateway.showImage({ url })).code, 'IMAGE_LAN_REQUIRED');
  delete device.conn;
  assert.equal((await gateway.showImage({ url })).code, 'IMAGE_LAN_REQUIRED');
});

test('only confirmed firmware success displays; legacy, corrupt and negative receipts are failures', async () => {
  const device = { mcpTools: new Set(), conn: { req } };
  let downloads = 0, calls = 0;
  const gateway = createScreenImage({
    selectTargetDevices: () => [device],
    load: async () => { downloads++; return png; },
    convert: () => encodeFrame(Buffer.alloc(320 * 240 * 4)),
    async callDeviceMcp(target, name, args) {
      calls++;
      assert.equal(target, device);
      assert.equal(name, 'self.screen.show_image');
      if (args.clear) assert.equal(args.url, undefined);
      else {
        assert.equal(args.duration_ms, 10000);
        assert.match(args.url, /^http:\/\/192\.168\.1\.2:18790\/screen-image\/[a-f0-9]{48}$/);
        assert.equal(fetchFrame(gateway, args.url.split('/').at(-1)).data.length, 153612);
      }
      return { content: [{ type: 'text', text: calls === 1 ? 'false' : 'true' }] };
    },
  });
  assert.equal((await gateway.showImage({ url })).code, 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED');
  assert.equal(downloads, 0);
  device.mcpTools.add('self.screen.show_image');
  assert.equal((await gateway.showImage({ url })).ok, false);
  assert.equal((await gateway.showImage({ url })).displayed, true);
  assert.equal((await gateway.showImage({ clear: true })).cleared, true);
  assert.equal(downloads, 2);
  const broken = createScreenImage({ selectTargetDevices: () => [device], load: () => Buffer.alloc(1), callDeviceMcp: assert.fail });
  assert.equal((await broken.showImage({ url })).code, 'IMAGE_INVALID_DATA');
});

function previews(t, respond = () => true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const devices = ['a', 'b'].map(id => ({ id, conn: { req }, mcpTools: new Set(['self.screen.show_image']) }));
  const calls = [], warnings = [];
  const selectTargetDevices = id => devices.filter(d => !id || d.id === id);
  const screenImage = createScreenImage({
    selectTargetDevices, load: () => png, convert: () => Buffer.alloc(153612),
    retryDelaysMs: [10, 20], logger: { warn: (...args) => warnings.push(args) },
    callDeviceMcp(device, _tool, args) {
      calls.push([device.id, args.clear ? 'clear' : args.duration_ms]);
      return respond(args);
    },
  });
  const screens = createScreenTargets({ screenImage, selectTargetDevices, showImage: screenImage.showImage });
  t.after(() => { screenImage.close(); return screens.close(); });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  return { devices, calls, warnings, screenImage, screens, tick };
}

test('small-screen leases expire independently, ignore stale generations and do not hold rolling drain', async t => {
  const { devices, calls, screenImage, screens, tick } = previews(t);
  assert.equal((await screens.push({ target: 'stackchan', kind: 'image', deviceId: 'a', url })).durationSec, 10);
  screenImage.trackExternalPreview(devices[1]);
  assert.equal(screens.isActive(), false);
  await tick(6499);
  assert.deepEqual(calls, [['a', 10000]]);
  await tick(1);
  assert.deepEqual(calls.at(-1), ['b', 'clear']);
  await screenImage.showImage({ deviceId: 'a', url, durationSec: 30 });
  await tick(4000);
  assert.equal(calls.length, 3);
  await screens.interrupt('a');
  await tick(30000);
  assert.deepEqual(calls.slice(2), [['a', 30000], ['a', 'clear']]);
  assert.equal((await screenImage.showImage({ deviceId: 'a', url, durationSec: 31 })).code, 'IMAGE_INVALID_PARAMS');
});

test('interrupt and explicit clear join one serialized clear after a late display, including transient busy', async t => {
  const sent = Promise.withResolvers(), ack = Promise.withResolvers();
  let attempts = 0;
  const { calls, screenImage, screens, tick, warnings } = previews(t, args => {
    if (!args.clear) { sent.resolve(); return ack.promise; }
    if (++attempts === 1) throw new Error('IMAGE_BUSY');
    return attempts === 3;
  });
  const showing = screenImage.showImage({ deviceId: 'a', url });
  await sent.promise;
  const stopped = screens.interrupt('a');
  const clear = screenImage.showImage({ deviceId: 'a', clear: true });
  assert.equal(calls.length, 1);
  ack.resolve(true);
  assert.equal((await showing).ok, false);
  await tick(0);
  assert.equal(attempts, 1);
  await tick(10);
  assert.equal(attempts, 2);
  await tick(20);
  assert.equal((await clear).cleared, true);
  await stopped;
  await tick(60000);
  assert.equal(attempts, 3);
  assert.deepEqual(warnings, []);
});

test('a newer frame fences a queued clear and a disconnected socket cannot clear its replacement', async t => {
  const sent = Promise.withResolvers(), ack = Promise.withResolvers();
  const { devices, calls, screenImage, screens, tick } = previews(t, args => {
    if (args.clear) return true;
    sent.resolve();
    return ack.promise;
  });
  const old = screenImage.showImage({ deviceId: 'a', url });
  await sent.promise;
  const stopped = screens.interrupt('a');
  const next = screenImage.showImage({ deviceId: 'a', url, durationSec: 3 });
  ack.resolve(true);
  assert.equal((await old).ok, false);
  await stopped;
  assert.equal((await next).ok, true);
  assert.deepEqual(calls, [['a', 10000], ['a', 3000]]);
  await screens.interrupt('a', false);
  devices[0] = { ...devices[0] };
  screenImage.trackExternalPreview(devices[0]);
  await tick(3500);
  assert.equal(calls.length, 2);
  await tick(3000);
  assert.deepEqual(calls.slice(2), [['a', 'clear']]);
});

test('expiry retries are bounded and redacted; replacement, disconnect and close cancel retries', async t => {
  const { devices, calls, screenImage, screens, tick, warnings } = previews(t, args => {
    if (args.clear) throw new Error('sensitive URL');
    return true;
  });
  await screenImage.showImage({ deviceId: 'a', url, durationSec: 3 });
  await tick(3500);
  assert.deepEqual(calls.at(-1), ['a', 'clear']);
  await tick(10);
  assert.equal(warnings.length, 0);
  await tick(20);
  await tick(60000);
  assert.equal(calls.length, 4);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /sensitive/);
  for (const stop of [() => screenImage.showImage({ deviceId: 'a', url }), () => screens.interrupt('a', false), () => screenImage.close()]) {
    screenImage.trackExternalPreview(devices[0]);
    await tick(6500);
    await stop();
    const count = calls.length;
    await tick(1000);
    assert.equal(calls.length, count);
  }
  await tick(60000);
  assert.equal(warnings.length, 1);
});

test('stdio advertises robot.show_image and forwards only to authenticated control', async () => {
  const tool = MCP_TOOLS.find(tool => tool.name === 'robot.show_image');
  assert.deepEqual(tool.inputSchema.properties.durationSec, { type: 'integer', minimum: 3, maximum: 30, default: 10 });
  const client = createHttpControlClient({ controlToken: 'test', fetchImpl: async (path, init) => {
    assert.ok(path.endsWith('/control/show-image'));
    assert.equal(init.headers.Authorization, 'Bearer test');
    assert.deepEqual(JSON.parse(init.body), { url });
    return Response.json({ ok: true, displayed: true });
  } });
  assert.equal((await client.showImage({ url })).displayed, true);
});
