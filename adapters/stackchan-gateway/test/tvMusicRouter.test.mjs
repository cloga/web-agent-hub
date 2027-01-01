import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';

import { createStackChanGateway } from '../src/gateway.mjs';
import { executeConnectorCommand, projectConnectorCommandResult } from '../src/hubConnectorCommands.mjs';
import { createHttpControlClient, MCP_TOOLS } from '../src/mcpServer.mjs';
import { createMusicOutputControl } from '../src/musicOutputControl.mjs';
import { createMusicPlayer } from '../src/musicPlayer.mjs';
import { createTvMusicRouter } from '../src/tvMusicRouter.mjs';
import { executeLayer1VoiceCommand, parseLayer1VoiceCommand } from '../src/voiceCommands.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

const adb = { entityId: 'media_player.living_room', state: 'idle', isAdb: true };
const dlna = { entityId: 'media_player.living_room_dlna', state: 'idle' };
const miotName = `xiaomi_cn_mitv_${'a'.repeat(88)}_mitv5proh1`;
const miot = { entityId: `media_player.${miotName}`, state: 'idle', supportsPlayMedia: true };
const miotEntities = [
  { entityId: `switch.${miotName}_is_on_p_8_1`, state: 'off' },
  { entityId: `button.${miotName}_turn_mode_on_a_8_1`, state: 'unknown' },
  { entityId: `button.${miotName}_play_a_3_1`, state: 'unknown' },
  { entityId: `button.${miotName}_pause_a_3_2`, state: 'unknown' },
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
    getStatus: () => ({ enabled: true }),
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
  const ha = mockHa([miot, adb, dlna, ...miotEntities]);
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
    assert.equal((await router.control({ action, speakerMode: true })).ok, true);
    assert.equal(ha.serviceCalls.at(-2).data.entity_id, miotEntities[1].entityId);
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
  const turnedOn = await router.control({ action: 'play', speakerMode: true });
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

test('speaker mode does not consume explicit native play intent, and MIoT-only media requests fail before mutation', async () => {
  for (const intent of [{ source: 'tv' }, { source: ' XIAOMI ' }, { source: 'xiaomi_tv' }, { tvApp: 'qqmusic' }]) {
    const ha = mockHa([adb, dlna, ...miotEntities]);
    const router = createTvMusicRouter({ homeAssistant: ha });
    const result = await router.control({ action: 'play', speakerMode: true, ...intent });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.route, 'adb');
    assert.equal(result.state, 'awaiting_selection');
    assert.match(result.manualStepHint, /尚未确认起播/);
    assert.deepEqual(ha.serviceCalls.map(({ service }) => service), ['press', 'adb_command']);
  }
  const pureHa = mockHa([adb, dlna, ...miotEntities]);
  const pure = await createTvMusicRouter({ homeAssistant: pureHa }).control({ action: 'play', speakerMode: true });
  assert.equal(pure.ok, true);
  assert.equal(pure.active, false);
  assert.deepEqual(pureHa.serviceCalls.map(({ service }) => service), ['press']);

  const ha = mockHa([miot, ...miotEntities]);
  const router = createTvMusicRouter({ homeAssistant: ha, lookupImpl: publicLookup });
  for (const intent of [
    { query: 'music' }, { url: stream(1) }, { songId: 1 }, { source: 'tv' },
    { source: 'xiaomi', query: 'music' }, { source: 'netease', query: 'music' }, { tvApp: 'qqmusic' },
  ]) {
    const result = await router.control({ action: 'play', speakerMode: true, ...intent });
    assert.equal(result.ok, false, JSON.stringify(intent));
    assert.match(result.hint, /Android Debug Bridge.*DLNA Digital Media Renderer/);
    assert.equal(result.speakerMode, null);
    assert.equal(router.isActive(), false);
    assert.deepEqual(ha.serviceCalls, []);
  }
  assert.equal((await router.control({ action: 'play' })).route, 'miot');
  assert.equal((await router.control({ action: 'pause', speakerMode: true })).ok, true);
  assert.deepEqual(ha.serviceCalls.map(({ data }) => data.entity_id), [
    miotEntities[2].entityId, miotEntities[1].entityId, miotEntities[3].entityId,
  ]);
  const bareHa = mockHa([miot]);
  const missing = await createTvMusicRouter({ homeAssistant: bareHa }).control({ action: 'play', query: 'music', speakerMode: true });
  assert.equal(missing.ok, false);
  assert.match(missing.hint, /Android Debug Bridge.*DLNA Digital Media Renderer/);
  assert.deepEqual(bareHa.serviceCalls, []);
});

test('rejected transport validates MIoT buttons and DLNA queue ownership before speaker-mode or playback side effects', async () => {
  const playbackStatus = (router) => { const { lastError, ...status } = router.getStatus(); return status; };
  for (const [action, devices] of [
    ...['next', 'prev', 'stop'].map((action) => [action, [miot, ...miotEntities]]),
    ['pause', [miot, ...miotEntities.filter((entity) => entity !== miotEntities[3])]],
    ['resume', [miot, ...miotEntities.filter((entity) => entity !== miotEntities[2])]],
  ]) {
    const ha = mockHa(devices);
    const router = createTvMusicRouter({ homeAssistant: ha });
    const before = playbackStatus(router);
    for (const speakerMode of [true, false]) {
      const result = await router.control({ action, speakerMode }, { beforePlayback: () => assert.fail('invalid transport must not hand off') });
      assert.equal(result.ok, false, action);
      assert.match(result.hint, /Android Debug Bridge.*DLNA Digital Media Renderer/);
      assert.deepEqual(ha.serviceCalls, []);
      assert.deepEqual(playbackStatus(router), before);
    }
  }
  const miotHa = mockHa([miot, ...miotEntities]);
  const miotRouter = createTvMusicRouter({ homeAssistant: miotHa });
  assert.equal((await miotRouter.control({ action: 'resume' })).ok, true);
  const miotBefore = playbackStatus(miotRouter);
  miotHa.serviceCalls.length = 0;
  for (const action of ['next', 'prev', 'shuffle']) {
    assert.equal((await miotRouter.control({ action, speakerMode: true })).ok, false);
    assert.deepEqual(miotHa.serviceCalls, []);
    assert.deepEqual(playbackStatus(miotRouter), miotBefore);
  }
  const alternate = { ...dlna, entityId: 'media_player.dlna_other' };
  const ha = mockHa([dlna, alternate, ...miotEntities]);
  let resolutionFailure;
  const router = createTvMusicRouter({
    homeAssistant: ha, lookupImpl: publicLookup,
    neteaseMusic: {
      isEnabled: () => true,
      searchAndResolve: async () => ({
        ok: true, track: { input: stream(1), source: 'netease', songId: 1 },
        candidates: [{ id: 1 }, { id: 2 }, { id: 3 }], candidateIndex: 0,
      }),
      resolveSongUrl: async (id) => resolutionFailure || { ok: true, url: stream(id) },
    },
  });
  assert.equal((await router.control({ action: 'play', url: stream(1) })).ok, true);
  let before = playbackStatus(router);
  ha.serviceCalls.length = 0;
  for (const action of ['next', 'prev']) {
    assert.equal((await router.control({ action, speakerMode: true })).ok, false);
    assert.deepEqual(ha.serviceCalls, []);
    assert.deepEqual(playbackStatus(router), before);
  }
  assert.equal((await router.control({ action: 'play', query: 'music' })).ok, true);
  before = playbackStatus(router);
  ha.serviceCalls.length = 0;
  for (const action of ['next', 'prev']) {
    assert.equal((await router.control({ action, playerEntityId: alternate.entityId, speakerMode: true })).ok, false);
    assert.deepEqual(ha.serviceCalls, []);
    assert.deepEqual(playbackStatus(router), before);
  }
  assert.equal((await router.control({ action: 'next', speakerMode: true })).track.songId, 2);
  assert.equal((await router.control({ action: 'next', speakerMode: false })).track.songId, 3);
  assert.equal((await router.control({ action: 'prev', speakerMode: true })).track.songId, 2);
  assert.deepEqual(ha.serviceCalls.map(({ service }) => service), ['press', 'play_media', 'turn_off', 'play_media', 'press', 'play_media']);
  before = playbackStatus(router);
  ha.serviceCalls.length = 0;
  for (const failure of [{ ok: false, error: 'unavailable' }, { ok: true, url: 'http://127.0.0.1/private' }]) {
    resolutionFailure = failure;
    assert.equal((await router.control({ action: 'next', speakerMode: false })).ok, false);
    assert.deepEqual(ha.serviceCalls, []);
    assert.deepEqual(playbackStatus(router), before);
  }
  resolutionFailure = null;
  assert.equal((await router.control({ action: 'next' })).track.songId, 3);
});

test('DLNA casts NetEase candidates and yt-dlp audio, preserves the cursor across failures, and supports fallback', async () => {
  let rejectCast = false;
  const ha = mockHa([dlna, miot, ...miotEntities], { onCall: (_, service) => rejectCast && service === 'play_media' ? { ok: false, error: 'renderer offline' } : null });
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
    assert.equal((await router.control({ action, speakerMode: true })).ok, true);
    assert.equal(ha.serviceCalls.at(-2).data.entity_id, miotEntities[1].entityId);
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
  const ha = mockHa([dlna, adb, miot, ...miotEntities]);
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
    assert.equal((await router.control({ action: 'play', speakerMode: true, ...request })).ok, false, JSON.stringify(request));
  }
  assert.equal(ha.serviceCalls.length, 0);
});

describe('Music output boundaries', () => {
  test('explicit TV play intent wins over discovery; ambiguous input fails before even listing entities', async () => {
    for (const [payload, route] of [
      [{ query: 'music', adbEntityId: ` ${adb.entityId.toUpperCase()} ` }, 'adb'],
      [{ query: 'music', playerEntityId: ` ${dlna.entityId} ` }, 'dlna'],
      [{ query: 'music', source: ' XIAOMI_TV ' }, 'adb'],
      [{ query: 'music', tvApp: ' QQMUSIC ' }, 'adb'],
      [{ query: 'music' }, 'dlna'],
      [{ url: stream(4) }, 'dlna'],
    ]) {
      const ha = mockHa([adb, dlna]);
      const router = createTvMusicRouter({
        homeAssistant: ha, lookupImpl: publicLookup,
        ytdlpMedia: { isEnabled: () => true, searchAndResolve: async () => ({ ok: true, track: { input: stream(1) } }) },
      });
      const played = await router.control({ action: 'play', output: 'tv', ...payload });
      assert.equal(played.route, route, JSON.stringify(payload));
      assert.equal(ha.serviceCalls.length, 1);
      assert.equal(ha.serviceCalls[0].data.entity_id, route === 'adb' ? adb.entityId : dlna.entityId);
    }
    for (const payload of [
      { playerEntityId: dlna.entityId, tvApp: 'qqmusic' },
      { playerEntityId: dlna.entityId, source: 'tv' },
      { playerEntityId: dlna.entityId, adbEntityId: adb.entityId },
      { adbEntityId: adb.entityId, url: stream(1) },
      { adbEntityId: adb.entityId, query: stream(1) },
      { adbEntityId: adb.entityId, songId: 1 },
      { adbEntityId: adb.entityId, source: 'netease' },
      { tvApp: 'xiaomi', source: 'youtube' },
      { source: 'xiaomi', songId: 1 },
      { source: 'youtube', songId: 1 },
      { source: 'netease', query: stream(1) },
      { url: stream(1), query: 'music' },
      { url: stream(1), source: 'bilibili' },
      { url: stream(1), songId: 1 },
      { songId: 1, query: 'music' },
      { adbEntityId: ' ' },
    ]) {
      const ha = mockHa([adb, dlna, ...miotEntities]);
      const router = createTvMusicRouter({ homeAssistant: ha, lookupImpl: () => assert.fail('must validate intent before DNS') });
      const result = await router.control({ action: 'play', speakerMode: true, ...payload });
      assert.equal(result.ok, false, JSON.stringify(payload));
      assert.ok(result.error);
      assert.deepEqual(ha.listCalls, []);
      assert.deepEqual(ha.serviceCalls, []);
    }
  });

  test('explicit streaming sources and direct media never fall through to ADB without DLNA', async () => {
    const ha = mockHa([adb, ...miotEntities]);
    const router = createTvMusicRouter({ homeAssistant: ha, lookupImpl: publicLookup });
    for (const payload of [
      ...['netease', 'ytdlp', 'bilibili', 'youtube'].map((source) => ({ source, query: 'music' })),
      { url: stream(1) }, { query: stream(1) }, { songId: 1 },
    ]) {
      const res = await router.control({ action: 'play', speakerMode: true, ...payload });
      assert.equal(res.ok, false, JSON.stringify(payload));
      assert.match(res.error, /DLNA/);
      assert.match(res.hint, /DLNA Digital Media Renderer/);
    }
    assert.deepEqual(ha.serviceCalls, []);
  });

  test('all TV transport actions validate explicit selectors ahead of the saved session and speaker mode', async () => {
    const alternate = { ...adb, entityId: `media_player.androidtv_${'a'.repeat(150)}` };
    const offline = { ...adb, entityId: 'media_player.androidtv_offline', state: 'unavailable' };
    for (const [action, key] of [['pause', 127], ['resume', 126], ['stop', 86], ['next', 87], ['prev', 88]]) {
      const ha = mockHa([adb, alternate, offline, dlna, miot, ...miotEntities]);
      const router = createTvMusicRouter({ homeAssistant: ha });
      assert.equal((await router.control({ action: 'play', source: 'tv', query: 'original' })).ok, true);
      for (const selector of [
        { adbEntityId: '' }, { playerEntityId: ' \t ' }, { adbEntityId: 'media_player.absent' },
        { adbEntityId: offline.entityId }, { adbEntityId: miot.entityId }, { playerEntityId: miot.entityId },
        { playerEntityId: adb.entityId }, { adbEntityId: dlna.entityId },
        { playerEntityId: dlna.entityId, adbEntityId: alternate.entityId },
      ]) {
        assert.equal((await router.control({ action, speakerMode: true, ...selector })).ok, false, `${action}: ${JSON.stringify(selector)}`);
        assert.equal(ha.serviceCalls.length, 1);
        assert.equal(router.getStatus().entityId, adb.entityId);
      }
      const result = await router.control({ action, adbEntityId: ` ${alternate.entityId.toUpperCase()} ` });
      assert.equal(result.ok, true);
      assert.equal(ha.serviceCalls.at(-1).data.entity_id, alternate.entityId);
      assert.match(ha.serviceCalls.at(-1).data.command, new RegExp(`^input keyevent ${key};`));
      assert.notEqual(result.track?.name, 'original');
      if (action === 'pause' || action === 'stop') assert.equal(router.getStatus().entityId, adb.entityId);
    }
  });

  test('explicit DLNA transport does not borrow another renderer’s track or queue', async () => {
    const alt = { ...dlna, entityId: 'media_player.dlna_other' };
    const ha = mockHa([adb, dlna, alt]);
    const neteaseMusic = {
      isEnabled: () => true,
      searchAndResolve: async () => ({
        ok: true, track: { input: stream(1), songId: 1 }, candidates: [{ id: 1 }, { id: 2 }], candidateIndex: 0,
      }),
      resolveSongUrl: async () => ({ ok: true, url: stream(2) }),
    };
    const router = createTvMusicRouter({ homeAssistant: ha, neteaseMusic, lookupImpl: publicLookup });
    assert.equal((await router.control({ action: 'play', query: 'music' })).ok, true);
    const playerEntityId = ` ${alt.entityId} `;
    for (const action of ['next', 'prev']) assert.equal((await router.control({ action, playerEntityId })).ok, false);
    assert.equal(ha.serviceCalls.length, 1);
    for (const [action, service] of [['pause', 'media_pause'], ['stop', 'media_stop'], ['resume', 'media_play']]) {
      assert.equal((await router.control({ action, playerEntityId })).ok, true);
      assert.deepEqual(ha.serviceCalls.at(-1), { domain: 'media_player', service, data: { entity_id: alt.entityId }, opts: undefined });
    }
    assert.equal(router.getStatus().track, null);
    assert.equal((await router.control({ action: 'next' })).ok, false);
  });

  test('failed local preflight and voice playback leave a live TV session untouched', async () => {
    const ha = mockHa([adb]);
    const local = createMusicPlayer({ prefsFile: null, getTargetDevice: () => null });
    const arbiter = createMusicOutputControl(local, createTvMusicRouter({ homeAssistant: ha }));
    assert.equal((await arbiter.control({ action: 'play', source: 'tv' })).ok, true);
    for (const action of ['play', 'resume', 'next', 'prev']) {
      assert.equal((await arbiter.control({ action, output: 'stackchan' })).ok, false);
      assert.equal(arbiter.getStatus().activeOutput, 'tv');
    }
    const spoken = [];
    await executeLayer1VoiceCommand(parseLayer1VoiceCommand('放首歌'), {
      musicOutput: arbiter, speakToDevice: async (_, text) => spoken.push(text),
    });
    assert.match(spoken[0], /No connected StackChan device/);
    assert.equal(ha.serviceCalls.length, 1);
    await executeLayer1VoiceCommand(parseLayer1VoiceCommand('下一首'), {
      musicOutput: arbiter, speakToDevice: async () => {},
    });
    assert.match(ha.serviceCalls.at(-1).data.command, /^input keyevent 87;/);
  });
});

test('voice hands off to a valid local track, and a delayed local resolution cannot restart after TV takes over', async (t) => {
  const musicDir = mkdtempSync(join(tmpdir(), 'wah-tv-music-'));
  writeFileSync(join(musicDir, 'song.mp3'), 'fixture');
  const timeline = [];
  const { promise, resolve } = Promise.withResolvers();
  const ha = mockHa([adb], { onCall: (_domain, _service, data) => { timeline.push(data.command.split(';')[0]); } });
  const local = createMusicPlayer({
    prefsFile: null,
    musicDir,
    getTargetDevice: () => ({ id: 'stackchan', conn: { readyState: 'open', sendJson() {} } }),
    neteaseMusic: { isEnabled: () => true, searchAndResolve: () => promise },
    lookupImpl: publicLookup,
    spawnImpl() {
      timeline.push('local-start');
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.stdout.destroy(); child.stderr.destroy(); };
      return child;
    },
  });
  t.after(async () => {
    local.stop();
    await local.waitForIdle();
    rmSync(musicDir, { recursive: true });
  });
  const musicOutput = createMusicOutputControl(local, createTvMusicRouter({ homeAssistant: ha }));
  assert.equal((await musicOutput.control({ action: 'play', source: 'tv' })).ok, true);
  for (const input of [{ track: 'missing.mp3' }, { url: 'http://127.0.0.1/audio.mp3' }, { index: 99 }, { songId: -1 }]) {
    assert.equal((await musicOutput.control({ action: 'play', ...input })).ok, false);
    assert.equal(musicOutput.getStatus().activeOutput, 'tv');
  }
  assert.equal(timeline.length, 1);

  await executeLayer1VoiceCommand(parseLayer1VoiceCommand('放首歌'), { musicOutput, speakToDevice: async () => {} });
  assert.deepEqual(timeline.slice(-2), ['input keyevent 86', 'local-start']);
  assert.equal(musicOutput.getStatus().activeOutput, 'stackchan');

  const stale = local.play({ query: 'pending continuation' });
  assert.equal((await musicOutput.control({ action: 'play', source: 'tv' })).ok, true);
  resolve({ ok: true, track: { input: stream(2) } });
  assert.equal((await stale).ok, false);
  assert.equal(timeline.filter((event) => event === 'local-start').length, 1);
  assert.equal(musicOutput.getStatus().activeOutput, 'tv');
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
  const actions = new EventEmitter();
  let localState = 'idle';
  const musicPlayer = {
    isActive: () => localState === 'playing',
    getStatus: () => ({ ok: true, state: localState, tracks: ['local fixture'] }),
    stop: () => { events.push('local:stop'); localState = 'idle'; return { ok: true }; },
    async control({ action }, { beforePlayback } = {}) {
      if (beforePlayback) {
        const prepared = await beforePlayback();
        if (!prepared.ok) return prepared;
      }
      events.push(`local:${action}`);
      if (action === 'play') localState = 'playing';
      actions.emit('control', `local:${action}`);
      actions.emit('local', action);
      return { ok: true, state: localState };
    },
    destroy() {},
  };
  let refuseTvStop = false;
  const ha = mockHa([dlna, adb, miot, ...miotEntities], {
    onCall: (_domain, service, data) => {
      events.push(`tv:${service}`);
      actions.emit('control', data.command);
      if (refuseTvStop && data.command?.startsWith('input keyevent 86;')) return { ok: false, error: 'TV offline' };
    },
  });
  const gateway = createStackChanGateway({
    host: '127.0.0.1', port: 0, lanPresenceProbe: false, ytdlpEnabled: false, homeAssistant: ha,
    musicPlayer, musicLookupImpl: publicLookup, controlToken: 'fixture-control',
  });
  t.after(() => gateway.stop());
  const { port } = await gateway.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = createHttpControlClient({ baseUrl, controlToken: 'fixture-control' });
  const hub = (payload) => executeConnectorCommand('music_control', payload, gateway);
  assert.match((await client.musicControl({ action: 'status', adbEntityId: adb.entityId })).error || '', /adbEntityId/);
  assert.equal((await client.musicControl({ action: 'play' })).state, 'playing');
  assert.equal((await hub({ action: 'play', output: 'tv', url: 'http://127.0.0.1/private' })).ok, false);
  assert.equal(localState, 'playing');
  const tv = await hub({ action: 'play', source: 'xiaomi', query: 'music' });
  assert.equal(tv.route, 'adb');
  assert.deepEqual(events, ['local:play', 'local:stop', 'tv:adb_command']);
  assert.match(projectConnectorCommandResult('music_control', tv).manualStepHint, /遥控器/);
  const stage = new WebSocket(`ws://127.0.0.1:${port}/stage/ws?token=fixture-control`);
  t.after(() => stage.close());
  await once(stage, 'open', { signal: AbortSignal.timeout(3000) });
  const paused = once(actions, 'control', { signal: AbortSignal.timeout(3000) });
  stage.send(JSON.stringify({ type: 'stage.music_control', action: 'pause' }));
  assert.match((await paused)[0], /^input keyevent 127;/);
  assert.equal((await client.musicControl({ action: 'resume' })).route, 'adb');
  const status = await client.musicControl({ action: 'status' });
  assert.equal(status.activeOutput, 'tv');
  assert.equal(status.state, 'idle');
  assert.deepEqual(status.tracks, ['local fixture']);
  assert.equal(projectConnectorCommandResult('music_control', status).tv.route, 'adb');
  assert.deepEqual(gateway.getMusicStatus(), status);
  assert.deepEqual((await client.getStatus()).music, status, 'MCP robot.get_status reads /health');

  refuseTvStop = true;
  assert.equal((await hub({ action: 'play' })).ok, false);
  assert.equal(localState, 'idle');
  refuseTvStop = false;
  const started = once(actions, 'local', { signal: AbortSignal.timeout(3000) });
  stage.send(JSON.stringify({ type: 'stage.music_control', action: 'play' }));
  assert.deepEqual(await started, ['play']);
  assert.equal(gateway.getMusicStatus().activeOutput, 'stackchan');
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
