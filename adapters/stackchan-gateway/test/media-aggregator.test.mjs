import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createYtdlpMediaClient, buildYtdlpArgs } from '../src/ytdlpMedia.mjs';
import { createMusicAssistantClient, validateMusicAssistantUrl } from '../src/musicAssistant.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }];

function makeFakeDevice(id = 'dev-1') {
  return {
    id,
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    conn: { readyState: 'open', sendJson() {}, sendBinary() {} },
  };
}

function makeFakeSpawn() {
  return () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      child.stdout.end();
      child.emit('close', 0);
    };
    setImmediate(() => {
      child.stdout.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('ytdlpMedia uses strict -- separator, CJK bilisearch5 with ytsearch1 fallback, and SSRF checks', async (t) => {
  const proxy = 'socks5h://127.0.0.1:1080';
  const originalProxy = process.env.STACKCHAN_YTDLP_PROXY;
  process.env.STACKCHAN_YTDLP_PROXY = proxy;
  t.after(() => {
    if (originalProxy === undefined) delete process.env.STACKCHAN_YTDLP_PROXY;
    else process.env.STACKCHAN_YTDLP_PROXY = originalProxy;
  });
  const calls = [];
  const client = createYtdlpMediaClient({
    bin: 'yt-dlp',
    lookupImpl: publicLookup,
    nowImpl: () => 1_700_000_000_000,
    execFileImpl: (bin, args, opts, cb) => {
      calls.push({ bin, args, opts });
      const target = args[args.length - 1];
      if (args.includes('--version')) {
        cb(null, '2026.12.01\n', '');
        return;
      }
      if (target.startsWith('bilisearch5:')) {
        cb(new Error('bilibili temporarily unavailable'), '', 'HTTP Error 412');
        return;
      }
      cb(null, '稻香\t周杰伦\thttps://cdn.example.com/audio/daoxiang.m4a\n', '');
    },
  });

  assert.equal(await client.isAvailable(), true);
  assert.equal(client.getStatus().available, true);

  // Leading hyphen query MUST be placed after `--` so yt-dlp cannot parse it as a flag
  const flagArgs = buildYtdlpArgs('--exec=rm');
  assert.equal(flagArgs[flagArgs.length - 2], '--');
  assert.equal(flagArgs[flagArgs.length - 1], '--exec=rm');

  // CJK query tries bilisearch5 first, then falls back to ytsearch1
  const res = await client.searchAndResolve('稻香');
  assert.equal(res.ok, true);
  assert.equal(res.track.source, 'ytdlp');
  assert.equal(res.track.name, '稻香 - 周杰伦');
  assert.equal(res.track.input, 'https://cdn.example.com/audio/daoxiang.m4a');
  assert.ok(res.track.urlExpiresAtMs > 1_700_000_000_000);
  const searchTargets = calls.filter((c) => !c.args.includes('--version')).map((c) => c.args[c.args.length - 1]);
  assert.deepEqual(searchTargets, ['bilisearch5:稻香', 'ytsearch1:稻香']);
  assert.equal(calls[1].args.includes('--proxy'), false);
  assert.match(calls[1].args[calls[1].args.indexOf('--user-agent') + 1], /^Mozilla\/5\.0/);
  assert.equal(calls[2].args.includes('--user-agent'), false);
  const proxyIndex = calls[2].args.indexOf('--proxy');
  assert.ok(proxyIndex >= 0 && proxyIndex < calls[2].args.indexOf('--'));
  assert.equal(calls[2].args[proxyIndex + 1], proxy);
  assert.equal(calls[1].opts.windowsHide, true);
  assert.equal(calls[1].opts.maxBuffer, 256 * 1024);

  // SSRF check blocks private/loopback direct URLs BEFORE invoking yt-dlp
  const prevCount = calls.length;
  const blockedInput = await client.searchAndResolve('http://127.0.0.1:8080/secret.mp3');
  assert.equal(blockedInput.ok, false);
  assert.equal(calls.length, prevCount);

  // SSRF check blocks private resolved audio URLs
  const ssrfClient = createYtdlpMediaClient({
    lookupImpl: privateLookup,
    execFileImpl: (_bin, _args, _opts, cb) => {
      cb(null, 'Track\tArtist\thttps://internal.example.com/stream.m4a\n', '');
    },
  });
  const blockedResolved = await ssrfClient.searchAndResolve('test song', { source: 'youtube' });
  assert.equal(blockedResolved.ok, false);
  assert.match(blockedResolved.error, /Blocked/i);
});

test('ytdlpMedia accepts only credential-free loopback proxy URLs and keeps Bilibili video targets off the proxy', async () => {
  const warnings = [];
  let args;
  const createClient = (proxyUrl) => createYtdlpMediaClient({
    proxyUrl,
    lookupImpl: publicLookup,
    logger: { warn: (message) => warnings.push(message) },
    execFileImpl: (_bin, execArgs, _opts, cb) => {
      args = execArgs;
      cb(null, 'Video\tArtist\thttps://example.com/watch\thttps://cdn.example.com/video.mp4\n', '');
    },
  });

  for (const proxy of ['http://localhost:3128', 'https://127.0.0.1:8443', 'socks5://[::1]:1080']) {
    assert.equal((await createClient(proxy).resolveVideo('https://youtube.com/watch?v=test')).ok, true);
    assert.ok(args.includes('--proxy'));
    assert.equal(args[args.indexOf('--proxy') + 1], proxy);
  }
  const client = createClient('socks5://[::1]:1080');
  for (const target of ['https://www.bilibili.com/video/BV123', 'https://b23.tv/short']) {
    assert.equal((await client.resolveVideo(target)).ok, true);
    assert.equal(args.includes('--proxy'), false);
    assert.match(args[args.indexOf('--user-agent') + 1], /^Mozilla\/5\.0/);
    assert.ok(args.includes('Referer:https://www.bilibili.com/'));
  }
  await client.resolveVideo('https://b23.tv.example.com/video');
  assert.equal(args.includes('--proxy'), true);
  assert.equal(args.includes('--user-agent'), false);

  const invalid = [
    'http://192.168.0.1:3128', 'http://localhost.example.com:8080', 'http://127.1:8080', 'file://localhost',
    'http://user:fixture-secret@127.0.0.1:1080', 'http://localhost:65536', 'http://localhost:1080/path',
    'http://localhost:1080?x=y', 'http://localhost:1080#x', 'http://local\thost:1080', 'http://localhost:1080\r\n--exec=oops',
  ];
  for (const proxy of invalid) {
    assert.equal((await createClient(proxy).resolveVideo('https://youtube.com/watch?v=test')).ok, true);
    assert.equal(args.includes('--proxy'), false);
    assert.ok(!args.includes(proxy));
  }
  assert.equal(warnings.length, invalid.length);
  assert.ok(warnings.every((message) => message === warnings[0] && message.includes('STACKCHAN_YTDLP_PROXY')));
  assert.doesNotMatch(warnings.join('\n'), /fixture-secret/);
});

test('ytdlpMedia marks available=false on ENOENT without retrying fallback prefix', async () => {
  let execCount = 0;
  const client = createYtdlpMediaClient({
    bin: 'missing-yt-dlp',
    lookupImpl: publicLookup,
    execFileImpl: (_bin, _args, _opts, cb) => {
      execCount += 1;
      const err = new Error('spawn missing-yt-dlp ENOENT');
      err.code = 'ENOENT';
      cb(err, '', '');
    },
  });

  const res = await client.searchAndResolve('青花瓷');
  assert.equal(res.ok, false);
  assert.equal(execCount, 1);
  assert.equal(client.getStatus().available, false);
});

test('musicPlayer automatically falls back to ytdlpMedia when Netease fails or is disabled, and supports explicit source', async () => {
  const device = makeFakeDevice();
  const devices = new Map([[device.id, device]]);
  const ytdlpCalls = [];
  const ytdlpMedia = {
    isEnabled: () => true,
    getStatus: () => ({ enabled: true, available: true, bin: 'yt-dlp' }),
    searchAndResolve: async (query, opts) => {
      ytdlpCalls.push({ query, opts });
      if (query === '双源失败') return { ok: false, error: '网络连接已重置' };
      return {
        ok: true,
        track: {
          kind: 'url',
          source: 'ytdlp',
          name: `${query} (yt-dlp)`,
          input: 'https://cdn.example.com/fallback.m4a',
          urlExpiresAtMs: Date.now() + 60_000,
        },
      };
    },
  };
  const failingNetease = {
    isEnabled: () => true,
    getAuthStatus: () => ({ enabled: true, loggedIn: false }),
    searchAndResolve: async () => ({ ok: false, error: '该歌曲为 VIP 试听，无法播放完整版' }),
  };
  const httpsImpl = { get(_opts, cb) {
    const s = new PassThrough();
    s.statusCode = 200;
    queueMicrotask(() => { cb(s); s.end(); });
    return new EventEmitter();
  } };

  const player = createMusicPlayer({
    prefsFile: null,
    neteaseMusic: failingNetease,
    ytdlpMedia,
    devices,
    spawnImpl: makeFakeSpawn(),
    lookupImpl: publicLookup,
    httpsImpl,
    pacing: false,
  });

  // 1. Auto fallback from Netease failure -> ytdlpMedia
  const res1 = await player.play({ query: '晴天' });
  assert.equal(res1.ok, true);
  assert.equal(res1.track.source, 'ytdlp');
  assert.equal(res1.ytdlp.enabled, true);
  assert.equal(ytdlpCalls[0].query, '晴天');
  assert.equal(ytdlpCalls[0].opts.source, 'auto');
  assert.ok(ytdlpCalls[0].opts.signal instanceof AbortSignal);
  player.stop();

  // 2. Explicit source='bilibili' bypasses Netease
  const res2 = await player.play({ query: '孤勇者', source: 'bilibili' });
  assert.equal(res2.ok, true);
  assert.equal(ytdlpCalls[1].query, '孤勇者');
  assert.equal(ytdlpCalls[1].opts.source, 'bilibili');
  player.stop();

  // 3. Explicit source='netease' does NOT fall back to ytdlpMedia
  const res3 = await player.play({ query: '七里香', source: 'netease' });
  assert.equal(res3.ok, false);
  assert.equal(ytdlpCalls.length, 2);

  const bothFailed = await player.play({ query: '双源失败', source: 'auto' });
  assert.deepEqual(bothFailed, {
    ok: false, error: '网易云失败（该歌曲为 VIP 试听，无法播放完整版）；yt-dlp 回退失败（网络连接已重置）',
  });
});

test('musicAssistant validates loopback/LAN URLs, handles RPCs, and never leaks token', async () => {
  assert.equal(validateMusicAssistantUrl('http://127.0.0.1:8095/'), 'http://127.0.0.1:8095');
  assert.equal(validateMusicAssistantUrl('http://192.168.1.88:8095'), 'http://192.168.1.88:8095');
  assert.equal(validateMusicAssistantUrl('https://evil.example.com:8095'), '');
  assert.equal(validateMusicAssistantUrl('http://user:pass@127.0.0.1:8095'), '');

  const rpcCalls = [];
  const ma = createMusicAssistantClient({
    baseUrl: 'http://127.0.0.1:8095',
    token: 'SUPER_SECRET_MA_TOKEN',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      rpcCalls.push({ url, auth: init.headers.Authorization, body });
      if (body.command === 'players/all') {
        const players = Array.from({ length: 35 }, (_, i) => ({
          player_id: `speaker_${i}`,
          display_name: `Speaker ${i}`,
          state: i === 0 ? 'playing' : 'idle',
          available: i !== 0,
          volume_level: 55,
        }));
        return { ok: true, status: 200, text: async () => JSON.stringify(players) };
      }
      if (body.command === 'music/search') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            tracks: [{ uri: 'spotify://track/abc', name: '青花瓷', artists: [{ name: '周杰伦' }], provider: 'spotify' }],
          }),
        };
      }
      if (body.command === 'player_queues/play_media' || body.command.startsWith('players/cmd/')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });

  const status = ma.getStatus();
  assert.deepEqual(status, { configured: true, enabled: true, baseUrl: 'http://127.0.0.1:8095' });
  assert.doesNotMatch(JSON.stringify(status), /SUPER_SECRET_MA_TOKEN/);

  // Bounded to 30 players
  const listed = await ma.listPlayers();
  assert.equal(listed.ok, true);
  assert.equal(listed.players.length, 30);
  assert.equal(listed.players[0].playerId, 'speaker_0');
  assert.equal(listed.players[0].available, false);

  // playMedia auto-searches & picks first available player (speaker_1)
  const played = await ma.playMedia({ query: '青花瓷' });
  assert.equal(played.ok, true);
  assert.equal(played.playerId, 'speaker_1');
  assert.equal(played.playerName, 'Speaker 1');
  assert.equal(played.trackName, '青花瓷 - 周杰伦');
  assert.equal(played.uri, 'spotify://track/abc');

  // controlPlayer validates action
  const ctrl = await ma.controlPlayer({ playerId: 'speaker_1', action: 'pause' });
  assert.equal(ctrl.ok, true);
  assert.equal(ctrl.action, 'pause');
  const badCtrl = await ma.controlPlayer({ playerId: 'speaker_1', action: 'reboot' });
  assert.equal(badCtrl.ok, false);
  assert.equal(rpcCalls[0].auth, 'Bearer SUPER_SECRET_MA_TOKEN');
});

test('gateway and hubDeviceSync expose musicAssistant & ytdlp diagnostics and 4 music_assistant_* RPCs', async () => {
  const gw = createStackChanGateway({ lanPresenceProbe: false });
  assert.equal(typeof gw.musicAssistantStatus, 'function');
  assert.equal(typeof gw.musicAssistantPlayers, 'function');
  assert.equal(typeof gw.musicAssistantPlay, 'function');
  assert.equal(typeof gw.musicAssistantControl, 'function');
  const gwStatus = gw.getStatus();
  assert.ok(gwStatus.musicAssistant && typeof gwStatus.musicAssistant.enabled === 'boolean');
  assert.ok(gwStatus.ytdlp && typeof gwStatus.ytdlp.enabled === 'boolean');
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/ytdlpMedia.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/musicAssistant.mjs'));

  const mockGateway = {
    getStatus: () => ({
      connectedDevices: [],
      musicAssistant: { configured: true, enabled: true, baseUrl: 'http://127.0.0.1:8095', token: 'SECRET_MA' },
      ytdlp: { enabled: true, available: true, bin: 'yt-dlp' },
      music: { state: 'idle' },
    }),
    musicAssistantStatus: () => ({ configured: true, enabled: true, baseUrl: 'http://127.0.0.1:8095', token: 'SECRET_MA' }),
    musicAssistantPlayers: async () => ({
      ok: true,
      players: [{ playerId: 'ma_1', name: '客厅音箱', state: 'idle', available: true, volume: 40 }],
    }),
    musicAssistantPlay: async (p) => ({
      ok: true,
      playerId: p.playerId || 'ma_1',
      playerName: '客厅音箱',
      trackName: '晴天 - 周杰伦',
      uri: 'library://track/1',
    }),
    musicAssistantControl: async (p) => ({ ok: true, playerId: p.playerId, action: p.action }),
  };

  const posted = [];
  let beatNum = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-ma',
    deviceId: 'stackchan-dell-7400',
    gateway: mockGateway,
    fetchImpl: async (_url, init) => {
      beatNum += 1;
      posted.push(JSON.parse(init.body));
      if (beatNum === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            commands: [
              { commandId: 'm1', action: 'music_assistant_status', payload: {} },
              { commandId: 'm2', action: 'music_assistant_players', payload: {} },
              { commandId: 'm3', action: 'music_assistant_play', payload: { query: '晴天' } },
              { commandId: 'm4', action: 'music_assistant_control', payload: { playerId: 'ma_1', action: 'pause' } },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
    },
  });

  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(posted.length >= 2);
  assert.equal(posted[0].diagnostics.musicAssistant.enabled, true);
  assert.equal(posted[0].diagnostics.musicAssistant.token, undefined);
  assert.equal(posted[0].diagnostics.ytdlp.enabled, true);
  assert.equal(posted[0].diagnostics.ytdlp.available, true);
  assert.doesNotMatch(JSON.stringify(posted), /SECRET_MA/);

  const byId = new Map(posted[1].commandResults.map((r) => [r.commandId, r]));
  assert.equal(byId.get('m1').enabled, true);
  assert.equal(byId.get('m2').players[0].playerId, 'ma_1');
  assert.equal(byId.get('m3').uri, 'library://track/1');
  assert.equal(byId.get('m4').action, 'pause');
});
