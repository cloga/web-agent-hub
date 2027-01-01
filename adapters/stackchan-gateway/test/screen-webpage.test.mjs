import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createScreenTargets } from '../src/screenTargets.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { convertImage } from '../src/screenImage.mjs';

const page = { kind: 'webpage', url: 'https://public.example/article?lang=en' };
const address = '93.184.216.34';
const lan = (last) => [10, 0, 0, last].join('.');
const resolve = async () => [{ address }];
const reply = (text, type = 'text/html; charset=utf-8', headers = {}) =>
  Object.assign(Readable.from([Buffer.from(text)]), { statusCode: 200, headers: { 'content-type': type, ...headers } });
const redirect = (location) => Object.assign(reply(''), { statusCode: 302, headers: { location } });
const html = `<title>Report &amp; review</title><style>hidden</style><script>hidden</script>
  <noscript><p>hidden</p></noscript><p onclick="hidden('>')">Latest <b>news</b>.</p><p>Next update</p>`;
const thumbnail = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

test('webpage checks every address and pins each redirect, without attachment or credential access', async () => {
  const { loadWebpage } = await import('../src/screenWebpage.mjs');
  for (const url of ['file:///page', 'https://invalid@public.example/', '/api/attachments/a/b', 'http://localhost/']) {
    await assert.rejects(loadWebpage({ url }, { resolve, request: assert.fail }), /WEBPAGE_INVALID_URL/);
  }
  for (const host of [lan(2), [169, 254, 169, 254].join('.'), '[::1]']) {
    await assert.rejects(loadWebpage({ url: `https://${host}/` }, { request: assert.fail }), /WEBPAGE_BLOCKED_ADDRESS/);
  }
  const visited = [];
  const request = (url, pinned) => {
    visited.push([url.hostname, pinned]);
    return redirect('https://next.example/');
  };
  await assert.rejects(loadWebpage(page, { request, resolve: async (host) =>
    host === 'public.example' ? resolve() : [{ address }, { address: lan(2) }] }), /WEBPAGE_BLOCKED_ADDRESS/);
  assert.deepEqual(visited, [['public.example', address]]);
  visited.length = 0;
  await assert.rejects(loadWebpage(page, { resolve, request }), /WEBPAGE_TOO_MANY_REDIRECTS/);
  assert.equal(visited.length, 4);
  await assert.rejects(loadWebpage(page, { resolve, request: () => redirect('//invalid@next.example/') }), /WEBPAGE_INVALID_URL/);
});

test('one deadline stops a stalled resolver before it can open a socket', async (t) => {
  const { loadWebpage } = await import('../src/screenWebpage.mjs');
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.ok(ms > 0 && ms <= 10000);
    return controller.signal;
  });
  let resume;
  let calls = 0;
  const pending = loadWebpage(page, { resolve: () => new Promise((done) => { resume = done; }), request: () => { calls++; } });
  controller.abort();
  await assert.rejects(pending, /WEBPAGE_TIMEOUT/);
  resume([{ address }]);
  await new Promise(setImmediate);
  assert.equal(calls, 0);
});

test('page responses require bounded HTML or plain text, including absent or incorrect length', async () => {
  const { loadWebpage } = await import('../src/screenWebpage.mjs');
  const load = (res) => loadWebpage(page, { resolve, request: () => res });
  await assert.rejects(load(reply('x', 'text/html', { 'content-length': '1048577' })), /WEBPAGE_TOO_LARGE/);
  await assert.rejects(load(reply(Buffer.alloc(1048577))), /WEBPAGE_TOO_LARGE/);
  assert.equal((await load(reply(Buffer.alloc(1048576, 'x')))).body.length, 480);
  await assert.rejects(load(reply('invalid\0data')), /WEBPAGE_INVALID_DATA/);
  await assert.rejects(load(reply('x', 'text/html', { 'content-length': '2' })), /WEBPAGE_INVALID_DATA/);
  for (const type of ['', 'text/htmlx', 'application/json']) await assert.rejects(load(reply(html, type)), /WEBPAGE_INVALID_TYPE/);
  await assert.rejects(load(reply('<script>incomplete<p>hidden')), /WEBPAGE_INVALID_DATA/);
  const plain = await load(reply('Readable text. '.repeat(500), 'text/plain'));
  assert.equal(plain.title, 'public.example');
  assert.ok(plain.body.startsWith('Readable text.') && plain.body.length <= 480);
});

test('summary ignores active elements, comments, event attributes and malformed tails; metadata wins over lead text', async () => {
  const { loadWebpage } = await import('../src/screenWebpage.mjs');
  const load = (text, fields) => loadWebpage({ ...page, ...fields }, { resolve, request: () => reply(text) });
  const lead = await load(`${html}<SCRIPT>hidden<p>hidden`);
  assert.equal(lead.title, 'Report & review');
  assert.equal(lead.body, 'Latest news. Next update');
  const meta = await load(`<!-- <title>hidden</title> --><meta content='Report' property=og:title>
    <META name="description" content="A &#38; B"><p>other</p>`);
  assert.equal(meta.title, 'Report');
  assert.equal(meta.body, 'A & B');
  const embedded = await load('<meta name="description" content="News &lt;script&gt;hidden&lt;/script&gt; &lt;img onerror=hidden&gt;">');
  assert.equal(embedded.body, 'News');
  assert.equal((await load(html, { title: 'Custom' })).title, 'Custom');
});

test('Stage retains only the original link and a text preview; no implicit targets or TV retries', async (t) => {
  const stage = createStageHub();
  stage.attachClient({ readyState: 'open', sendJson() {} });
  let calls = 0;
  const screens = createScreenTargets({ stage, webpage: { resolve, request: () => ++calls === 1
    ? redirect('https://final.example/)') : reply(`${html}<p>&lt;tag&gt; ![alt](file:///path)</p>`) } });
  t.after(() => screens.close());
  for (const args of [{}, { target: 'auto' }, { target: ['tv'] }, { target: 'stage', body: 'extra' },
    { target: 'tv', clear: true }, { target: 'stage', sessionId: 'extra' }]) {
    assert.equal((await screens.push({ ...page, ...args })).code, 'SCREEN_INVALID_PARAMS');
  }
  assert.equal(calls, 0);
  const result = await screens.push({ ...page, target: 'stage' });
  assert.equal(result.code, 'OK');
  assert.equal(result.route, 'stage');
  assert.doesNotMatch(JSON.stringify(result), /https:|Report/);
  const state = stage.getState();
  assert.equal(state.kind, 'markdown');
  assert.equal(state.title, 'Report & review');
  assert.ok(state.text.includes('final.example') && state.text.includes(page.url));
  assert.doesNotMatch(state.text, /hidden|[<>]|\]\(/);
  assert.equal((await screens.push({ target: 'stage', clear: true })).cleared, true);
});

function tvFixture(t, request) {
  const calls = [];
  const stage = createStageHub();
  const homeAssistant = {
    isEnabled: () => true,
    listDevices: async () => ({ ok: true, devices: [
      { entityId: `media_player.${randomBytes(6).toString('hex')}`, state: 'idle', name: 'DLNA' },
    ] }),
    async callService(domain, service, data) { calls.push({ domain, service, data }); return { ok: true }; },
  };
  const frames = [];
  const screenImage = { async showImage({ durationSec }, render) {
    frames.push(await render());
    return { ok: true, displayed: true, durationSec };
  } };
  const screens = createScreenTargets({ screenImage, stage, homeAssistant, lanUrl: `http://${lan(1)}:8080`, webpage: { resolve, request } });
  t.after(() => screens.close());
  return { screens, calls, frames };
}

test('shared TV rejects private inputs, redirects and fetched summaries without publishing or echoing content', async (t) => {
  let count = 0;
  const { screens, calls } = tvFixture(t, () => ++count === 1
    ? redirect('/private?token=fixture') : reply('<p>Access: Bearer fixture</p>'));
  for (const fields of [{ kind: 'card', bullets: ['password: fixture'] }, { kind: 'card', title: '-----BEGIN PRIVATE KEY-----' },
    { kind: 'card', body: `Report http://${lan(2)}/` }, { kind: 'card', footer: 'http://status.internal/', title: 'Report' },
    { kind: 'image', url: `${page.url}&sig=fixture` }, { ...page, title: 'api_key=fixture' },
    { ...page, url: `${page.url}&%74oken=fixture` }]) {
    const result = await screens.push({ ...fields, target: 'tv' });
    assert.equal(result.code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
  }
  assert.equal(count, 0);
  assert.equal((await screens.push({ ...page, target: 'stage' })).code, 'STAGE_OFFLINE');
  for (let n = 0; n < 2; n++) assert.equal((await screens.push({ ...page, target: 'tv' })).code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
  assert.equal(count, 2);
  assert.deepEqual(calls, []);
});

test('only a pinned public thumbnail is used, under the page deadline', async () => {
  const { loadWebpage } = await import('../src/screenWebpage.mjs');
  const signals = [];
  const load = (src) => loadWebpage({ ...page, target: 'tv' }, { resolve, request(url, pinned, signal) {
    signals.push(signal);
    assert.equal(pinned, address);
    if (url.pathname === '/image.png') return reply(thumbnail, 'image/png');
    return reply(`<meta property="og:image" content="${src}">${html}`);
  } });
  assert.equal((await load(`http://${lan(2)}/image.png`)).thumbnail, undefined);
  assert.equal(signals.length, 1);
  assert.deepEqual((await load('/image.png')).thumbnail, thumbnail);
  assert.equal(signals.length, 3);
  assert.equal(signals[1], signals[2]);
});

test('webpage renders to a compact frame and a 1080p DLNA JPEG, never a remote browser URL',
  { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, async (t) => {
    const { screens, calls, frames } = tvFixture(t, (url) => url.pathname === '/image.png'
      ? reply(thumbnail, 'image/png') : reply(`<meta property="og:image" content="/image.png">${html}`));
    const dimensions = (input) => spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', 'pipe:0'], { input }).stdout.toString().trim();
    assert.equal((await screens.push({ ...page, target: 'stackchan' })).route, 'rgb565');
    assert.equal(dimensions(frames[0]), '320,240');
    assert.equal((await convertImage(frames[0])).length, 153612);
    assert.deepEqual(calls, []);
    assert.equal((await screens.push({ ...page, target: 'tv' })).code, 'OK');
    assert.equal(calls.length, 1);
    const { data, service } = calls[0];
    assert.equal(service, 'play_media');
    assert.equal(data.media_content_type, 'image/jpeg');
    const url = new URL(data.media_content_id);
    assert.equal(url.hostname, lan(1));
    let jpeg;
    screens.serve({ url: url.pathname, method: 'GET', socket: { remoteAddress: lan(2) }, headers: { host: url.host } },
      { writeHead(status) { assert.equal(status, 200); }, end(bytes) { jpeg = bytes; } });
    assert.equal(dimensions(jpeg), '1920,1080');
    const broken = tvFixture(t, (url) => url.pathname === '/image.png'
      ? reply(thumbnail.subarray(0, 8), 'image/png') : reply(`<meta property="og:image" content="/image.png">${html}`));
    assert.equal((await broken.screens.push({ ...page, target: 'tv' })).code, 'OK');
    assert.equal(broken.calls.length, 1);
  });
