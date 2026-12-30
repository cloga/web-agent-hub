import test from 'node:test';
import assert from 'node:assert/strict';
import { createYtdlpMediaClient, buildYtdlpVideoArgs } from '../src/ytdlpMedia.mjs';
import { createHomeAssistantClient } from '../src/homeAssistant.mjs';
import {
  TV_APP_CATALOG,
  buildSafeAdbLaunchCommand,
  createTvVideoRouter,
} from '../src/tvVideoRouter.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

function makeMockHa({ devices = [], playMediaOk = true, adbOk = true } = {}) {
  const serviceCalls = [];
  return {
    serviceCalls,
    isEnabled: () => true,
    listDevices: async () => ({ ok: true, count: devices.length, devices }),
    callService: async (domain, service, data) => {
      serviceCalls.push({ domain, service, data });
      if (domain === 'media_player' && service === 'play_media') {
        return playMediaOk ? { ok: true, domain, service } : { ok: false, error: 'DLNA player rejected stream' };
      }
      if (domain === 'androidtv' && service === 'adb_command') {
        return adbOk ? { ok: true, domain, service } : { ok: false, error: 'ADB offline' };
      }
      return { ok: true, domain, service };
    },
  };
}

test('buildSafeAdbLaunchCommand rejects Object.prototype keys like constructor and __proto__', () => {
  assert.equal(Object.getPrototypeOf(TV_APP_CATALOG), null);
  assert.equal(buildSafeAdbLaunchCommand({ app: 'constructor' }).ok, false);
  assert.equal(buildSafeAdbLaunchCommand({ app: '__proto__' }).ok, false);
  assert.equal(buildSafeAdbLaunchCommand({ app: 'toString' }).ok, false);
});

test('ytdlpMedia.resolveVideo uses DLNA-friendly mp4 format, -- separator, and SSRF validation', async () => {
  const args = buildYtdlpVideoArgs('--exec=id');
  assert.equal(args[args.length - 2], '--');
  assert.equal(args[args.length - 1], '--exec=id');
  assert.ok(args.includes('best[ext=mp4][vcodec!=none][acodec!=none]/best[vcodec!=none][acodec!=none]/best'));

  const calls = [];
  const client = createYtdlpMediaClient({
    lookupImpl: publicLookup,
    execFileImpl: (bin, execArgs, opts, cb) => {
      calls.push({ bin, execArgs, opts });
      cb(null, '航拍中国\t央视纪录片\thttps://www.bilibili.com/video/BV1xx\thttps://cdn.example.com/video/hangpai.mp4\n', '');
    },
  });

  const res = await client.resolveVideo('航拍中国');
  assert.equal(res.ok, true);
  assert.equal(res.video.title, '航拍中国');
  assert.equal(res.video.uploader, '央视纪录片');
  assert.equal(res.video.url, 'https://cdn.example.com/video/hangpai.mp4');
  assert.equal(res.video.source, 'bilibili');
  assert.equal(res.video.webpageUrl, 'https://www.bilibili.com/video/BV1xx');
  assert.equal(calls[0].execArgs[calls[0].execArgs.length - 1], 'bilisearch1:航拍中国');
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.maxBuffer, 256 * 1024);

  // SSRF blocks private direct URL before execFile
  const prevLen = calls.length;
  const blocked = await client.resolveVideo('http://127.0.0.1:8080/private.mp4');
  assert.equal(blocked.ok, false);
  assert.equal(calls.length, prevLen);
});

test('homeAssistant.callService allows media_player/play_media and androidtv/adb_command while blocking system domains', async () => {
  const fetchCalls = [];
  const ha = createHomeAssistantClient({
    baseUrl: 'http://192.168.1.50:8123',
    token: 'ha-token-123',
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });

  const dlnaRes = await ha.callService('media_player', 'play_media', {
    entity_id: 'media_player.xiaomi_tv_dlna',
    media_content_id: 'https://cdn.example.com/v.mp4',
    media_content_type: 'video/mp4',
  });
  assert.equal(dlnaRes.ok, true);
  assert.equal(fetchCalls[0].url, 'http://192.168.1.50:8123/api/services/media_player/play_media');

  const adbRes = await ha.callService('androidtv', 'adb_command', {
    entity_id: 'media_player.android_tv',
    command: 'monkey -p com.ktcp.video -c android.intent.category.LAUNCHER 1',
  });
  assert.equal(adbRes.ok, true);
  assert.equal(fetchCalls[1].url, 'http://192.168.1.50:8123/api/services/androidtv/adb_command');

  const blocked = await ha.callService('shell_command', 'run_evil', {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'BLOCKED_DOMAIN');
});

test('Route A: DLNA via ytdlpMedia.resolveVideo dispatches media_player.play_media', async () => {
  const ha = makeMockHa({
    devices: [
      { entityId: 'media_player.xiaomi_tv_dlna', domain: 'media_player', name: '小米电视 DLNA', state: 'idle' },
      { entityId: 'media_player.android_tv_living', domain: 'media_player', name: '客厅 Android TV', state: 'idle' },
    ],
  });
  const ytdlpMedia = {
    resolveVideo: async (q) => ({
      ok: true,
      video: {
        title: q,
        uploader: 'UP主',
        name: `${q} - UP主`,
        url: 'https://cdn.example.com/public.mp4',
        source: 'bilibili',
      },
    }),
  };

  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia, lookupImpl: publicLookup });
  const res = await router.playVideo({ query: '航拍中国' });
  assert.equal(res.ok, true);
  assert.equal(res.route, 'dlna');
  assert.equal(res.entityId, 'media_player.xiaomi_tv_dlna');
  assert.equal(res.title, '航拍中国 - UP主');
  assert.equal(res.url, 'https://cdn.example.com/public.mp4');
  assert.equal(ha.serviceCalls.length, 1);
  assert.equal(ha.serviceCalls[0].domain, 'media_player');
  assert.equal(ha.serviceCalls[0].service, 'play_media');
  assert.equal(ha.serviceCalls[0].data.media_content_type, 'video/mp4');
});

test('Route B: explicit app launches allowlisted Android TV app with shell-safe ADB command', async () => {
  const built = buildSafeAdbLaunchCommand({ app: 'tencent', query: '三体; rm -rf / && $(id)' });
  assert.equal(built.ok, true);
  assert.equal(built.pkg, TV_APP_CATALOG.tencent.pkg);
  assert.equal(built.command, 'monkey -p com.ktcp.video -c android.intent.category.LAUNCHER 1');
  assert.doesNotMatch(built.query, /[;&|`$<>\\'"\r\n\0]/);

  const ytBuilt = buildSafeAdbLaunchCommand({ app: 'youtube', query: 'lofi; $(whoami)' });
  assert.equal(ytBuilt.ok, true);
  assert.match(ytBuilt.command, /^am start -a android\.intent\.action\.VIEW -d https:\/\/www\.youtube\.com\/results\?search_query=/);
  assert.doesNotMatch(ytBuilt.command, /[;&|`$<>\\'"]/);

  const ha = makeMockHa({
    devices: [
      { entityId: 'media_player.android_tv_living', domain: 'media_player', name: '客厅 Android TV', state: 'standby' },
    ],
  });
  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia: { resolveVideo: async () => ({ ok: false }) }, lookupImpl: publicLookup });
  const res = await router.playVideo({ app: 'tencent', query: '三体' });
  assert.equal(res.ok, true);
  assert.equal(res.route, 'adb');
  assert.equal(res.entityId, 'media_player.android_tv_living');
  assert.equal(res.app, 'tencent');
  assert.equal(ha.serviceCalls[0].domain, 'androidtv');
  assert.equal(ha.serviceCalls[0].service, 'adb_command');
});

test('Auto mode falls back from Route A failure to Route B when Android TV ADB entity exists', async () => {
  const ha = makeMockHa({
    devices: [
      { entityId: 'media_player.xiaomi_tv_dlna', domain: 'media_player', name: '小米电视 DLNA', state: 'idle' },
      { entityId: 'media_player.android_tv_living', domain: 'media_player', name: '客厅 Android TV', state: 'idle' },
    ],
    playMediaOk: false,
  });
  const ytdlpMedia = {
    resolveVideo: async () => ({ ok: false, error: '该剧为版权 VIP 片源' }),
  };

  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia, lookupImpl: publicLookup });
  const res = await router.playVideo({ query: '庆余年电视剧', mode: 'auto' });
  assert.equal(res.ok, true);
  assert.equal(res.route, 'adb');
  assert.equal(res.app, 'tencent');
  assert.equal(res.entityId, 'media_player.android_tv_living');
  assert.match(res.fallbackFrom, /VIP/);
});

test('Returns actionable Chinese hint when neither DLNA nor Android TV entity is configured', async () => {
  const ha = makeMockHa({ devices: [] });
  const ytdlpMedia = {
    resolveVideo: async () => ({
      ok: true,
      video: { title: '测试', uploader: '', name: '测试', url: 'https://cdn.example.com/a.mp4', source: 'bilibili' },
    }),
  };
  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia, lookupImpl: publicLookup });
  const res = await router.playVideo({ query: '测试视频' });
  assert.equal(res.ok, false);
  assert.match(res.hint, /DLNA/);
  assert.match(res.hint, /Android Debug Bridge/);

  const adbOnly = await router.playVideo({ app: 'bilibili', mode: 'adb' });
  assert.equal(adbOnly.ok, false);
  assert.match(adbOnly.hint, /Android Debug Bridge/);
});

test('Rejects private/loopback video URLs (SSRF protection) without calling Home Assistant', async () => {
  const ha = makeMockHa({
    devices: [
      { entityId: 'media_player.xiaomi_tv_dlna', domain: 'media_player', name: '小米电视 DLNA', state: 'idle' },
      { entityId: 'media_player.android_tv_living', domain: 'media_player', name: '客厅 Android TV', state: 'idle' },
    ],
  });
  const router = createTvVideoRouter({
    homeAssistant: ha,
    ytdlpMedia: { resolveVideo: async () => ({ ok: false }) },
    lookupImpl: privateLookup,
  });

  const directLoopback = await router.playVideo({ url: 'http://127.0.0.1:8080/internal.mp4' });
  assert.equal(directLoopback.ok, false);
  assert.match(directLoopback.error, /Blocked/i);
  assert.equal(ha.serviceCalls.length, 0);

  const privateDns = await router.playVideo({ url: 'https://internal.example.com/secret.mp4' });
  assert.equal(privateDns.ok, false);
  assert.match(privateDns.error, /Blocked/i);
  assert.equal(ha.serviceCalls.length, 0);
});

test('hubConnectorCommands dispatches and projects tv_play_video cleanly', async () => {
  const res = await executeConnectorCommand('tv_play_video', { query: '航拍中国' }, {
    tvPlayVideo: async (p) => ({
      ok: true,
      route: 'dlna',
      entityId: 'media_player.xiaomi_tv_dlna',
      title: p.query,
      url: 'https://cdn.example.com/a.mp4',
      secret: 'DROP',
    }),
  });
  assert.equal(res.ok, true);
  const projected = projectConnectorCommandResult('tv_play_video', res);
  assert.deepEqual(projected, {
    route: 'dlna',
    entityId: 'media_player.xiaomi_tv_dlna',
    title: '航拍中国',
  });
});
