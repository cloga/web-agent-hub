import assert from 'node:assert/strict';
import test from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';
import { createHttpControlClient, MCP_TOOLS } from '../src/mcpServer.mjs';
import { createMusicOutputControl } from '../src/musicOutputControl.mjs';
import { createTvMusicRouter } from '../src/tvMusicRouter.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

const adb = { entityId: 'media_player.living_room', state: 'idle', isAdb: true };
const dlna = { entityId: 'media_player.living_room_dlna', state: 'idle' };
const miot = { entityId: 'media_player.xiaomi_cn_mitv_fixture', state: 'idle', supportsPlayMedia: true };
const miotEntities = [
  { entityId: 'switch.xiaomi_cn_mitv_fixture_is_on_p_8_1', state: 'off' },
  { entityId: 'button.xiaomi_cn_mitv_fixture_turn_mode_on_a_8_1', state: 'unknown' },
  { entityId: 'button.xiaomi_cn_mitv_fixture_play_a_3_1', state: 'unknown' },
  { entityId: 'button.xiaomi_cn_mitv_fixture_pause_a_3_2', state: 'unknown' },
];
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const stream = (id) => `https://audio.example.com/${id}.mp3`;

function mockHa(devices, { onCall, staleReceipt = false } = {}) {
  const serviceCalls = [];
  const listCalls = [];
  return {
    serviceCalls,
    listCalls,
    isEnabled: () => true,
    async listDevices(args) {
      listCalls.push(args);
      return { ok: true, devices: devices.filter(({ entityId }) => args.domain
        ? entityId.startsWith(`${args.domain}.`) : entityId.includes(args.query)) };
    },
    async callService(domain, service, data, opts) {
      serviceCalls.push({ domain, service, data, opts });
      const override = onCall?.(domain, service, data);
      if (override) return override;
      if (domain === 'androidtv') {
        const receipt = /wah-tv:[a-f0-9-]+:/.exec(data.command)?.[0];
        const output = staleReceipt ? 'wah-tv:00000000-0000-0000-0000-000000000000:0' : `${receipt}0`;
        return { ok: true, data: { changed_states: [], service_response: { [data.entity_id]: { adb_response: output } } } };
      }
      return { ok: true };
    },
  };
}

test('native TV music searches and launches only allowlisted applications, with honest ADB receipts', async () => {
  const ha = mockHa([miot, adb, dlna]);
  const router = createTvMusicRouter({ homeAssistant: ha, lookupImpl: publicLookup });
  const search = await router.control({ action: 'play', source: 'xiaomi_tv', query: '青花瓷' });
  assert.equal(search.ok, true, search.error);
  assert.equal(search.state, 'awaiting_selection');
  assert.match(search.manualStepHint, /遥控器/);
  assert.equal(search.searchSupported, true);
  assert.equal(search.entityId, adb.entityId);
  assert.match(ha.serviceCalls[0].data.command, /^am start -a android\.search\.action\.GLOBAL_SEARCH --es query '青花瓷'; printf /);
  assert.deepEqual(ha.serviceCalls[0].opts, { returnResponse: true });

  const app = await router.control({ action: 'play', tvApp: 'qqmusic', query: '青花瓷' });
  assert.equal(app.state, 'awaiting_selection');
  assert.equal(app.searchSupported, false);
  assert.match(app.manualStepHint, /青花瓷/);
  assert.match(ha.serviceCalls[1].data.command, /^monkey -p com\.tencent\.qqmusictv -c android\.intent\.category\.LAUNCHER 1;/);
  for (const [action, key] of [['pause', 127], ['resume', 126], ['next', 87], ['prev', 88], ['stop', 86]]) {
    assert.equal((await router.control({ action })).ok, true);
    assert.match(ha.serviceCalls.at(-1).data.command, new RegExp(`^input keyevent ${key}; printf `));
  }
  assert.equal(router.isActive(), false);
  const adbOnly = mockHa([adb, miot, ...miotEntities]);
  const fallback = await createTvMusicRouter({ homeAssistant: adbOnly }).control({ action: 'play', query: 'music', speakerMode: true });
  assert.equal(fallback.route, 'adb');
  assert.equal(fallback.speakerMode, true);
  assert.deepEqual(adbOnly.serviceCalls.map(({ service }) => service), ['press', 'adb_command']);
  const staleHa = mockHa([adb], { staleReceipt: true });
  const stale = await createTvMusicRouter({ homeAssistant: staleHa }).control({ action: 'play', query: 'music' });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /本次 ADB/);
});

test('MIoT-only TV can report and switch speaker mode and use basic transport without guessing ADB or DLNA', async () => {
  const ha = mockHa([miot, ...miotEntities]);
  const router = createTvMusicRouter({ homeAssistant: ha });
  assert.equal(router.getStatus().speakerMode, null);
  assert.equal(ha.listCalls.length, 0);
  assert.equal((await router.control({ action: 'status' })).speakerMode, false);
  const turnedOn = await router.control({ action: 'play', source: 'tv', speakerMode: true });
  assert.equal(turnedOn.ok, true);
  assert.equal(turnedOn.speakerMode, true);
  assert.match(turnedOn.hint, /Android Debug Bridge.*DLNA Digital Media Renderer/);
  assert.equal((await router.control({ action: 'pause' })).ok, true);
  assert.equal((await router.control({ action: 'resume' })).ok, true);
  const off = await router.control({ action: 'status', speakerMode: false });
  assert.equal(off.speakerMode, false);
  assert.deepEqual(ha.serviceCalls.map(({ domain, service, data }) => [domain, service, data.entity_id]), [
    ['button', 'press', miotEntities[1].entityId],
    ['button', 'press', miotEntities[3].entityId],
    ['button', 'press', miotEntities[2].entityId],
    ['switch', 'turn_off', miotEntities[0].entityId],
  ]);
  const unavailable = await router.control({ action: 'play', query: 'music', playerEntityId: miot.entityId });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.hint, /Android Debug Bridge.*DLNA Digital Media Renderer/);
  assert.equal(ha.serviceCalls.length, 4);
});

test('DLNA casts NetEase candidates and yt-dlp audio, preserves the cursor across failures, and supports fallback', async () => {
  let rejectCast = false;
  const ha = mockHa([dlna, miot], { onCall: (_, service) => rejectCast && service === 'play_media' ? { ok: false, error: 'renderer offline' } : null });
  const songs = [{ id: 1, name: 'One' }, { id: 2, name: 'Unavailable' }, { id: 3, name: 'Three' }];
  const resolved = [];
  const neteaseMusic = {
    isEnabled: () => true,
    searchAndResolve: async () => ({ ok: true, track: { kind: 'url', source: 'netease', songId: 1, name: 'One', input: stream(1) }, candidates: songs, candidateIndex: 0 }),
    resolveSongUrl: async (id) => { resolved.push(id); return id === 2 ? { ok: false, error: 'unavailable' } : { ok: true, url: stream(id) }; },
  };
  const ytdlpMedia = {
    isEnabled: () => true,
    searchAndResolve: async (query, { source }) => ({ ok: true, track: { kind: 'url', name: `${source}:${query}`, input: stream(4) } }),
  };
  const router = createTvMusicRouter({ homeAssistant: ha, neteaseMusic, ytdlpMedia, lookupImpl: publicLookup });
  const nativeFallback = await router.control({ action: 'play', source: 'tv', query: 'One' });
  assert.equal(nativeFallback.route, 'dlna');
  assert.equal(nativeFallback.fallbackFrom, 'adb');
  assert.deepEqual(ha.serviceCalls[0].data, { entity_id: dlna.entityId, media_content_type: 'music', media_content_id: stream(1) });
  rejectCast = true;
  assert.equal((await router.control({ action: 'next' })).ok, false);
  assert.equal(router.getStatus().track.songId, 1);
  rejectCast = false;
  assert.equal((await router.control({ action: 'next' })).track.songId, 3);
  assert.equal((await router.control({ action: 'prev' })).track.songId, 1);
  assert.deepEqual(resolved, [2, 3, 2, 3, 2, 1]);
  for (const [action, service] of [['pause', 'media_pause'], ['resume', 'media_play'], ['stop', 'media_stop']]) {
    assert.equal((await router.control({ action })).ok, true);
    assert.equal(ha.serviceCalls.at(-1).service, service);
  }
  const directSong = await router.control({ action: 'play', songId: 3 });
  assert.equal(directSong.track.songId, 3);
  assert.equal((await router.control({ action: 'next' })).ok, false);
  const ytdlp = await router.control({ action: 'play', source: 'youtube', query: 'music' });
  assert.equal(ytdlp.track.name, 'youtube:music');
  assert.equal(ha.serviceCalls.at(-1).data.media_content_id, stream(4));
  assert.equal((await router.control({ action: 'next' })).ok, false);
  const bothRoutes = mockHa([adb, dlna]);
  const both = createTvMusicRouter({ homeAssistant: bothRoutes, neteaseMusic, lookupImpl: publicLookup });
  assert.equal((await both.control({ action: 'play', query: 'One' })).route, 'dlna');
  assert.equal((await both.control({ action: 'play', url: stream(5) })).route, 'dlna');
  assert.equal(bothRoutes.serviceCalls.at(-1).data.media_content_id, stream(5));
});

test('TV rejects unsafe explicit and resolved URLs, destinations, and ADB input without dispatch', async () => {
  const ha = mockHa([dlna, adb, miot]);
  const router = createTvMusicRouter({
    homeAssistant: ha,
    lookupImpl: async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }],
    neteaseMusic: { isEnabled: () => true, searchAndResolve: async () => ({ ok: true, track: { input: 'http://169.254.169.254/metadata' } }) },
    ytdlpMedia: { isEnabled: () => true, searchAndResolve: async () => ({ ok: true, track: { input: 'file:///private/audio.mp3' } }) },
  });
  for (const request of [
    { url: 'http://127.0.0.1/internal' },
    { url: 'https://user:password@audio.example.com/stream' },
    { url: stream(5) },
    { query: 'http://127.0.0.1/internal', source: 'tv' },
    { query: 'music', source: 'netease' },
    { query: 'music', source: 'ytdlp' },
    { source: 'tv', query: "music'; echo unsafe" },
    { tvApp: 'constructor' },
    { source: 'tv', adbEntityId: 'media_player.tv,media_player.other' },
    { source: 'tv', adbEntityId: miot.entityId },
  ]) {
    assert.equal((await router.control({ action: 'play', ...request })).ok, false, JSON.stringify(request));
  }
  assert.equal(ha.serviceCalls.length, 0);
});

test('all live StackChan sessions hand off to the TV and automatic transport follows the new owner', async () => {
  for (const initialState of ['playing', 'paused', 'paused_by_focus']) {
    const events = [];
    let state = initialState;
    const local = {
      isActive: () => state === 'playing' || state === 'paused_by_focus',
      getStatus: () => ({ ok: true, state }),
      stop: () => { events.push('local:stop'); state = 'idle'; return { ok: true }; },
      control: ({ action }) => { events.push(`local:${action}`); return { ok: true }; },
    };
    const ha = mockHa([adb], { onCall: (_, service) => { events.push(`tv:${service}`); } });
    const { control, getStatus } = createMusicOutputControl(local, createTvMusicRouter({ homeAssistant: ha }));
    assert.equal(getStatus().activeOutput, 'stackchan');
    assert.equal((await control({ action: 'play', source: 'tv', query: 'music' })).ok, true);
    assert.deepEqual(events, ['local:stop', 'tv:adb_command'], initialState);
    assert.equal(getStatus().state, 'idle');
    assert.equal(getStatus().activeOutput, 'tv');
    for (const [action, key] of [['pause', 127], ['resume', 126], ['next', 87], ['prev', 88], ['stop', 86]]) {
      assert.equal((await control({ action })).route, 'adb');
      assert.match(ha.serviceCalls.at(-1).data.command, new RegExp(`^input keyevent ${key};`));
    }
    assert.equal(getStatus().activeOutput, 'idle');
  }
});

test('conflicting or unaddressed TV parameters fail without side effects or falling back to a live output', async () => {
  const calls = [];
  const local = {
    isActive: () => false,
    getStatus: () => ({ ok: true, state: 'idle' }),
    control: ({ action }) => { calls.push(`local:${action}`); return { ok: true }; },
  };
  const tv = {
    isActive: () => true,
    getStatus: () => ({ active: true }),
    control: ({ action }) => { calls.push(`tv:${action}`); return { ok: true }; },
  };
  const { control } = createMusicOutputControl(local, tv);
  for (const source of ['tv', 'xiaomi', 'xiaomi_tv']) {
    assert.match((await control({ action: 'play', output: 'stackchan', source })).error || '', /output.*stackchan/);
  }
  for (const [name, value] of [
    ['tvApp', 'xiaomi'], ['playerEntityId', dlna.entityId], ['adbEntityId', adb.entityId], ['speakerMode', false],
  ]) {
    assert.match((await control({ action: 'pause', output: 'stackchan', [name]: value })).error || '', new RegExp(name));
    if (name !== 'speakerMode') {
      for (const action of ['play', 'pause', 'status']) {
        assert.match((await control({ action, [name]: value })).error || '', new RegExp(name));
      }
    }
  }
  assert.deepEqual(calls, []);
  assert.equal((await control({ action: 'play', source: 'xiaomi_tv', tvApp: 'xiaomi' })).output, 'tv');
  assert.equal((await control({ action: 'pause', output: 'tv', playerEntityId: dlna.entityId })).output, 'tv');
  assert.equal((await control({ action: 'status', speakerMode: false })).activeOutput, 'tv');
  assert.deepEqual(calls, ['tv:play', 'tv:pause', 'tv:status']);
});

test('HTTP, MCP and Hub music share routing, output arbitration and TV receipts', async (t) => {
  const events = [];
  let localState = 'idle';
  const musicPlayer = {
    isActive: () => localState === 'playing',
    getStatus: () => ({ ok: true, state: localState, tracks: ['local fixture'] }),
    stop: () => { events.push('local:stop'); localState = 'idle'; return { ok: true }; },
    control: ({ action }) => { events.push(`local:${action}`); if (action === 'play') localState = 'playing'; return { ok: true, state: localState }; },
    destroy() {},
  };
  let refuseTvStop = false;
  const ha = mockHa([dlna, adb, miot, ...miotEntities], {
    onCall: (_domain, service, data) => {
      events.push(`tv:${service}`);
      if (refuseTvStop && data.command?.startsWith('input keyevent 86;')) return { ok: false, error: 'TV offline' };
    },
  });
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, lanPresenceProbe: false, ytdlpEnabled: false, homeAssistant: ha,
    musicPlayer, musicLookupImpl: publicLookup,
  });
  t.after(() => gateway.stop());
  const { port } = await gateway.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = createHttpControlClient({ baseUrl });
  const hub = (payload) => executeConnectorCommand('music_control', payload, gateway);
  assert.match((await client.musicControl({ action: 'status', adbEntityId: adb.entityId })).error || '', /adbEntityId/);
  assert.equal((await client.musicControl({ action: 'play' })).state, 'playing');
  assert.equal((await hub({ action: 'play', output: 'tv', url: 'http://127.0.0.1/private' })).ok, false);
  assert.equal(localState, 'playing');
  const tv = await hub({ action: 'play', source: 'xiaomi', query: 'music' });
  assert.equal(tv.route, 'adb');
  assert.deepEqual(events, ['local:play', 'local:stop', 'tv:adb_command']);
  assert.match(projectConnectorCommandResult('music_control', tv).manualStepHint, /遥控器/);
  assert.equal((await client.musicControl({ action: 'pause' })).route, 'adb');
  assert.equal((await client.musicControl({ action: 'resume' })).route, 'adb');
  const status = await fetch(`${baseUrl}/control/music`).then((res) => res.json());
  assert.equal(status.activeOutput, 'tv');
  assert.equal(status.state, 'idle');
  assert.deepEqual(status.tracks, ['local fixture']);
  assert.equal(projectConnectorCommandResult('music_control', status).tv.route, 'adb');

  refuseTvStop = true;
  assert.equal((await hub({ action: 'play' })).ok, false);
  assert.equal(localState, 'idle');
  refuseTvStop = false;
  assert.equal((await hub({ action: 'play' })).state, 'playing');
  assert.deepEqual(events.slice(-2), ['tv:adb_command', 'local:play']);
  const mode = await client.musicControl({ action: 'status', output: 'tv', speakerMode: false });
  assert.equal(mode.tv.speakerMode, false);
  assert.equal(mode.activeOutput, 'stackchan');
  const mcp = MCP_TOOLS.find(({ name }) => name === 'music_control').inputSchema.properties;
  for (const key of ['output', 'source', 'speakerMode', 'tvApp', 'playerEntityId', 'adbEntityId']) assert.ok(mcp[key]);
  for (const file of ['tvMusicRouter', 'tvPlaybackShared', 'musicOutputControl']) {
    assert.ok(GATEWAY_BUNDLE_FILES.includes(`src/${file}.mjs`));
  }
});
