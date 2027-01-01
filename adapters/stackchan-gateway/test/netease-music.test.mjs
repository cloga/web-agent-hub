import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  createNeteaseMusicClient,
  parseMusicQueryVoiceCommand,
  validateLoopbackApiUrl,
} from '../src/neteaseMusic.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { parseLayer1VoiceCommand, executeLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createGatewayHttpHandler, checkStageRequestAuth } from '../src/httpHelpers.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-netease-test-'));
}

function buildOggPage(packets) {
  const segTable = [];
  const bodies = [];
  for (const pkt of packets) {
    let rem = pkt.length;
    while (rem >= 255) { segTable.push(255); rem -= 255; }
    segTable.push(rem);
    bodies.push(pkt);
  }
  const header = Buffer.alloc(27 + segTable.length);
  header.write('OggS', 0, 'ascii');
  header[26] = segTable.length;
  for (let i = 0; i < segTable.length; i += 1) header[27 + i] = segTable[i];
  return Buffer.concat([header, ...bodies]);
}

function makeFakeDevice(id = 'dev-nm') {
  const jsonSent = [];
  const binSent = [];
  return {
    id,
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    conn: {
      readyState: 'open',
      sendJson: (m) => jsonSent.push(m),
      sendBinary: (b) => binSent.push(b),
    },
    jsonSent,
    binSent,
  };
}

function makeFakeSpawn() {
  const spawned = [];
  const spawnImpl = (bin, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      child.stdout.end();
      child.emit('close', 0);
    };
    spawned.push({ bin, args, child });
    setImmediate(() => {
      if (!child.killed) {
        child.stdout.write(buildOggPage([Buffer.from('OpusHead00'), Buffer.from([1, 2, 3, 4])]));
        child.stdout.end();
        child.emit('close', 0);
      }
    });
    return child;
  };
  return { spawnImpl, spawned };
}

function makeFakeHttp() {
  const requests = [];
  const impl = {
    get(opts, cb) {
      requests.push(opts);
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      setImmediate(() => {
        cb(res);
        res.end(Buffer.from('fake-mp3-bytes'));
      });
      return req;
    },
  };
  return { impl, requests };
}

function makeQueuePlayer(t, { autoComplete = false } = {}) {
  const musicDir = makeTmpDir();
  const songs = [1, 2, 3, 4].map((id) => ({ id, name: `Song ${id}` }));
  const resolved = [];
  const states = [];
  let resolveOverride;
  const fakeSpawn = makeFakeSpawn();
  const player = createMusicPlayer({
    musicDir, prefsFile: path.join(musicDir, 'prefs.json'), devices: new Map([['queue-device', makeFakeDevice('queue-device')]]),
    neteaseMusic: {
      isEnabled: () => true,
      searchAndResolve: async (query) => query === 'missing' ? { ok: false, error: 'no results' } : {
        ok: true, track: { kind: 'url', source: 'netease', songId: 1, name: songs[0].name, input: 'https://audio.example.com/1.mp3', urlExpiresAtMs: Infinity },
        candidates: query === 'replacement' ? [songs[0], songs[3]] : songs, candidateIndex: 0,
      },
      resolveSongUrl: async (id) => {
        resolved.push(id);
        return resolveOverride ? resolveOverride(id) : { ok: true, url: `https://audio.example.com/${id}.mp3`, expiresAtMs: Infinity };
      },
    },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    httpsImpl: makeFakeHttp().impl,
    spawnImpl: autoComplete ? fakeSpawn.spawnImpl : () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { child.stdout.end(); child.emit('close', 0); };
      return child;
    },
    pacing: false, onStateChange: (status) => states.push([status.state, status.track?.songId]),
    logger: { warn() {} },
  });
  t.after(async () => { player.stop(); await player.waitForIdle(); fs.rmSync(musicDir, { recursive: true, force: true }); });
  return { player, resolved, states, setResolve: (impl) => { resolveOverride = impl; } };
}

test('NetEase queue survives repeated next/prev and failed requests, and new playback or stop replaces it', async (t) => {
  const { player, resolved, setResolve } = makeQueuePlayer(t);
  assert.equal((await player.play({ query: 'queue' })).track.songId, 1);
  for (const [action, id] of [['next', 2], ['next', 3], ['prev', 2], ['prev', 1], ['prev', 4], ['next', 1]]) {
    const result = await player[action]();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.track.songId, id);
    assert.equal(result.track.source, 'netease');
  }
  setResolve(() => ({ ok: false, error: 'unavailable' }));
  assert.equal((await player.next()).ok, false);
  assert.equal(player.getStatus().track.songId, 1);
  assert.equal((await player.play({ query: 'missing', source: 'netease' })).ok, false);
  setResolve((id) => id === 2 ? { ok: false, error: 'unavailable' } : { ok: true, url: `https://audio.example.com/${id}.mp3`, expiresAtMs: Infinity });
  assert.equal((await player.next()).track.songId, 3);
  setResolve();
  assert.equal((await player.prev()).track.songId, 2);
  const refused = await player.next({}, { beforePlayback: async () => ({ ok: false, code: 'TV_HANDOFF_FAILED', error: 'TV offline' }) });
  assert.equal(refused.code, 'TV_HANDOFF_FAILED');
  assert.equal(player.getStatus().track.songId, 2);
  assert.equal((await player.next()).track.songId, 3);
  assert.equal((await player.play({ query: 'replacement' })).track.songId, 1);
  assert.equal((await player.next()).track.songId, 4);
  assert.equal((await player.next()).track.songId, 1);
  assert.equal((await player.play({ songId: 3 })).track.songId, 3);
  const calls = resolved.length;
  assert.equal((await player.next()).ok, false, 'a direct song request must not inherit the search queue');
  assert.equal(resolved.length, calls);
  assert.equal((await player.play({ query: 'queue' })).ok, true);
  assert.equal((await player.play({ url: 'https://audio.example.com/direct.mp3' })).ok, true);
  assert.equal((await player.prev()).ok, false, 'a direct stream must not inherit the search queue');
  assert.equal(resolved.length, calls);
  assert.equal((await player.play({ query: 'queue' })).ok, true);
  player.stop();
  assert.equal((await player.next()).ok, false, 'stop clears the old queue');
  assert.equal(resolved.length, calls);
});

test('NetEase continuously auto-advances all remaining tracks without dropping its queue', async (t) => {
  const { player, states, resolved } = makeQueuePlayer(t, { autoComplete: true });
  assert.equal((await player.play({ query: 'queue' })).ok, true);
  for (let attempt = 0; attempt < 8 && player.getStatus().state !== 'idle'; attempt += 1) await player.waitForIdle();
  assert.equal(player.getStatus().state, 'idle');
  assert.deepEqual(states.filter(([state]) => state === 'playing').map(([, id]) => id), [1, 2, 3, 4]);
  assert.deepEqual(resolved, [2, 3, 4]);
});

test('pending NetEase queue steps cannot overwrite stop or a new request during resolution or handoff', async (t) => {
  for (const phase of ['resolution', 'handoff']) {
    await t.test(phase, async (t) => {
      const { player, setResolve } = makeQueuePlayer(t);
      const pending = Promise.withResolvers();
      const entered = Promise.withResolvers();
      assert.equal((await player.play({ query: 'queue' })).ok, true);
      const options = phase === 'handoff' ? { beforePlayback: () => { entered.resolve(); return pending.promise; } } : undefined;
      if (phase === 'resolution') setResolve(() => { entered.resolve(); return pending.promise; });
      const stale = player.next({}, options);
      await entered.promise;
      player.stop();
      setResolve();
      assert.equal((await player.play({ songId: 4 })).track.songId, 4);
      pending.resolve(phase === 'handoff' ? { ok: true } : { ok: true, url: 'https://audio.example.com/2.mp3' });
      assert.equal((await stale).code, 'PLAYBACK_SUPERSEDED');
      assert.equal(player.getStatus().track.songId, 4);
      assert.equal((await player.next()).ok, false);
    });
  }
});

test('validateLoopbackApiUrl accepts loopback only and rejects non-loopback hosts', () => {
  assert.equal(validateLoopbackApiUrl('http://127.0.0.1:18792/'), 'http://127.0.0.1:18792');
  assert.equal(validateLoopbackApiUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(validateLoopbackApiUrl('http://[::1]:18792'), 'http://[::1]:18792');
  assert.equal(validateLoopbackApiUrl('http://192.168.31.150:18792'), '');
  assert.equal(validateLoopbackApiUrl('https://music.example.com'), '');
  assert.equal(validateLoopbackApiUrl('file:///etc/passwd'), '');
  assert.equal(validateLoopbackApiUrl(''), '');
});

test('parseMusicQueryVoiceCommand parses song queries and ignores generic or non-music phrases', () => {
  assert.deepEqual(parseMusicQueryVoiceCommand('放一首周杰伦的晴天'), {
    matched: true, command: 'music', type: 'music', action: 'play', query: '周杰伦的晴天',
  });
  assert.deepEqual(parseMusicQueryVoiceCommand('请帮我播放稻香吧'), {
    matched: true, command: 'music', type: 'music', action: 'play', query: '稻香',
  });
  assert.deepEqual(parseMusicQueryVoiceCommand('我想听孤勇者'), {
    matched: true, command: 'music', type: 'music', action: 'play', query: '孤勇者',
  });
  assert.equal(parseMusicQueryVoiceCommand('放首歌').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('播放音乐').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('播放视频').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('播放狼人杀').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('放学了').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('放心吧').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('放假了').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('放大一点').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('我想听个故事').matched, false);
  assert.equal(parseMusicQueryVoiceCommand('我要听笑话').matched, false);
});

test('QR login flow persists 0600 auth file without leaking cookie in status and supports logout', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'netease-auth.json');
  let checkStep = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/login/qr/key') {
      return { ok: true, status: 200, json: async () => ({ data: { unikey: 'uk_123' } }) };
    }
    if (u.pathname === '/login/qr/create') {
      return { ok: true, status: 200, json: async () => ({ data: { qrimg: 'data:image/png;base64,AAA', qrurl: 'https://music.163.com/login?codekey=uk_123' } }) };
    }
    if (u.pathname === '/login/qr/check') {
      checkStep += 1;
      if (checkStep === 1) return { ok: true, status: 200, json: async () => ({ code: 801, message: '等待扫码' }) };
      if (checkStep === 2) return { ok: true, status: 200, json: async () => ({ code: 802, message: '待确认' }) };
      return { ok: true, status: 200, json: async () => ({ code: 803, cookie: 'MUSIC_U=secret_token_xyz;' }) };
    }
    if (u.pathname === '/login/status') {
      const parsedBody = JSON.parse(init.body || '{}');
      assert.equal(parsedBody.cookie, 'MUSIC_U=secret_token_xyz;');
      return { ok: true, status: 200, json: async () => ({ data: { profile: { nickname: '转咪的爸爸', userId: 42, vipType: 11 } } }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const client = createNeteaseMusicClient({ apiBaseUrl: 'http://127.0.0.1:18792', authFile, fetchImpl });
    assert.equal(client.isEnabled(), true);
    assert.equal(client.getAuthStatus().loggedIn, false);

    const started = await client.startQrLogin();
    assert.equal(started.ok, true);
    assert.equal(started.key, 'uk_123');
    assert.equal(started.qrimg, 'data:image/png;base64,AAA');

    const badKey = await client.checkQrLogin('unknown_key');
    assert.equal(badKey.ok, false);

    assert.equal((await client.checkQrLogin('uk_123')).status, 'waiting');
    assert.equal((await client.checkQrLogin('uk_123')).status, 'scanned');
    const confirmed = await client.checkQrLogin('uk_123');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.auth.loggedIn, true);
    assert.equal(confirmed.auth.nickname, '转咪的爸爸');
    assert.equal(confirmed.auth.isVip, true);
    assert.equal('cookie' in confirmed.auth, false);
    assert.equal(JSON.stringify(confirmed.auth).includes('secret_token_xyz'), false);
    assert.equal(fs.existsSync(authFile), true);

    // Reload from disk in a fresh client instance
    const reloaded = createNeteaseMusicClient({ apiBaseUrl: 'http://127.0.0.1:18792', authFile, fetchImpl });
    assert.equal(reloaded.getAuthStatus().loggedIn, true);
    assert.equal(reloaded.getAuthStatus().nickname, '转咪的爸爸');

    reloaded.logout();
    assert.equal(reloaded.getAuthStatus().loggedIn, false);
    assert.equal(fs.existsSync(authFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('searchAndResolve skips VIP trial-only tracks and returns first playable track', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'netease-auth.json');
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/cloudsearch') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            songs: [
              { id: 1001, name: '晴天 (VIP)', ar: [{ name: '周杰伦' }] },
              { id: 1002, name: '晴天 (Live)', ar: [{ name: '周杰伦' }] },
            ],
          },
        }),
      };
    }
    if (u.pathname === '/song/url/v1') {
      if (body.id === 1001) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 1001, url: 'https://m701.music.126.net/trial.mp3', freeTrialInfo: { start: 0, end: 30 } }] }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 1002, url: 'https://m701.music.126.net/full.mp3', freeTrialInfo: null, br: 128000 }] }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const client = createNeteaseMusicClient({ apiBaseUrl: 'http://127.0.0.1:18792', authFile, fetchImpl });
    const res = await client.searchAndResolve('周杰伦 晴天');
    assert.equal(res.ok, true);
    assert.equal(res.track.songId, 1002);
    assert.equal(res.track.name, '晴天 (Live) - 周杰伦');
    assert.equal(res.track.input, 'https://m701.music.126.net/full.mp3');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveSongUrl retries classic NetEase URLs after upstream failures with the mapped bitrate and cookie', async (t) => {
  const tmpDir = makeTmpDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authFile = path.join(tmpDir, 'netease-auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ cookie: 'fixture-cookie' }));
  const calls = [];
  let failV1;
  const client = createNeteaseMusicClient({
    apiBaseUrl: 'http://127.0.0.1:18792',
    authFile,
    nowImpl: () => 1000,
    urlTtlMs: 5000,
    fetchImpl: async (url, init) => {
      const endpoint = new URL(url).pathname;
      calls.push([endpoint, init.method, JSON.parse(init.body)]);
      if (endpoint === '/song/url/v1') return failV1();
      return Response.json({ code: 200, data: [{ url: 'https://example.com/song', br: 128000, type: 'mp3' }] });
    },
  });

  for (const [level, br, failure] of [
    ['standard', 128000, () => Response.json({ code: 404, msg: 'Not Found' }, { status: 404 })],
    ['exhigh', 320000, () => Response.json({}, { status: 503 })],
    ['lossless', 999000, () => Response.json({ code: 200 })],
    ['hires', 999000, () => { throw new Error('connection reset'); }],
    ['other', 320000, () => Response.json({ code: 404, data: [] })],
  ]) {
    failV1 = failure;
    assert.deepEqual(await client.resolveSongUrl('123', { level }), {
      ok: true, songId: 123, url: 'https://example.com/song', br: 128000, type: 'mp3', expiresAtMs: 6000,
    });
    assert.deepEqual(calls.splice(0), [
      ['/song/url/v1', 'POST', { id: 123, level, cookie: 'fixture-cookie' }],
      ['/song/url', 'POST', { id: 123, br, cookie: 'fixture-cookie' }],
    ]);
  }
});

test('resolveSongUrl distinguishes upstream failure from unavailable and trial-only tracks', async (t) => {
  const tmpDir = makeTmpDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const missing = () => Response.json({ code: 404, msg: 'Not Found' }, { status: 404 });
  const unavailable = () => Response.json({ code: 200, data: [{ url: null }] });
  const trialOnly = () => Response.json({ code: 200, data: [{ url: 'https://example.com/trial', freeTrialInfo: { end: 30 } }] });
  let v1 = missing;
  let classic = () => Response.json({ code: 404, msg: 'fixture-upstream-detail' }, { status: 404 });
  let fallbackCalls = 0;
  const client = createNeteaseMusicClient({
    apiBaseUrl: 'http://127.0.0.1:18792',
    authFile: path.join(tmpDir, 'netease-auth.json'),
    fetchImpl: async (url) => {
      if (new URL(url).pathname === '/song/url/v1') return v1();
      fallbackCalls += 1;
      return classic();
    },
  });

  const failed = await client.resolveSongUrl(123);
  assert.equal(failed.code, 'UPSTREAM_ERROR');
  assert.match(failed.error, /本机网易云服务.*\/song\/url\/v1.*Not Found.*\/song\/url .*Not Found.*配置.*xeapi/);
  assert.doesNotMatch(failed.error, /fixture-upstream-detail/);
  classic = trialOnly;
  assert.equal((await client.resolveSongUrl(123)).code, 'VIP_TRIAL_ONLY');
  classic = unavailable;
  assert.equal((await client.resolveSongUrl(123)).code, 'UNAVAILABLE');

  v1 = unavailable;
  assert.equal((await client.resolveSongUrl(123)).code, 'UNAVAILABLE');
  v1 = trialOnly;
  assert.equal((await client.resolveSongUrl(123)).code, 'VIP_TRIAL_ONLY');
  assert.equal(fallbackCalls, 3);
});

test('musicPlayer plays Netease query, enforces SSRF check, and refreshes expired signed URL on resume', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'netease-auth.json');
  let nowMs = 1_000_000;
  let urlCallCount = 0;

  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.pathname === '/cloudsearch') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            songs: [
              { id: 2001, name: '稻香', ar: [{ name: '周杰伦' }] },
              { id: 2002, name: '七里香', ar: [{ name: '周杰伦' }] },
            ],
          },
        }),
      };
    }
    if (u.pathname === '/song/url/v1') {
      urlCallCount += 1;
      const suffix = urlCallCount === 1 ? 'v1' : 'v2';
      return { ok: true, status: 200, json: async () => ({ data: [{ id: body.id, url: `https://m701.music.126.net/${body.id}-${suffix}.mp3`, freeTrialInfo: null }] }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const neteaseMusic = createNeteaseMusicClient({
      apiBaseUrl: 'http://127.0.0.1:18792',
      authFile,
      fetchImpl,
      nowImpl: () => nowMs,
      urlTtlMs: 5000,
    });
    const device = makeFakeDevice();
    const devices = new Map([[device.id, device]]);
    const { spawnImpl } = makeFakeSpawn();
    const { impl: httpsImpl, requests } = makeFakeHttp();
    const lookupImpl = async () => [{ address: '203.0.113.10', family: 4 }];

    const player = createMusicPlayer({
      musicDir: tmpDir,
      prefsFile: path.join(tmpDir, 'prefs.json'),
      neteaseMusic,
      devices,
      spawnImpl,
      httpsImpl,
      lookupImpl,
      pacing: false,
      nowImpl: () => nowMs,
      logger: { warn() {}, log() {}, info() {} },
    });

    const playRes = await player.play({ query: '稻香', deviceId: device.id });
    assert.equal(playRes.ok, true);
    assert.equal(playRes.track.source, 'netease');
    assert.equal(playRes.track.name, '稻香 - 周杰伦');
    assert.equal(playRes.netease.enabled, true);

    // Pause before stream ends, advance clock past TTL, then resume -> must refresh URL
    player.pause();
    nowMs += 10_000;
    const resumed = player.resume();
    assert.equal(resumed.ok, true);
    await player.waitForIdle();
    assert.ok(urlCallCount >= 2, `expected signed URL refresh on resume, got ${urlCallCount} calls`);
    assert.ok(requests.some((r) => String(r.path).includes('2001-v2.mp3')));

    // SSRF defense: private IP returned by DNS lookup must be rejected
    const ssrfPlayer = createMusicPlayer({
      musicDir: tmpDir,
      neteaseMusic,
      devices,
      spawnImpl,
      httpsImpl,
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      pacing: false,
      logger: { warn() {}, log() {}, info() {} },
    });
    const blocked = await ssrfPlayer.play({ query: '稻香', deviceId: device.id });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /Blocked/i);

    // Auto-advance falls back cleanly to idle when remaining remote candidates are VIP/unplayable (no infinite loop / wedged focus)
    const vipTailFetch = async (url, init) => {
      const u = new URL(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      if (u.pathname === '/cloudsearch') {
        return { ok: true, status: 200, json: async () => ({ result: { songs: [{ id: 3001, name: '歌A', ar: [] }, { id: 3002, name: '歌B', ar: [] }] } }) };
      }
      if (u.pathname === '/song/url/v1') {
        if (body.id === 3001) return { ok: true, status: 200, json: async () => ({ data: [{ id: 3001, url: 'https://m701.music.126.net/3001.mp3', freeTrialInfo: null }] }) };
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 3002, url: 'https://m701.music.126.net/3002.mp3', freeTrialInfo: { start: 0, end: 30 } }] }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    const vipTailClient = createNeteaseMusicClient({ apiBaseUrl: 'http://127.0.0.1:18792', authFile, fetchImpl: vipTailFetch });
    const tailPlayer = createMusicPlayer({
      musicDir: tmpDir,
      prefsFile: path.join(tmpDir, 'prefs.json'),
      neteaseMusic: vipTailClient,
      devices,
      spawnImpl: makeFakeSpawn().spawnImpl,
      httpsImpl: makeFakeHttp().impl,
      lookupImpl,
      pacing: false,
      logger: { warn() {}, log() {}, info() {} },
    });
    const tailPlay = await tailPlayer.play({ query: '歌A', deviceId: device.id });
    assert.equal(tailPlay.ok, true);
    await tailPlayer.waitForIdle();
    assert.equal(tailPlayer.getStatus().state, 'idle');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Layer-1 voice command parses and forwards an online song query to the output controller', async () => {
  const cmd = parseLayer1VoiceCommand('放一首周杰伦的晴天');
  assert.equal(cmd.matched, true);
  assert.equal(cmd.command, 'music');
  assert.equal(cmd.action, 'play');
  assert.equal(cmd.query, '周杰伦的晴天');

  const played = [];
  const spoken = [];
  const handled = await executeLayer1VoiceCommand(cmd, {
    device: { id: 'dev-1', conn: { sendJson() {} } },
    musicOutput: {
      control: async (args) => { played.push(args); return { ok: true, track: { name: '晴天 - 周杰伦' } }; },
    },
    speakToDevice: async (_dev, text) => { spoken.push(text); },
  });
  assert.equal(handled, true);
  assert.deepEqual(played, [{ action: 'play', deviceId: 'dev-1', query: '周杰伦的晴天' }]);
  assert.match(spoken[0], /晴天 - 周杰伦/);
});

test('gateway serves /stage/netease and /control/music/netease/status with auth and strict CSP', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'netease-auth.json');
  const gateway = createStackChanGateway({
    host: '127.0.0.1',
    port: 0,
    controlToken: 'ctrl-secret-123',
    neteaseApiUrl: 'http://127.0.0.1:18792',
    neteaseAuthFile: authFile,
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });
  const { port } = await gateway.start();
  try {
    const unauthCtrl = await fetch(`http://127.0.0.1:${port}/control/music/netease/status`);
    assert.equal(unauthCtrl.status, 401);

    const authCtrl = await fetch(`http://127.0.0.1:${port}/control/music/netease/status`, {
      headers: { Authorization: 'Bearer ctrl-secret-123' },
    });
    assert.equal(authCtrl.status, 200);
    const body = await authCtrl.json();
    assert.equal(body.ok, true);
    assert.equal(body.auth.enabled, true);
    assert.equal(body.auth.loggedIn, false);

    const pageRes = await fetch(`http://127.0.0.1:${port}/stage/netease`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /网易云音乐登录/);
    assert.equal(html.includes('innerHTML'), false);
    const setCookie = pageRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /wah_stage=/);

    const stageStatusRes = await fetch(`http://127.0.0.1:${port}/stage/netease/status`, {
      headers: { Cookie: setCookie.split(';')[0] },
    });
    assert.equal(stageStatusRes.status, 200);
    const stageStatus = await stageStatusRes.json();
    assert.equal(stageStatus.ok, true);
    assert.equal(stageStatus.auth.enabled, true);

    const jsRes = await fetch(`http://127.0.0.1:${port}/stage/netease.js`);
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();
    assert.equal(js.includes('innerHTML'), false);
  } finally {
    await gateway.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dual-entry host (publicBaseUrl + lanUrl) issues stage LAN cookie for direct LAN /stage/netease while blocking proxied public requests', async () => {
  const tmpDir = makeTmpDir();
  const authFile = path.join(tmpDir, 'netease-auth.json');
  try {
    const neteaseMusic = createNeteaseMusicClient({ apiBaseUrl: 'http://127.0.0.1:18792', authFile });
    const stageAuthOpts = {
      controlToken: 'ctrl-secret-123',
      publicBaseUrl: 'https://stackchan.example.com',
      lanUrl: 'http://192.168.31.150:18790',
    };
    const handler = createGatewayHttpHandler({
      getStatus: () => ({ ok: true }),
      neteaseMusic,
      checkStageAuth: (req, url) => checkStageRequestAuth(req, url, stageAuthOpts),
      checkControlAuth: () => false,
      stageAuthOpts,
      otaConfig: { publicBaseUrl: stageAuthOpts.publicBaseUrl, lanUrl: stageAuthOpts.lanUrl },
    });

    const invoke = async ({ url = '/stage/netease', remoteAddress, headers }) => {
      let status = 0;
      let resHeaders = {};
      let body = '';
      const res = {
        writeHead(code, h = {}) { status = code; resHeaders = h; },
        end(chunk = '') { body += String(chunk || ''); },
      };
      await handler({ method: 'GET', url, headers, socket: { remoteAddress } }, res);
      return { status, headers: resHeaders, body };
    };

    // Direct LAN browser request -> 200 + wah_stage cookie
    const lanRes = await invoke({
      remoteAddress: '192.168.31.88',
      headers: { host: '192.168.31.150:18790' },
    });
    assert.equal(lanRes.status, 200);
    const cookieHeader = String(lanRes.headers['Set-Cookie'] || '');
    assert.match(cookieHeader, /wah_stage=/);
    const cookiePair = cookieHeader.split(';')[0];

    // Follow-up API request on direct LAN with issued wah_stage cookie -> 200
    const statusRes = await invoke({
      url: '/stage/netease/status',
      remoteAddress: '192.168.31.88',
      headers: { host: '192.168.31.150:18790', cookie: cookiePair },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(JSON.parse(statusRes.body).auth.enabled, true);

    // Proxied public Cloudflare Tunnel request (even with stolen cookie) -> still 401
    const pubRes = await invoke({
      url: '/stage/netease/status',
      remoteAddress: '127.0.0.1',
      headers: { host: 'stackchan.example.com', 'x-forwarded-for': '203.0.113.5', cookie: cookiePair },
    });
    assert.equal(pubRes.status, 401);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
