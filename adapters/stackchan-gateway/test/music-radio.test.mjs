import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { packOpusPacketsToOgg } from '../src/audioCodec.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { createMusicAutoQueue } from '../src/musicAutoQueue.mjs';
import { createMusicPreferences } from '../src/musicPreferences.mjs';
import { createAudioFocusManager } from '../src/audioFocus.mjs';
import { createNeteaseMusicClient } from '../src/neteaseMusic.mjs';
import { createYtdlpMediaClient } from '../src/ytdlpMedia.mjs';
import { projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';

const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }];
const song = (id, artists = `歌手${id}`) => ({ id, title: `歌曲${id}`, artists, name: `歌曲${id} - ${artists}` });
const stream = (id) => `https://cdn.example.org/${id}?signature=private`;
const playable = (id) => ({ ok: true, url: stream(id), expiresAtMs: Infinity });
const query = '于和伟 只字不提';
const original = 2002733994;
const logger = { warn() {} };

function audioClient(execFileImpl) {
  return createYtdlpMediaClient({ enabled: true, lookupImpl, logger, execFileImpl });
}

for (const term of ['赵雷 民谣', '90年代 经典流行']) {
  test(`discovery keeps other artists for ${term} but rejects variants and non-songs`, async () => {
    const [artist, genre] = term.split(' ');
    const titles = [`${genre} 甲 - 远方`, `${genre} 乙 - 蓝天`, `${genre} 翻唱`, `${genre} 伴奏`, `${genre} 口播`];
    const media = audioClient((_, args, opts, cb) => cb(null, titles.map((title, i) =>
      `"${title}"\t"歌手${i}"\t210\t${stream(i)}`).join('\n')));
    for (const intent of [undefined, { artists: artist, title: genre }]) {
      const result = await media.searchAndResolve(term, { source: 'bilibili', discovery: true, intent });
      assert.ok(result.ok);
      assert.deepEqual([result.track, ...result.alternatives].map((s) => s.isOriginal), ['unknown', 'unknown', false, false]);
    }
    const seed = { title: '起点', artists: term };
    const queue = createMusicAutoQueue({
      seed, track: seed, candidates: [], query: '起点', ytdlpMedia: media, maxAutoTracks: 6,
      preferences: createMusicPreferences({ file: null }),
    });
    queue.packet(60);
    queue.complete();
    const steps = await queue.steps(1, true, new AbortController().signal);
    assert.deepEqual(steps.map(({ song }) => song.title), titles.slice(0, 2));
    assert.equal(queue.status().autoRefillCount, 1);
  });
}

test('partial yt-dlp exit 1 keeps validated complete search rows but not unsafe or malformed ones', async () => {
  const rows = [
    `"broken\tnull\t182\t${stream(1)}`,
    '"晴天"\tnull\t200\thttp://127.0.0.1/music',
    `"晴天"\t"周杰伦"\t12\t${stream(2)}`,
    `"晴天"\tnull\t221\t${stream(3)}`,
    `null\t"歌手"\t240\t${stream(4)}`,
  ];
  const err = Object.assign(new Error('partial'), { code: 1 });
  const client = audioClient((_, args, opts, cb) => cb(err, rows.join('\n'), 'HTTP Error 403: stderr-secret'));
  const res = await client.searchAndResolve('晴天', { source: 'bilibili' });
  assert.equal(res.ok, true);
  assert.equal(res.track.input, stream(3));
  assert.equal(res.track.artists, '');
  assert.deepEqual(res.alternatives.map((s) => [s.title, s.input]), [['晴天', stream(4)]]);
  assert.deepEqual(res.sourceFailures, [{ source: 'bilibili', reason: 'http_403' }]);
  assert.doesNotMatch(JSON.stringify(res), /stderr-secret/);
});

test('missing JSON title and uploader are not strings; quoted literal "null" remains a string', async () => {
  const client = audioClient((_, args, opts, cb) => cb(null, `null\tnull\tNA\t${stream(1)}\n"null"\t"null"\tNA\t${stream(2)}`));
  const res = await client.searchAndResolve('稻香', { source: 'bilibili' });
  assert.equal(res.track.name, '稻香');
  assert.equal(res.track.artists, '');
  assert.equal(res.alternatives[0].title, 'null');
});

test('fatal extractor exits, cancellation and video errors never consume partial audio', async () => {
  const row = `"晴天"\tnull\t220\t${stream(1)}`;
  for (const failure of [{ code: 1, killed: true }, { code: 1, signal: 'SIGTERM' }, { code: 2 },
    { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, { code: 'ENOENT' }]) {
    const client = audioClient((_, args, opts, cb) => cb(failure, row));
    assert.equal((await client.searchAndResolve('晴天', { source: 'bilibili' })).ok, false);
  }
  const abort = new AbortController();
  const client = audioClient((_, args, opts, cb) => { abort.abort(); cb({ code: 1 }, row); });
  assert.equal((await client.searchAndResolve('晴天', { signal: abort.signal })).ok, false);
  assert.equal((await client.resolveVideo('晴天', { source: 'bilibili' })).ok, false);
});

test('partial search with no usable row falls through and reports only the failure category', async () => {
  const client = audioClient((_, args, opts, cb) => {
    if (args.at(-1).startsWith('bilisearch')) cb({ code: 1 }, '"晴天"\tnull\t10\thttps://cdn.example.org/short', 'HTTP Error 403: stderr-secret');
    else cb(null, `"晴天"\t"周杰伦"\t200\t${stream(2)}`);
  });
  const res = await client.searchAndResolve('晴天');
  assert.equal(res.track.sourcePlatform, 'youtube');
  assert.deepEqual(res.sourceFailures, [{ source: 'bilibili', reason: 'http_403' }]);
});

function catalogSearch(songs) {
  return createNeteaseMusicClient({
    apiBaseUrl: 'http://127.0.0.1:18792', authFile: path.join(import.meta.dirname, 'missing-radio-auth.json'), logger,
    fetchImpl: async (url, { body }) => ({
      ok: true, json: async () => new URL(url).pathname === '/cloudsearch'
        ? { result: { songs } } : { data: [{ url: stream(JSON.parse(body).id) }] },
    }),
  });
}

test('artist, genre and era queries keep playable catalog results without claiming an original', async () => {
  for (const [term, artist, title] of [
    ['周杰伦的歌', '周杰伦', '晴天'], ['赵雷 民谣', '赵雷', '成都'],
    ['经典 老歌', '罗大佑', '童年'], ['许巍 经典', '许巍', '曾经的你'],
    ['李宗盛 经典抒情', '李宗盛', '山丘'],
  ]) {
    const res = await catalogSearch([{ id: 1, name: title, ar: [{ name: artist }] }]).searchAndResolve(term);
    assert.equal(res.ok, true, term);
    assert.equal(res.track.title, title);
    assert.equal(res.track.isOriginal, 'unknown');
    assert.equal(res.seed.id, 1);
  }
});

test('duet secondary artist qualifies over a same-title cover, in both query orders', async () => {
  const client = catalogSearch([
    { id: 1, name: '珊瑚海', ar: [{ name: '其他' }] },
    { id: 2, name: '珊瑚海', ar: [{ name: '周杰伦' }, { name: '梁心颐' }] },
  ]);
  for (const term of ['梁心颐的珊瑚海', '珊瑚海 梁心颐', '梁心颐《珊瑚海》']) {
    const res = await client.searchAndResolve(term);
    assert.equal(res.track.songId, 2);
    assert.equal(res.track.isOriginal, true);
    assert.equal(res.seed.id, 2);
    assert.equal(res.track.artists, '周杰伦 / 梁心颐');
  }
});

test('bare video titles containing 的 and broad queries preserve the actual credits', async () => {
  for (const [term, title, artist] of [
    ['曾经的你', '曾经的你', '许巍'], ['突然的自我', '突然的自我', '伍佰'],
    ['赵雷 民谣', '成都', '赵雷'], ['周杰伦的歌', '晴天', '周杰伦'],
  ]) {
    const client = audioClient((_, args, opts, cb) => cb(null, `"${artist}《${title}》"\t"频道"\t200\t${stream(1)}`));
    const res = await client.searchAndResolve(term, { source: 'bilibili' });
    assert.equal(res.ok, true, term);
    assert.equal(res.track.artists, artist);
    assert.equal(res.track.title, title);
  }
});

test('a genre in video metadata is not a song title, but explicit artist and title credits are evidence', async () => {
  const client = audioClient((_, args, opts, cb) => cb(null, `"赵雷《成都》民谣经典"\t"频道"\t200\t${stream(1)}`));
  const broad = await client.searchAndResolve('赵雷 民谣', { source: 'bilibili' });
  assert.equal(broad.track.isOriginal, 'unknown');
  assert.equal(broad.track.title, '成都');
  const specific = await client.searchAndResolve('赵雷的成都', { source: 'bilibili' });
  assert.equal(specific.track.isOriginal, true);
  assert.equal(specific.track.artists, '赵雷');
});

function fixture(t, options, respond = () => 200) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-radio-'));
  const requests = [], tracks = [];
  const device = { id: 'speaker', conn: { readyState: 'open', sendJson() {}, sendBinary() {} } };
  const player = createMusicPlayer({
    musicDir: dir, prefsFile: null, lookupImpl, pacing: false,
    getTargetDevice: () => device, logger, maxAutoTracks: 1,
    onStateChange: ({ state, track }) => { if (state === 'playing') tracks.push(track); },
    httpsImpl: { get(opts, cb) {
      requests.push(opts);
      const statusCode = respond(opts);
      const response = Object.assign(new PassThrough(), { statusCode, headers: {} });
      queueMicrotask(() => { cb(response); response.end('audio'); });
      return new EventEmitter();
    } },
    spawnImpl() {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.kill = () => { child.emit('close', null, 'SIGTERM'); };
      child.stdin.once('finish', () => {
        child.stdout.end(packOpusPacketsToOgg([Buffer.from([0x78, 0xab])], { frameDurationMs: 60 }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
      return child;
    },
    ...options,
  });
  t.after(() => { player.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function finish() {
    for (let i = 0; i < 55 && player.isActive(); i++) await player.waitForIdle();
    assert.equal(player.getStatus().state, 'idle');
    return player.getStatus();
  }
  return { player, finish, tracks, requests };
}

function providers({ available = false, bili = [], similar = [] } = {}) {
  const calls = [], targets = [];
  const neteaseMusic = createNeteaseMusicClient({
    apiBaseUrl: 'http://127.0.0.1:18792', authFile: path.join(import.meta.dirname, 'missing-radio-auth.json'), logger,
    fetchImpl: async (url, { body }) => {
      const endpoint = new URL(url).pathname;
      const params = JSON.parse(body);
      calls.push([endpoint, params.id, params.limit]);
      let data;
      if (endpoint === '/cloudsearch') data = { result: { songs: [
        { id: 10, name: '只字不提', ar: [{ name: '音落' }] },
        { id: original, name: '只字不提', ar: [{ name: '于和伟' }] },
      ] } };
      if (endpoint === '/song/url/v1') data = { data: [{ url: params.id === original && !available ? null : stream(params.id) }] };
      if (endpoint === '/simi/song') data = { songs: similar };
      return { ok: true, json: async () => data };
    },
  });
  const ytdlpMedia = createYtdlpMediaClient({
    enabled: true, lookupImpl, logger,
    execFileImpl(_bin, args, _opts, cb) {
      targets.push(args.at(-1));
      if (args.at(-1).startsWith('ytsearch')) return cb(new Error('Connection reset by peer https://private.example.org/?secret=1'));
      cb(null, bili.map(([title, duration], i) => `"${title}"\t"音乐频道"\t${duration}\thttps://cdn.bilivideo.cn/${i}`).join('\n'));
    },
  });
  return { neteaseMusic, ytdlpMedia, calls, targets };
}

test('catalog original beats a higher search result; a pre-packet 403 switches to full Bilibili audio', async (t) => {
  const sources = providers({ available: true, bili: [
    ['于和伟 只字不提 翻唱', 180], ['于和伟 只字不提 原唱', 30], ['于和伟《只字不提》完整版', 240],
  ] });
  const { player, finish, requests } = fixture(t, sources, ({ headers }) => headers.Referer ? 200 : 403);
  const start = await player.play({ query });
  assert.equal(start.track.isOriginal, true);
  assert.equal(start.track.songId, original);
  assert.deepEqual(sources.calls, [['/cloudsearch', undefined, 10], ['/song/url/v1', original, undefined]]);
  const status = await finish();
  assert.equal(status.packetsSent, 1);
  assert.equal(status.track.sourcePlatform, 'bilibili');
  assert.equal(status.track.isOriginal, true);
  assert.deepEqual(status.track.sourceFailures, [{ source: 'netease', reason: 'http_403' }]);
  assert.equal(requests[1].path, '/2');
});

test('unavailable NetEase original seeds /simi/song after Bilibili candidate failover; Hub omits stream data', async (t) => {
  const sources = providers({
    bili: [['于和伟 只字不提 原版', 222], ['于和伟 只字不提', 220], ['于和伟 只字不提 伴奏', 180]],
    similar: [{ id: 22, name: '山丘', artists: [{ name: '李宗盛' }], duration: 300000 }],
  });
  const { player, finish, requests, tracks } = fixture(t, { ...sources, maxAutoTracks: 2 }, ({ path }) => path === '/0' ? 403 : 200);
  const start = await player.play({ query });
  assert.equal(start.track.sourcePlatform, 'bilibili');
  const status = await finish();
  assert.deepEqual(requests.map((r) => r.path.split('?')[0]), ['/0', '/1', '/22']);
  assert.equal(tracks[1].artists, '于和伟');
  assert.deepEqual(tracks[1].sourceFailures, [
    { source: 'netease', reason: '无版权' }, { source: 'bilibili', reason: 'http_403' },
  ]);
  assert.ok(sources.calls.some(([endpoint, id]) => endpoint === '/simi/song' && id === original));
  assert.equal(status.track.artists, '李宗盛');
  assert.equal(status.track.sourcePlatform, 'netease');
  const hub = projectConnectorCommandResult('music_control', { ...status, track: { ...tracks[1], input: stream(1) } });
  assert.deepEqual(hub.queue, { remaining: 0, total: 2, autoRefillCount: 1, playedCount: 2,
    maxAutoTracks: 2, seedQuery: query, lastRefillReason: 'limit' });
  assert.deepEqual(hub.track.sourceFailures, tracks[1].sourceFailures);
  assert.doesNotMatch(JSON.stringify(hub), /private|signature/);
});

test('only after Bilibili variants and a redacted YouTube reset does the NetEase cover play', async (t) => {
  const sources = providers({ bili: [['于和伟 只字不提 DJ', 120], ['于和伟 只字不提 混剪', 180]] });
  const { player, finish } = fixture(t, sources);
  const result = await player.play({ query });
  assert.deepEqual(sources.targets, [`bilisearch5:${query}`, `ytsearch1:${query}`]);
  assert.equal(result.track.songId, 10);
  assert.equal(result.track.isOriginal, false);
  assert.deepEqual(result.track.sourceFailures.at(-1), { source: 'youtube', reason: 'connection_reset' });
  assert.doesNotMatch(JSON.stringify(result), /private|secret/);
  assert.equal((await finish()).packetsSent, 1);
});

test('no more than four pre-audio attempts even with five video candidates', async (t) => {
  const sources = providers({ bili: Array.from({ length: 5 }, () => ['于和伟 只字不提', 200]) });
  const { player, finish, requests } = fixture(t, sources, () => 410);
  await player.play({ query, source: 'bilibili' });
  const status = await finish();
  assert.equal(requests.length, 4);
  assert.equal(status.packetsSent, 0);
  assert.equal(status.track.sourceFailures.length, 4);
  assert.match(status.lastError, /410/);
});

test('pause cancels a pending source switch after HTTP 403', { timeout: 2000 }, async (t) => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers();
  const ytdlpMedia = {
    isEnabled: () => true,
    searchAndResolve: async (_, { signal }) => { entered.resolve(signal); return pending.promise; },
  };
  const { player, requests } = fixture(t, { neteaseMusic: catalog(), ytdlpMedia }, () => 403);
  await player.play({ query: 'seed' });
  const signal = await entered.promise;
  player.pause();
  assert.ok(signal.aborted);
  pending.resolve({ ok: true, track: { kind: 'url', source: 'ytdlp', input: stream(2) } });
  await player.waitForIdle();
  assert.equal(player.getStatus().state, 'paused');
  assert.equal(requests.length, 1);
});

test('video-only discovery replenishes a Bilibili seed without replaying its other uploads', async (t) => {
  const lookups = [];
  const ytdlpMedia = createYtdlpMediaClient({
    enabled: true, lookupImpl, logger,
    execFileImpl(_bin, args, _opts, cb) {
      lookups.push(args.at(-1));
      const titles = lookups.length === 1 ? ['于和伟《只字不提》'] : ['于和伟《只字不提》原版', '李宗盛《山丘》', '赵雷《成都》'];
      cb(null, titles.map((title, i) => `${title}\t频道\t210\t${stream(i)}`).join('\n'));
    },
  });
  const { player, finish, tracks } = fixture(t, { ytdlpMedia, maxAutoTracks: 3 });
  await player.play({ query, source: 'bilibili' });
  await finish();
  assert.deepEqual(tracks.map((s) => s.artists), ['于和伟', '李宗盛', '赵雷']);
  assert.deepEqual(lookups, [`bilisearch5:${query}`, 'bilisearch5:于和伟']);
});

function catalog(candidates = []) {
  return {
    isEnabled: () => true,
    searchAndResolve: async () => ({ ok: true, candidates, track: {
      ...song(1), kind: 'url', source: 'netease', songId: 1, input: stream(1), urlExpiresAtMs: Infinity,
    } }),
    resolveSongUrl: async (id) => playable(id),
  };
}

test('radio continues past five tracks with cross-source deduplication, artist caps and a hard session limit', async (t) => {
  const neteaseMusic = catalog([song(2, '许巍'), song(3, '许巍'), song(4, '许巍'), song(5, '许巍')]);
  neteaseMusic.getSimilarSongs = async () => ({ ok: true, songs: [
    song(1, '别名'), { ...song(20, '许巍'), title: '歌 曲２' }, song(6), song(7), song(8),
  ] });
  neteaseMusic.search = async () => ({ ok: false });
  const ytdlpMedia = {
    isEnabled: () => true,
    searchAndResolve: async () => ({ ok: true, track: {
      source: 'ytdlp', sourcePlatform: 'bilibili', kind: 'url', title: '歌曲6', artists: '歌手6', input: stream(60),
    }, alternatives: [{
      source: 'ytdlp', sourcePlatform: 'bilibili', kind: 'url', title: '终点', artists: '歌手9', input: stream(9),
    }] }),
  };
  const { player, finish, tracks } = fixture(t, { neteaseMusic, ytdlpMedia, maxAutoTracks: 7 });
  await player.play({ query: '民谣' });
  const status = await finish();
  assert.equal(status.queue.playedCount, 7);
  assert.equal(status.queue.total, 7);
  assert.equal(status.queue.remaining, 0);
  assert.equal(status.queue.lastRefillReason, 'limit');
  assert.equal(new Set(tracks.map((s) => s.title)).size, 7);
  assert.ok(!tracks.some((s) => s.songId === 20 || s.artists === '别名'));
  assert.equal(tracks.filter((s) => s.artists === '许巍').length, 2);
  assert.ok(tracks.every((s, i) => s.artists !== tracks[i - 1]?.artists));
  assert.ok(tracks.some((s) => s.sourcePlatform === 'bilibili'));
});

test('discovery exhaustion loops only successful history without adjacent repeats', async (t) => {
  const neteaseMusic = catalog([song(2), song(3)]);
  neteaseMusic.search = async () => ({ ok: true, songs: [song(1), song(2), song(3)] });
  const { player, finish, tracks } = fixture(t, { neteaseMusic, maxAutoTracks: 9 });
  await player.play({ query: '流行' });
  const status = await finish();
  assert.equal(status.queue.playedCount, 9);
  assert.ok(status.queue.autoRefillCount >= 2);
  assert.ok(tracks.every((s, i) => [1, 2, 3].includes(s.songId) && s.songId !== tracks[i - 1]?.songId));
});

for (const failure of ['VIP', 'HTTP 403']) {
  test(`${failure} at queue tail frees playback budget for history without repeating the last success`, async (t) => {
    const neteaseMusic = catalog([song(2), song(3)]);
    neteaseMusic.search = async () => ({ ok: true, songs: [] });
    const seen = [];
    neteaseMusic.resolveSongUrl = async (id) => {
      seen.push(id);
      return id === 3 && failure === 'VIP' ? { ok: false, code: 'VIP_TRIAL_ONLY' } : playable(id);
    };
    const { player, finish } = fixture(t, { neteaseMusic, maxAutoTracks: 3 }, ({ path }) => path.startsWith('/3?') ? 403 : 200);
    await player.play({ query: 'seed' });
    const status = await finish();
    assert.deepEqual(seen, [2, 3, 1]);
    assert.equal(status.queue.playedCount, 3);
    assert.equal(status.queue.remaining, 0);
    assert.equal(status.queue.lastRefillReason, 'limit');
  });
}

test('failed resolutions free capacity for fresh songs even when the original queue filled the limit', async (t) => {
  const neteaseMusic = catalog([song(2), song(3)]);
  neteaseMusic.getSimilarSongs = async () => ({ ok: true, songs: [song(4), song(5), song(6)] });
  neteaseMusic.resolveSongUrl = async (id) => id < 4 ? { ok: false } : playable(id);
  const { player, finish, tracks } = fixture(t, { neteaseMusic, maxAutoTracks: 3 });
  await player.play({ query: 'seed' });
  const status = await finish();
  assert.deepEqual(tracks.map((s) => s.songId), [1, 4, 5]);
  assert.equal(status.queue.remaining, 0);
  assert.equal(status.queue.total, 3);
});

test('focus user pause cancels pending queue lookup and preserves pause through stale results', async (t) => {
  const audioFocus = createAudioFocusManager();
  const entered = Promise.withResolvers(), pending = Promise.withResolvers();
  const neteaseMusic = catalog();
  neteaseMusic.getSimilarSongs = async (_, { signal }) => { entered.resolve(signal); return pending.promise; };
  const { player, requests } = fixture(t, { neteaseMusic, audioFocus, maxAutoTracks: 3 });
  await player.play({ query: 'seed' });
  const signal = await entered.promise;
  audioFocus.pauseContent({ reason: 'music_pause' });
  pending.resolve({ ok: true, songs: [song(2)] });
  await player.waitForIdle();
  assert.equal(signal.aborted, true);
  assert.equal(player.getStatus().state, 'paused');
  assert.equal(requests.length, 1);
});

test('five consecutive resolution and startup failures trip the same circuit breaker', async (t) => {
  const neteaseMusic = catalog([2, 3, 4, 5, 6, 7].map((id) => song(id)));
  const resolved = [];
  neteaseMusic.resolveSongUrl = async (id) => { resolved.push(id); return id % 2 ? playable(id) : { ok: false }; };
  const { player, finish } = fixture(t, { neteaseMusic, maxAutoTracks: 15 }, ({ path }) => path.startsWith('/1?') ? 200 : 404);
  await player.play({ query: 'seed' });
  const status = await finish();
  assert.match(status.lastError, /连续 5 首/);
  assert.equal(status.queue.lastRefillReason, 'consecutive_failures');
  assert.deepEqual(resolved, [2, 3, 4, 5, 6]);
});

for (const action of ['stop', 'pause', 'handleDeviceDisconnect']) {
  test(`${action} aborts an in-flight refill and ignores its late result`, { timeout: 2000 }, async (t) => {
    const entered = Promise.withResolvers(), pending = Promise.withResolvers();
    const neteaseMusic = catalog();
    neteaseMusic.getSimilarSongs = async (_, { signal }) => { entered.resolve(signal); return pending.promise; };
    const { player, requests } = fixture(t, { neteaseMusic, maxAutoTracks: 8 });
    await player.play({ query: 'seed' });
    const signal = await entered.promise;
    player[action]();
    assert.equal(signal.aborted, true);
    pending.resolve({ ok: true, songs: [song(2)] });
    await player.waitForIdle();
    assert.equal(requests.length, 1);
    assert.equal(player.getStatus().state, action === 'pause' ? 'paused' : 'idle');
  });
}

test('feedback uses heard audio, persists bounded private scores, and changes recommendation order', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radio-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json');
  const preferences = createMusicPreferences({ file });
  const queueFor = (track, prefs = preferences) => createMusicAutoQueue({
    seed: track, track, candidates: [], query: 'seed', preferences: prefs, maxAutoTracks: 6,
    neteaseMusic: { ...catalog(), getSimilarSongs: async () => ({ ok: true, songs: [song(1), song(2), song(3)] }) },
  });
  const disliked = queueFor({ ...song(1), input: stream(1) });
  disliked.packet(19_999);
  disliked.skip();
  const neutral = queueFor(song(2));
  neutral.packet(20_000);
  neutral.skip();
  const liked = queueFor(song(3));
  liked.packet(45_000);
  liked.skip();
  liked.complete();
  const completed = queueFor(song(4));
  completed.packet(60);
  completed.complete();
  const loaded = createMusicPreferences({ file });
  assert.equal(loaded.score(song(2)), 0);
  assert.ok(loaded.score(song(9, '歌手1')) < 0);
  assert.ok(loaded.score(song(3)) > loaded.score(song(9, '歌手3')));
  assert.equal(loaded.score(song(4)), loaded.score(song(3)));
  const steps = await queueFor(song(5), loaded).steps(1, true, new AbortController().signal);
  assert.deepEqual(steps.map((s) => s.song.id), [3, 2, 1]);
  for (let id = 10; id < 220; id++) loaded.record(song(id), 1);
  const saved = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /private|signature/);
  assert.equal(Object.keys(JSON.parse(saved).artists).length, 100);
  assert.equal(Object.keys(JSON.parse(saved).tracks).length, 200);
  assert.deepEqual(fs.readdirSync(dir), ['prefs.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
