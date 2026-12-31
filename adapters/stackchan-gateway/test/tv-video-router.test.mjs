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
import { MCP_TOOLS } from '../src/mcpServer.mjs';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

const dlna = { entityId: 'media_player.xiaomi_tv_dlna', name: '小米电视 DLNA', state: 'idle' };
const adb = { entityId: 'media_player.android_tv_living', name: '客厅 Android TV', state: 'idle' };
const miot = { entityId: 'media_player.xiaomi_cn_mitv_living', name: '客厅小米电视', state: 'idle' };
const xiaomiVoiceSearch = 'am startservice -n com.xiaomi.voicecontrol/.VoiceControlService -a com.xiaomi.mitv.voice.EXTERNAL_TEXT_STOP --es query';
const xiaomiGlobalSearch = 'am start -a android.search.action.GLOBAL_SEARCH --es query';
const xiaomiHome = 'am start -n com.mitv.tvhome/.MainActivity';
const xiaomiLegacyHome = 'monkey -p com.mitv.video -c android.intent.category.LAUNCHER 1';

function adbCommands(ha) {
  return ha.serviceCalls.map(({ data }) => data.command.split('; printf ')[0]);
}

function adbOutput(command, output = 'Starting: Intent {}', exitCode = 0) {
  const receipt = /wah-tv:[a-f0-9-]+:/.exec(command)?.[0];
  return receipt ? `${output}\n${receipt}${exitCode}` : output;
}

function makeMockHa({ devices = [], playMediaOk = true, adbOk = true, adbResponse } = {}) {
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
        if (!adbOk) return { ok: false, error: 'ADB offline' };
        const output = adbResponse?.(data.command) ?? adbOutput(data.command);
        return { ok: true, data: { service_response: { [data.entity_id]: { adb_response: output } } } };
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

test('Both tool schemas advertise the native application catalog', () => {
  const mcp = MCP_TOOLS.find(({ name }) => name === 'tv_play_video');
  const hub = buildGlobalConnectorTools({}, { sessionId: 's_tv' }).find(({ name }) => name === 'tv_play_video');
  assert.deepEqual(mcp.inputSchema.properties.app.enum, Object.keys(TV_APP_CATALOG));
  assert.deepEqual(hub.parameters.properties.app.enum, Object.keys(TV_APP_CATALOG));
  for (const tool of [mcp, hub]) {
    assert.match(tool.description, /Xiaomi.*manualStepHint.*other apps/);
  }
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

test('HA capability discovery finds a renamed ADB TV and an unnamed PLAY_MEDIA renderer', async () => {
  const calls = [];
  const homeAssistant = createHomeAssistantClient({
    baseUrl: 'http://homeassistant.local:8123', token: 'fixture-only',
    fetchImpl: async (url, init) => {
      const { pathname, search } = new URL(url);
      if (pathname === '/api/states') {
        return { ok: true, text: async () => JSON.stringify([
          { entity_id: miot.entityId, state: 'idle', attributes: { supported_features: 512 } },
          { entity_id: 'media_player.living_room', state: 'idle', attributes: { adb_response: null } },
          { entity_id: 'media_player.receiver', state: 'idle', attributes: { supported_features: 513 } },
        ]) };
      }
      const data = JSON.parse(init.body);
      calls.push({ pathname, search, data });
      return { ok: true, text: async () => JSON.stringify({
        changed_states: [], service_response: { [data.entity_id]: { adb_response: adbOutput(data.command) } },
      }) };
    },
  });
  const router = createTvVideoRouter({ homeAssistant, lookupImpl: publicLookup, defaultApp: '' });
  assert.equal((await router.playVideo({ query: '三体' })).entityId, 'media_player.living_room');
  assert.equal((await router.playVideo({ url: 'https://cdn.example.com/sample.mp4' })).entityId, 'media_player.receiver');
  assert.deepEqual(calls.map(({ pathname, search }) => pathname + search), [
    '/api/services/androidtv/adb_command?return_response', '/api/services/media_player/play_media',
  ]);
});

test('Legacy HA reads back unreported state changes and retries a stale receipt once', async () => {
  const requests = [];
  const commands = [];
  let launches = 0;
  let published;
  const homeAssistant = createHomeAssistantClient({
    baseUrl: 'http://homeassistant.local:8123', token: 'fixture-only',
    fetchImpl: async (url, init) => {
      const { pathname, search } = new URL(url);
      requests.push(pathname + search);
      if (pathname === '/api/states') {
        return { ok: true, text: async () => JSON.stringify([{ entity_id: adb.entityId, state: 'idle' }]) };
      }
      if (pathname === `/api/states/${adb.entityId}`) {
        return { ok: true, text: async () => JSON.stringify(published) };
      }
      if (search) return { ok: false, status: 400, text: async () => JSON.stringify({
        message: 'Service does not support responses. Remove return_response from request.',
      }) };
      const { command } = JSON.parse(init.body);
      commands.push(command);
      const output = adbOutput(command, 'Events injected: 1');
      if (++launches === 3) return { ok: true, text: async () => '[]' }; // Action skipped; previous result remains.
      published = { entity_id: adb.entityId, state: 'idle', attributes: { adb_response: output } };
      return { ok: true, text: async () => JSON.stringify(launches === 1 ? [published] : []) };
    },
  });
  const router = createTvVideoRouter({ homeAssistant });
  for (let i = 0; i < 2; i++) {
    const res = await router.playVideo({ app: 'mango' });
    assert.equal(res.route, 'adb');
    assert.equal(res.searchSupported, false);
  }
  const recovered = await router.playVideo({ app: 'mango' });
  assert.equal(recovered.route, 'adb');
  assert.equal(recovered.searchSupported, false);
  assert.notEqual(commands[2], commands[3], 'retry must use a fresh receipt');
  const action = '/api/services/androidtv/adb_command';
  assert.deepEqual(requests, [
    '/api/states', `${action}?return_response`, action,
    '/api/states', action, `/api/states/${adb.entityId}`,
    '/api/states', action, `/api/states/${adb.entityId}`, action, `/api/states/${adb.entityId}`,
  ]);
});

test('An unavailable ADB target cannot report success from either HA response shape', async () => {
  for (const legacy of [true, false]) {
    const homeAssistant = makeMockHa({ devices: [adb, dlna] });
    const cast = homeAssistant.callService;
    const calls = [];
    homeAssistant.callService = async (domain, service, data) => {
      calls.push(service);
      if (service === 'play_media') return cast(domain, service, data);
      const attributes = { adb_response: adbOutput(data.command) };
      const changed = [
        { entity_id: adb.entityId, state: 'idle', attributes },
        { entity_id: adb.entityId, state: 'unavailable', attributes },
      ];
      return { ok: true, data: legacy ? changed : {
        changed_states: changed, service_response: { [adb.entityId]: attributes },
      } };
    };
    const router = createTvVideoRouter({
      homeAssistant, lookupImpl: publicLookup,
      ytdlpMedia: { resolveVideo: async () => ({ ok: true, video: { url: 'https://cdn.example.com/public.mp4' } }) },
    });
    const res = await router.playVideo({ query: '航拍中国' });
    assert.equal(res.ok, false, legacy ? 'legacy response' : 'structured response');
    assert.match(res.error, /ADB.*离线/);
    assert.deepEqual(calls, ['adb_command']);
  }
});

test('An uncorrelated modern ADB response never claims the app opened', async () => {
  const homeAssistant = makeMockHa({ devices: [adb], adbResponse: () => 'Starting: Intent {}' });
  const router = createTvVideoRouter({ homeAssistant });
  const res = await router.playVideo({ app: 'xiaomi', query: '航拍中国' });
  assert.equal(res.ok, false);
  assert.match(res.error, /ADB 执行结果/);
  assert.match(res.manualStepHint, /请用遥控器.*航拍中国/);
  assert.doesNotMatch(res.manualStepHint, /已打开/);
  assert.equal(res.doNotRetryOtherApps, true);
  assert.equal(res.searchSupported, false);
  assert.deepEqual(adbCommands(homeAssistant), [
    `${xiaomiVoiceSearch} '搜索航拍中国'`, `${xiaomiVoiceSearch} '搜索航拍中国'`,
  ]);
});

test('TV target overrides accept only a single media_player entity', async () => {
  const homeAssistant = makeMockHa({ devices: [adb, dlna] });
  const router = createTvVideoRouter({ homeAssistant, lookupImpl: publicLookup });
  for (const key of ['playerEntityId', 'adbEntityId']) {
    for (const value of ['all', 'light.living', `${adb.entityId},${dlna.entityId}`, [adb.entityId]]) {
      const res = await router.playVideo({ query: '航拍中国', [key]: value });
      assert.equal(res.ok, false, `${key}: ${value}`);
      assert.match(res.error, new RegExp(key));
    }
  }
  assert.deepEqual(homeAssistant.serviceCalls, []);
});

test('Explicit DLNA mode resolves a public video even when ADB is available', async () => {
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
  const res = await router.playVideo({ query: '航拍中国', mode: 'dlna' });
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

test('TV app commands drop shell metacharacters and report when remote selection is needed', () => {
  const query = '三体 \u3000 (HD);&|`$<>\\\'"\r\n\0\t\u001b\u007f\u0085\u2028\u2029\u202e\u200b[]';
  const sanitized = '三体 HD';
  const encoded = '%E4%B8%89%E4%BD%93%20HD';
  const cases = [
    ['xiaomi', 'com.mitv.tvhome', true, `${xiaomiVoiceSearch} '搜索${sanitized}'`],
    ['mango', 'com.hunantv.license', true, `am start -a android.intent.action.SEARCH --es query '${sanitized}' com.hunantv.license`],
    ['tencent', 'com.ktcp.video', true, `am start -a android.intent.action.VIEW -d 'tenvideo2://?action=9&search_key=${encoded}' com.ktcp.video`],
    ['youtube', 'com.google.android.youtube.tv', true, `am start -a android.intent.action.VIEW -d 'https://www.youtube.com/results?search_query=${encoded}' com.google.android.youtube.tv`],
  ];
  for (const [app, pkg, supported, command] of cases) {
    const built = buildSafeAdbLaunchCommand({ app, query });
    assert.equal(built.pkg, pkg, app);
    assert.equal(built.query, sanitized, app);
    assert.equal(built.command, command, app);
    assert.equal(built.searchSupported, supported, app);
    assert.match(built.manualStepHint, /遥控器确认选片/, app);
    const home = buildSafeAdbLaunchCommand({ app, query: '\ud800;&' });
    assert.equal(home.command, app === 'xiaomi' ? xiaomiHome : `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    assert.equal(home.searchSupported, false);
  }
});

test('Xiaomi sends one search prefix with raw UTF-8 and at most 80 title characters', () => {
  const longTitle = '影'.repeat(79) + '🎬';
  for (const query of [`搜索${longTitle}尾`, `${longTitle}尾`]) {
    const built = buildSafeAdbLaunchCommand({ app: 'xiaomi', query });
    assert.equal(built.command, `${xiaomiVoiceSearch} '搜索${longTitle}'`);
  }
  assert.equal(buildSafeAdbLaunchCommand({ app: 'xiaomi', query: '--user 0' }).command, `${xiaomiVoiceSearch} '搜索--user 0'`);
});

test('Auto uses Xiaomi unless the request names a platform or explicitly selects an app', async () => {
  const ha = makeMockHa({ devices: [dlna, adb] });
  const ytdlpMedia = { resolveVideo: () => assert.fail('native-first route must skip public search') };
  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia, defaultApp: 'youtube' });
  for (const [query, app, expected] of [
    ['航拍中国', '', 'xiaomi'], ['后会友期', '', 'xiaomi'], ['芒果TV 后会有期', '', 'mango'], ['腾讯 三体', '', 'tencent'],
    ['银河奇异果', '', 'iqiyi'], ['酷喵', '', 'youku'], ['B站', '', 'bilibili'],
    ['YouTube', '', 'youtube'], ['小米影视', '', 'xiaomi'], ['后会友期', 'tencent', 'tencent'],
  ]) {
    const res = await router.playVideo({ query, app });
    assert.equal(res.route, 'adb', query);
    assert.equal(res.app, expected, query);
    assert.equal(res.searchSupported, ['xiaomi', 'mango', 'tencent', 'youtube'].includes(expected), query);
  }
  assert.equal(ha.serviceCalls.length, 10);
  assert.ok(ha.serviceCalls.every((call) => call.service === 'adb_command' && call.data.entity_id === adb.entityId));
  assert.equal(adbCommands(ha)[0], `${xiaomiVoiceSearch} '搜索航拍中国'`);
});

test('An explicit public URL takes DLNA priority, even with an explicit app', async () => {
  const ha = makeMockHa({ devices: [adb, dlna] });
  const router = createTvVideoRouter({ homeAssistant: ha, lookupImpl: publicLookup });
  const url = 'https://cdn.example.com/live.m3u8';
  const res = await router.playVideo({ url, app: 'mango' });
  assert.equal(res.route, 'dlna');
  assert.deepEqual(ha.serviceCalls, [{
    domain: 'media_player',
    service: 'play_media',
    data: { entity_id: dlna.entityId, media_content_id: url, media_content_type: 'application/x-mpegURL' },
  }]);
});

test('Failed explicit URL casting falls back to ADB without treating the URL as a search term', async () => {
  const ha = makeMockHa({ devices: [dlna, adb], playMediaOk: false });
  const router = createTvVideoRouter({ homeAssistant: ha, lookupImpl: publicLookup, logger: {} });
  const res = await router.playVideo({ url: 'https://cdn.example.com/example.mp4' });
  assert.equal(res.route, 'adb');
  assert.equal(res.app, 'xiaomi');
  assert.equal(res.searchSupported, false);
  assert.equal(res.fallbackFrom, 'DLNA player rejected stream');
  assert.deepEqual(ha.serviceCalls.map((call) => call.service), ['play_media', 'adb_command']);
});

test('Auto tries public DLNA for a title only when no ADB entity is online', async () => {
  for (const devices of [[dlna], [dlna, { ...adb, state: 'unavailable' }]]) {
    const ha = makeMockHa({ devices });
    const router = createTvVideoRouter({
      homeAssistant: ha, lookupImpl: publicLookup, logger: {},
      ytdlpMedia: { resolveVideo: async () => ({ ok: true, video: { url: 'https://cdn.example.com/public.mp4' } }) },
    });
    const res = await router.playVideo({ query: '航拍中国' });
    assert.equal(res.route, 'dlna');
    assert.match(res.fallbackFrom, /ADB.*实体/);
    assert.deepEqual(ha.serviceCalls.map((call) => call.service), ['play_media']);
  }
});

test('Auto does not resolve a public video or retry HTTP errors after an online ADB attempt', async () => {
  const homeAssistant = makeMockHa({ devices: [adb, dlna], adbOk: false });
  const router = createTvVideoRouter({
    homeAssistant,
    ytdlpMedia: { resolveVideo: () => assert.fail('online ADB failure must not fall through to public search') },
  });
  const res = await router.playVideo({ query: '航拍中国' });
  assert.equal(res.searchSupported, false);
  assert.equal(res.doNotRetryOtherApps, true);
  assert.equal(res.error, 'ADB offline');
  assert.match(res.manualStepHint, /遥控器.*航拍中国/);
  assert.deepEqual(adbCommands(homeAssistant), [`${xiaomiVoiceSearch} '搜索航拍中国'`]);
});

test('An offline ADB override does not cast a title when another ADB entity is online', async () => {
  const offline = { ...adb, entityId: 'media_player.android_tv_bedroom', state: 'unavailable' };
  const homeAssistant = makeMockHa({ devices: [offline, adb, dlna] });
  const router = createTvVideoRouter({
    homeAssistant,
    ytdlpMedia: { resolveVideo: () => assert.fail('the selected TV being offline must not switch routes') },
  });
  const result = await router.playVideo({ query: '航拍中国', adbEntityId: offline.entityId });
  assert.equal(result.ok, false);
  assert.match(result.manualStepHint, /遥控器.*航拍中国/);
  assert.deepEqual(homeAssistant.serviceCalls, []);
});

test('Tencent retries its vendor search action before opening the app home', async () => {
  const ha = makeMockHa({
    devices: [adb],
    adbResponse: (cmd) => cmd.includes('android.intent.action.VIEW')
      ? adbOutput(cmd, 'No handler returned', 1)
      : adbOutput(cmd),
  });
  const router = createTvVideoRouter({ homeAssistant: ha });
  const res = await router.playVideo({ query: '腾讯 三体' });
  assert.equal(res.searchSupported, true);
  assert.equal(ha.serviceCalls.length, 2);
  assert.match(ha.serviceCalls[1].data.command, /^am start -a com\.tencent\.qqlivetv\.open -d 'tenvideo2:/);
});

test('Xiaomi only tries legacy global search when VoiceControl is not installed', async () => {
  const ha = makeMockHa({
    devices: [adb],
    adbResponse: (cmd) => cmd.startsWith(xiaomiVoiceSearch)
      ? adbOutput(cmd, 'Not found; no service started.')
      : adbOutput(cmd),
  });
  const result = await createTvVideoRouter({ homeAssistant: ha, logger: {} }).playVideo({ query: '航拍中国' });
  assert.equal(result.app, 'xiaomi');
  assert.equal(result.searchSupported, true);
  assert.deepEqual(adbCommands(ha), [`${xiaomiVoiceSearch} '搜索航拍中国'`, `${xiaomiGlobalSearch} '航拍中国'`]);
});

test('Xiaomi search and home rejections never switch apps or fall through to DLNA', async () => {
  for (const app of ['', 'xiaomi']) {
    const ha = makeMockHa({
      devices: [adb, dlna],
      adbResponse: (cmd) => {
        if (cmd.startsWith(xiaomiVoiceSearch)) {
          const reason = app ? 'java.lang.IllegalStateException: not allowed' : 'Error: Not found; no service started.';
          return adbOutput(cmd, reason);
        }
        return adbOutput(cmd, 'No activities found', 1);
      },
    });
    const result = await createTvVideoRouter({
      homeAssistant: ha, logger: {},
      ytdlpMedia: { resolveVideo: () => assert.fail('online ADB failure must not resolve a public video') },
    }).playVideo({ query: '航拍中国', app });
    assert.equal(result.ok, false);
    assert.equal(result.searchSupported, false);
    assert.equal(result.doNotRetryOtherApps, true);
    assert.match(result.manualStepHint, /遥控器.*航拍中国/);
    assert.deepEqual(adbCommands(ha), [
      `${xiaomiVoiceSearch} '搜索航拍中国'`,
      ...(!app ? [`${xiaomiGlobalSearch} '航拍中国'`] : []),
      xiaomiHome, xiaomiLegacyHome,
    ]);
  }
});

test('Xiaomi opens only native home for an app-only request or a rejected search', async () => {
  for (const [query, legacyHome] of [['', true], ['航拍中国', false]]) {
    const ha = makeMockHa({
      devices: [adb],
      adbResponse: (cmd) => cmd.startsWith(xiaomiVoiceSearch) || (legacyHome && cmd.startsWith(xiaomiHome))
        ? adbOutput(cmd, 'Error: permission denied', 1)
        : adbOutput(cmd),
    });
    const result = await createTvVideoRouter({ homeAssistant: ha, logger: {} }).playVideo({ app: 'xiaomi', query });
    assert.equal(result.ok, true);
    assert.equal(result.searchSupported, false);
    assert.equal(result.doNotRetryOtherApps, true);
    assert.match(result.manualStepHint, /已打开.*遥控器/);
    assert.deepEqual(adbCommands(ha), [
      ...(query ? [`${xiaomiVoiceSearch} '搜索航拍中国'`] : []),
      xiaomiHome, ...(legacyHome ? [xiaomiLegacyHome] : []),
    ]);
  }
});
test('MIoT-only setup gives a Chinese ADB setup hint without starting public search', async () => {
  const ha = makeMockHa({ devices: [{ ...miot, supportsPlayMedia: true }] });
  const ytdlpMedia = { resolveVideo: () => assert.fail('MIoT is not a DLNA renderer') };
  const router = createTvVideoRouter({ homeAssistant: ha, ytdlpMedia });
  const res = await router.playVideo({ query: '测试视频' });
  assert.equal(res.ok, false);
  assert.match(res.hint, /开发者选项.*ADB 调试.*Android Debug Bridge.*IP.*授权.*会员/);
  assert.equal(ha.serviceCalls.length, 0);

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
      ok: false,
      route: 'adb',
      entityId: adb.entityId,
      title: p.query,
      app: 'mango',
      searchSupported: false,
      doNotRetryOtherApps: true,
      manualStepHint: '请用遥控器搜索并点选《航拍中国》',
      url: 'https://cdn.example.com/a.mp4',
      secret: 'DROP',
    }),
  });
  assert.equal(res.ok, false);
  const projected = projectConnectorCommandResult('tv_play_video', res);
  assert.deepEqual(projected, {
    route: 'adb',
    entityId: adb.entityId,
    title: '航拍中国',
    app: 'mango',
    searchSupported: false,
    doNotRetryOtherApps: true,
    manualStepHint: '请用遥控器搜索并点选《航拍中国》',
  });
});
