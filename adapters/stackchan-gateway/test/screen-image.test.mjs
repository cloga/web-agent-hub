import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { createFrameStore, createScreenImage, encodeFrame, convertImage, loadImage, publicAddress } from '../src/screenImage.mjs';
import { createHubClient } from '../src/hubClient.mjs';
import { createHttpControlClient, MCP_TOOLS } from '../src/mcpServer.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAKklEQVR4nO3NQQ0AAAjEMEjw75gEE9yvE7D2VrYJ/wEAAAAAAAAAAMBbBwOEAXu0pSyZAAAAAElFTkSuQmCC', 'base64');
const url = 'https://img.example/pic.png';
const address = '93.184.216.34';
const resolve = async () => [{ address }];
const response = (chunks, headers = {}, statusCode = 200) => Object.assign(Readable.from(chunks), { headers, statusCode });
const req = { headers: { host: '192.168.1.2:18790' }, socket: { remoteAddress: '192.168.1.3' }, method: 'GET' };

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
  const path = '/api/attachments/me/abc.png';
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
  session = 'current';
  assert.deepEqual(await load(path, 'current'), png);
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
  store.close();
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
        assert.equal(args.duration_ms, 15000);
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

test('stdio advertises robot.show_image and forwards only to authenticated control', async () => {
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'robot.show_image'));
  const client = createHttpControlClient({ controlToken: 'test', fetchImpl: async (path, init) => {
    assert.ok(path.endsWith('/control/show-image'));
    assert.equal(init.headers.Authorization, 'Bearer test');
    assert.deepEqual(JSON.parse(init.body), { url });
    return Response.json({ ok: true, displayed: true });
  } });
  assert.equal((await client.showImage({ url })).displayed, true);
});
