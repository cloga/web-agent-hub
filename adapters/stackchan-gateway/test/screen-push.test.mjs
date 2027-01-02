import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHomeAssistantClient } from '../src/homeAssistant.mjs';
import { createTvScreenCast } from '../src/tvScreenCast.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { createSupervisorEdgeProxy } from '../src/supervisorProxy.mjs';
import { buildRollingUpdatePayload } from '../src/supervisorDrain.mjs';
import { createScreenImage, convertImage } from '../src/screenImage.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const path = '/api/attachments/fixture/page.png';
const image = { kind: 'image', url: path, sessionId: 'current' };
const lan = (last) => [10, 0, 0, last].join('.');
const lanUrl = `http://${lan(1)}:8080`;
const renderer = () => `media_player.${randomBytes(6).toString('hex')}`;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const attachment = async () => new Response(png, { headers: { 'x-hub-screen-session': 'current' } });

function fixture(t) {
  const calls = [];
  const devices = [{ entityId: renderer(), state: 'idle', name: 'DLNA' }];
  const homeAssistant = {
    isEnabled: () => true, getStatus: () => ({}),
    async listDevices() { return { ok: true, devices }; },
    async callService(domain, service, data) {
      calls.push({ domain, service, data });
      return { ok: true };
    },
  };
  const stage = createStageHub();
  const gateway = createStackChanGateway({ port: 0, logger: {}, lanPresenceProbe: false, lanUrl,
    homeAssistant, stageHub: stage, hubClient: { fetchScreenAttachment: attachment } });
  t.after(() => gateway.stop());
  const push = (payload) => executeConnectorCommand('screen_push', payload, gateway);
  return { push, stage, calls, homeAssistant, devices, gateway };
}

function read(serve, url, method = 'GET', remoteAddress = lan(2), headers = {}) {
  const res = { writeHead(status, headers) { Object.assign(this, { status, headers }); return this; }, end(data) { this.data = data; } };
  serve({ method, url, socket: { remoteAddress }, headers: { host: new URL(lanUrl).host, ...headers } }, res);
  return res;
}

test('explicit routes only; unsupported hardware, offline Stage, unavailable DLNA and invalid overrides never fall back', async (t) => {
  const { push, devices, calls } = fixture(t);
  for (const args of [{}, { target: 'auto' }, { target: 'stage', playerEntityId: renderer() }, { target: ['tv'] },
    { target: 'tv', kind: 'image', clear: true }, { target: 'tv', durationSec: 601 }]) {
    assert.equal((await push({ clear: true, ...args })).code, 'SCREEN_INVALID_PARAMS');
  }
  assert.equal((await push({ target: 'stackchan', ...image })).code, 'IMAGE_DEVICE_OFFLINE');
  assert.equal((await push({ target: 'stage', ...image })).code, 'STAGE_OFFLINE');
  const screen = createScreenImage({ selectTargetDevices: () => [{}] });
  const { createScreenTargets } = await import('../src/screenTargets.mjs');
  const registry = createScreenTargets({ screenImage: screen, showImage: screen.showImage });
  assert.equal((await registry.push({ target: 'stackchan', kind: 'card', title: 'Status' })).code, 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED');
  devices[0].state = 'unavailable';
  assert.equal((await push({ target: 'tv', ...image })).code, 'TV_OFFLINE');
  devices[0].state = 'off';
  assert.equal((await push({ target: 'tv', ...image })).code, 'TV_OFFLINE');
  Object.assign(devices[0], { state: 'idle', isAdb: true, protected: true });
  assert.equal((await push({ target: 'tv', ...image })).code, 'TV_DLNA_UNAVAILABLE');
  devices[0].isAdb = false;
  assert.equal((await push({ target: 'tv', ...image, playerEntityId: renderer() })).ok, false);
  assert.deepEqual(calls, []);
});

const sleeping = { entityId: 'media_player.demo_dian_shi', state: 'unavailable' };
const adb = { entityId: 'media_player.android_tv_demo', state: 'paused', isAdb: true };
const preview = { target: 'tv', ...image };
const flush = () => new Promise(setImmediate);

function adbReply(data, status = 0) {
  const receipt = /wah-tv:[a-f0-9-]+:/.exec(data.command)?.[0];
  return { service_response: { [data.entity_id]: { adb_response: `${receipt}${status}` } } };
}

test('DLNA discovery distinguishes localized, capable and pinned offline players from missing renderers', async t => {
  const { push, devices, calls } = fixture(t);
  for (const item of [sleeping, { entityId: renderer(), state: 'off', name: '电视' },
    { entityId: renderer(), state: 'unknown', supportsPlayMedia: true }]) {
    devices[0] = item;
    const result = await push(preview);
    assert.equal(projectConnectorCommandResult('screen_push', result).code, 'TV_OFFLINE');
    assert.equal((await push({ ...preview, playerEntityId: renderer() })).code, 'TV_DLNA_UNAVAILABLE');
  }
  devices[0] = { entityId: renderer(), state: 'off' };
  assert.equal((await push({ ...preview, playerEntityId: devices[0].entityId })).code, 'TV_OFFLINE');
  devices.push({ ...adb, state: 'off' }, { ...sleeping, entityId: 'media_player.xiaomi_mitv_demo', supportsPlayMedia: true });
  assert.equal((await push(preview)).code, 'TV_DLNA_UNAVAILABLE');
  assert.deepEqual(calls, []);
});

test('DLNA wake refreshes HA through its states cache and plays only the requested renderer after acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls = [], logs = [];
  let reads = 0;
  const homeAssistant = createHomeAssistantClient({ baseUrl: lanUrl, token: 'fixture', denyKeywords: '',
    async fetchImpl(url, init) {
      if (url.endsWith('/api/states')) {
        reads++;
        return Response.json([
          { entity_id: adb.entityId, state: adb.state, attributes: { adb_response: '' } },
          { entity_id: 'media_player.other_dlna', state: 'idle' },
          { entity_id: sleeping.entityId, state: reads < 3 ? 'unavailable' : 'idle', attributes: { supported_features: 512 } },
        ]);
      }
      const data = JSON.parse(init.body);
      calls.push({ url, data });
      return Response.json(data.command ? adbReply(data, calls.length === 1 ? 1 : 0) : []);
    } });
  const cast = createTvScreenCast({ homeAssistant, lanUrl, fetchAttachment: attachment, normalize: async () => png,
    logger: { info: (...args) => logs.push(args) }, dlnaWakeEnabled: true,
    dlnaWakePackages: ['bad.app;exit', 'demo.one', 'bad app', 'demo.two', 'demo.three'] });
  t.after(() => cast.close());
  const pending = cast.cast({ ...preview, playerEntityId: sleeping.entityId });
  await flush();
  assert.deepEqual(calls.map(c => c.data.entity_id), [adb.entityId, adb.entityId]);
  for (const [i, pkg] of ['demo.one', 'demo.two'].entries()) {
    assert.ok(calls[i].url.endsWith('/androidtv/adb_command?return_response'));
    assert.ok(calls[i].data.command.startsWith(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1;`));
  }
  t.mock.timers.tick(900);
  await flush();
  assert.equal(reads, 2);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(900);
  await flush();
  assert.equal(reads, 3);
  assert.equal((await pending).displayed, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].data.entity_id, sleeping.entityId);
  assert.deepEqual(logs, [['[screen_push] TV_DLNA_WOKEN_VIA_ADB']]);
});

test('DLNA wake skips clear, opt-out, unsafe packages, failed discovery and ambiguous or ineligible ADB', async t => {
  const { homeAssistant, calls, devices } = fixture(t);
  const run = async (options = {}, request = preview) => {
    const cast = createTvScreenCast({ homeAssistant, lanUrl, dlnaWakeEnabled: true, ...options });
    try { return (await cast.cast(request)).code; } finally { await cast.close(); }
  };
  devices.splice(0, 1, sleeping, adb);
  assert.equal(await run({}, { target: 'tv', kind: 'clear' }), 'TV_OFFLINE');
  assert.equal(await run({ dlnaWakeEnabled: false }), 'TV_OFFLINE');
  assert.equal(await run({ lanUrl: '' }), 'TV_OFFLINE');
  assert.equal(await run({ dlnaWakePackages: ['bad.app&more', 'bad.app\nmore', 'bad.1', 'bad', null] }), 'TV_OFFLINE');
  for (const candidate of [{ protected: true }, { state: 'off' }, { state: 'unavailable' }, { isAdb: false }]) {
    devices[1] = { ...adb, ...candidate };
    assert.equal(await run(), 'TV_OFFLINE');
  }
  devices.splice(1, 1, adb, { ...adb, entityId: 'media_player.second' });
  assert.equal(await run(), 'TV_OFFLINE');
  assert.equal(await run({}, { ...preview, playerEntityId: adb.entityId }), 'TV_DLNA_UNAVAILABLE');
  devices[2] = { ...devices[2], protected: true };
  assert.equal(await run(), 'TV_OFFLINE');
  homeAssistant.listDevices = async () => ({ ok: false, devices: [adb] });
  assert.equal(await run(), 'TV_OFFLINE');
  homeAssistant.listDevices = async () => { throw new Error('unreachable'); };
  assert.equal(await run(), 'TV_OFFLINE');
  homeAssistant.isEnabled = () => false;
  assert.equal(await run(), 'TV_DLNA_UNAVAILABLE');
  assert.deepEqual(calls, []);
});

test('DLNA wake caps launches at four and never treats a missing receipt as success', async t => {
  const { homeAssistant, devices, calls } = fixture(t);
  devices.splice(0, 1, adb);
  homeAssistant.callService = async (_, service, data) => {
    calls.push(service);
    return { ok: true, data: calls.length === 4 ? {} : adbReply(data, 1) };
  };
  const cast = createTvScreenCast({ homeAssistant, lanUrl, dlnaWakeEnabled: true,
    dlnaWakePackages: ['demo.a', 'demo.b', 'demo.c', 'demo.d', 'demo.e'] });
  t.after(() => cast.close());
  assert.equal((await cast.cast(preview)).code, 'TV_DLNA_UNAVAILABLE');
  assert.deepEqual(calls, Array(4).fill('adb_command'));
});

test('DLNA wake bounds stalled launches and rediscovery, preserving offline versus absent receipts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const stall of ['launch', 'poll', 'none']) {
    const devices = stall === 'poll' ? [adb] : [adb, sleeping];
    let launches = 0, reads = 0;
    const homeAssistant = {
      isEnabled: () => true,
      async listDevices() {
        if (++reads > 1 && stall === 'poll') return new Promise(() => {});
        return { ok: true, devices };
      },
      async callService(_, service, data) {
        launches++;
        if (stall === 'launch') return new Promise(() => {});
        return { ok: true, data: adbReply(data) };
      },
    };
    const cast = createTvScreenCast({ homeAssistant, lanUrl, dlnaWakeEnabled: true, dlnaWakePackages: ['demo.tv'] });
    const pending = cast.cast(preview);
    await flush();
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(900); await flush(); }
    assert.equal((await pending).code, stall === 'poll' ? 'TV_DLNA_UNAVAILABLE' : 'TV_OFFLINE');
    assert.equal(launches, 1);
    assert.equal(reads, stall === 'launch' ? 1 : stall === 'poll' ? 2 : 5);
    await cast.close();
  }
});

test('DLNA wake ignores late rediscovery after replacement or close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const replace of [false, true]) {
    const late = Promise.withResolvers();
    const calls = [];
    let reads = 0;
    const online = { ...sleeping, state: 'idle', supportsPlayMedia: true };
    const homeAssistant = {
      isEnabled: () => true,
      async listDevices() {
        if (++reads === 2) return late.promise;
        return { ok: true, devices: reads === 1 ? [adb, sleeping] : [online] };
      },
      async callService(_, service, data) {
        calls.push(service);
        return { ok: true, data: service === 'adb_command' ? adbReply(data) : [] };
      },
    };
    const cast = createTvScreenCast({ homeAssistant, lanUrl, dlnaWakeEnabled: true, dlnaWakePackages: ['demo.tv'],
      fetchAttachment: attachment, normalize: async () => png });
    const pending = cast.cast(preview);
    await flush();
    t.mock.timers.tick(900);
    await flush();
    assert.equal(reads, 2);
    if (replace) assert.equal((await cast.cast(preview)).displayed, true);
    else await cast.close();
    late.resolve({ ok: true, devices: [online] });
    assert.equal((await pending).ok, false);
    await flush();
    assert.deepEqual(calls, replace ? ['adb_command', 'play_media'] : ['adb_command']);
    await cast.close();
  }
});

test('image titles are optional metadata on every route and checked before shared TV publication', async (t) => {
  const { push, stage, calls } = fixture(t);
  for (const [target, code] of [['stackchan', 'IMAGE_DEVICE_OFFLINE'], ['stage', 'STAGE_OFFLINE']]) {
    assert.equal((await push({ target, ...image, title: 'a'.repeat(120) })).code, code);
  }
  for (const title of ['', ' ', 42, 'x'.repeat(121), 'a\nb', 'a\x80b']) {
    assert.equal((await push({ target: 'tv', ...image, title })).code, 'SCREEN_INVALID_PARAMS');
  }
  assert.equal((await push({ target: 'tv', ...image, title: 'password: fixture' })).code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
  assert.deepEqual(calls, []);
  stage.attachClient({ readyState: 'open', sendJson() {} });
  assert.equal((await push({ target: 'stage', ...image, title: 'Preview' })).ok, true);
  assert.equal(stage.getState().title, 'Preview');
  assert.equal((await push({ target: 'stage', ...image, title: 'bad\ncaption' })).code, 'SCREEN_INVALID_PARAMS');
  assert.equal(stage.getState().title, 'Preview');
  assert.equal((await push({ target: 'stage', ...image })).ok, true);
  assert.equal(stage.getState().title, '');
});

test('TV and Stage block nonpublic URLs and a mismatched session acknowledgement before publishing', async (t) => {
  const { push, stage, calls } = fixture(t);
  stage.attachClient({ readyState: 'open', sendJson() {} });
  for (const target of ['tv', 'stage']) {
    for (const host of [lan(2), '[::1]']) {
      const result = await push({ target, kind: 'image', url: `http://${host}/image` });
      assert.equal(result.code, 'IMAGE_BLOCKED_ADDRESS');
      assert.equal(result.displayed, false);
    }
    assert.equal((await push({ target, ...image, sessionId: 'different' })).code, 'IMAGE_ATTACHMENT_DENIED');
  }
  assert.equal(stage.getState().kind, 'idle');
  assert.deepEqual(calls, []);
});

test('Stage uses authenticated in-memory media, replaces it with Markdown and clears only its own preview', async (t) => {
  const { stage, push } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stage.attachClient({ readyState: 'open', sendJson() {} });
  assert.equal((await push({ target: 'stage', ...image, durationSec: 5 })).displayed, true);
  const { url } = stage.getState();
  assert.match(url, /^\/stage\/media\/[a-f0-9]{48}\.png$/);
  const get = () => read(stage.serveMediaFile.bind(null, url.split('/').at(-1)), url);
  assert.deepEqual(get().data, png);
  const card = { target: 'stage', kind: 'card', title: 'Summary', body: 'Status', bullets: ['Ready'], durationSec: 8 };
  assert.equal((await push(card)).displayed, true);
  assert.equal(get().status, 404);
  t.mock.timers.tick(5000);
  assert.equal(stage.getState().kind, 'markdown');
  assert.match(stage.getState().text, /Status[\s\S]*- Ready/);
  t.mock.timers.tick(3000);
  assert.equal(stage.getState().kind, 'idle');
  await push(card);
  stage.show({ kind: 'markdown', text: 'New content' });
  t.mock.timers.tick(8000);
  assert.equal(stage.getState().text, 'New content');
  assert.equal((await push({ target: 'stage', clear: true })).cleared, true);
  assert.equal(stage.getState().kind, 'idle');
});

test('Stage drops an undelivered preview when the last client disconnects during broadcast', async (t) => {
  const { stage, push } = fixture(t);
  stage.attachClient({ readyState: 'open', sendJson({ state }) {
    if (state.kind === 'image') throw new Error('Disconnected');
  } });
  assert.equal((await push({ target: 'stage', ...image })).code, 'STAGE_FAILED');
  assert.equal(stage.getState().kind, 'idle');
  assert.equal(stage.getState().url, '');
});

test('DLNA frame supports bounded LAN re-reads, replacement, timed and explicit stop, and failed playback cleanup', async (t) => {
  const { homeAssistant, calls } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tv = createTvScreenCast({ homeAssistant, lanUrl, fetchAttachment: attachment, normalize: async () => png });
  t.after(() => tv.close());
  const push = (durationSec) => tv.cast({ target: 'tv', ...image, durationSec });
  const frame = () => new URL(calls.at(-1).data.media_content_id).pathname;
  assert.equal((await push(5)).ok, true);
  const first = frame();
  assert.match(first, /^\/tv-screen-image\/[a-f0-9]{48}\.jpg$/);
  assert.equal(calls[0].data.media_content_type, 'image/jpeg');
  assert.equal(calls[0].domain, 'media_player');
  assert.equal(read(tv.serve, first, 'HEAD').data, undefined);
  assert.equal(read(tv.serve, first, 'HEAD').headers['Content-Length'], png.length);
  for (let n = 0; n < 2; n++) assert.deepEqual(read(tv.serve, first).data, png);
  for (const host of ['::1', '203.0.113.5']) assert.equal(read(tv.serve, first, 'GET', host).status, 404);
  assert.equal(read(tv.serve, first, 'GET', lan(2), { forwarded: 'for=unknown' }).status, 404);
  assert.equal(read(tv.serve, first, 'POST').status, 404);
  assert.equal((await push(10)).ok, true);
  const second = frame();
  assert.equal(read(tv.serve, first).status, 404);
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(read(tv.serve, second).status, 404);
  assert.deepEqual(calls.map((c) => c.service), ['play_media', 'play_media', 'media_stop']);
  await push(600);
  const third = frame();
  t.mock.timers.tick(61000);
  assert.equal(read(tv.serve, third).status, 404);
  assert.equal((await tv.cast({ target: 'tv', kind: 'clear' })).cleared, true);
  t.mock.timers.tick(600000);
  assert.equal(calls.length, 5);
  await push(5);
  homeAssistant.getEntityState = async () => ({ ok: true, entity: { attributes: { media_content_id: 'other' } } });
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(calls.length, 6, 'a later media source must not be stopped');
  await push(5);
  homeAssistant.getEntityState = async () => ({ ok: false });
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(calls.length, 7, 'a failed state refresh must not stop unverified playback');
  await push(60);
  const revoked = frame();
  assert.equal((await tv.cast({ target: 'tv', kind: 'clear' })).cleared, true);
  assert.equal(read(tv.serve, revoked).status, 404);
  homeAssistant.callService = async (_domain, _service, data) => { calls.push({ data }); return { ok: false }; };
  const failure = await push(60);
  assert.equal(failure.ok, false);
  assert.notEqual(failure.displayed, true);
  assert.equal(read(tv.serve, frame()).status, 404);
});

test('offline renderer produces deterministic, bounded frames with literal filter syntax', { skip: !hasFfmpeg }, async () => {
  const { renderCard, normalizeTvImage } = await import('../src/screenRenderer.mjs');
  const card = { title: 'Status', subtitle: 'Update', markdown: '%{localtime} : [] ; , \\\' '.repeat(60), footer: 'End' };
  const dimensions = (data) => {
    const out = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', 'pipe:0'], { input: data });
    return JSON.parse(out.stdout).streams[0];
  };
  const large = await renderCard(card, 'tv');
  assert.deepEqual(dimensions(large), { codec_name: 'mjpeg', width: 1920, height: 1080 });
  assert.deepEqual(await renderCard(card, 'tv'), large);
  const small = await renderCard(card, 'stackchan');
  assert.deepEqual(dimensions(small), { codec_name: 'mjpeg', width: 320, height: 240 });
  const rgb = await convertImage(small);
  assert.equal(rgb.length, 153612);
  assert.ok(new Set(rgb.subarray(12)).size > 20);
  assert.deepEqual(dimensions(await normalizeTvImage(png)), dimensions(large));
});

test('DLNA card stays readable through the edge after cutover; receipt does not include frame URL', { skip: !hasFfmpeg }, async (t) => {
  const { gateway, calls, push } = fixture(t);
  const secret = randomBytes(24).toString('hex');
  const prior = process.env.STACKCHAN_PROXY_SECRET;
  process.env.STACKCHAN_PROXY_SECRET = secret;
  t.after(() => { if (prior === undefined) delete process.env.STACKCHAN_PROXY_SECRET; else process.env.STACKCHAN_PROXY_SECRET = prior; });
  const address = await gateway.start();
  const create = http.createServer;
  const mock = t.mock.method(http, 'createServer', (...args) => create(...args).on('connection', (socket) => {
    Object.defineProperty(socket, 'remoteAddress', { value: lan(2) });
  }));
  const edge = createSupervisorEdgeProxy({ port: 0, proxySecret: secret, logger: {} });
  mock.mock.restore();
  const { port } = await edge.start();
  t.after(() => edge.close());
  edge.setTarget(address);
  const result = await push({ target: 'tv', kind: 'card', title: 'Status', markdown: 'Ready' });
  assert.equal(result.ok, true);
  assert.equal(result.durationSec, 60);
  assert.ok(gateway.getActivityState().reasons.includes('screen_push'));
  const { media_content_id: url } = calls[0].data;
  const receipt = projectConnectorCommandResult('screen_push', { ...result, url, error: url });
  assert.equal(receipt.route, 'dlna');
  assert.ok(!JSON.stringify(receipt).includes(url));
  const get = async (method) => {
    const request = http.request({ host: address.address, port, method, path: new URL(url).pathname,
      headers: { host: new URL(lanUrl).host }, agent: false });
    request.end();
    const [res] = await once(request, 'response');
    assert.equal(res.statusCode, 200);
    return Buffer.concat(await res.toArray());
  };
  assert.equal((await get('HEAD')).length, 0);
  edge.setTarget(await fixture(t).gateway.start());
  const rolling = buildRollingUpdatePayload(edge, { hasChild: () => true, getPort: () => address.port, getState: () => ({}) });
  assert.equal(rolling.drainingBackend, null);
  assert.equal((await get('GET')).subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.equal((await push({ target: 'tv', clear: true })).cleared, true);
  assert.ok(!gateway.getActivityState().reasons.includes('screen_push'));
});
