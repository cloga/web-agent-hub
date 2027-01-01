import test from 'node:test';
import assert from 'node:assert/strict';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import * as connectorCommands from '../src/hubConnectorCommands.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

test('gateway advertises all connector RPCs and the two sensory tool aliases', async () => {
  const advertised = connectorCommands.SUPPORTED_CONNECTOR_COMMANDS;
  assert.ok(Array.isArray(advertised));
  const connectorMethods = {
    phone_status: 'phoneStatus',
    phone_snapshot: 'phoneSnapshot',
    phone_screenshot: 'phoneScreenshot',
    phone_action: 'phoneAction',
    smart_home_status: 'smartHomeStatus',
    smart_home_list: 'smartHomeList',
    weather_get: 'weatherGet',
    device_show_image: 'showImage',
    screen_push: 'screenPush',
    smart_home_control: 'smartHomeControl',
    music_control: 'musicControl',
    netease_status: 'neteaseStatus',
    netease_qr_start: 'neteaseQrStart',
    netease_qr_check: 'neteaseQrCheck',
    netease_logout: 'neteaseLogout',
    bilibili_status: 'bilibiliStatus',
    bilibili_qr_start: 'bilibiliQrStart',
    bilibili_qr_check: 'bilibiliQrCheck',
    bilibili_cookie_set: 'bilibiliCookieSet',
    bilibili_logout: 'bilibiliLogout',
    music_assistant_status: 'musicAssistantStatus',
    music_assistant_players: 'musicAssistantPlayers',
    music_assistant_play: 'musicAssistantPlay',
    music_assistant_control: 'musicAssistantControl',
    tv_play_video: 'tvPlayVideo',
    tv_capture_screen: 'tvCaptureScreen',
    tv_remote_control: 'tvRemoteControl',
  };
  const sensoryActions = ['device_take_photo', 'capture_photo', 'device_get_diagnostics', 'get_diagnostics', 'move_head', 'set_led', 'set_volume'];
  assert.deepEqual([...advertised].sort(), [...Object.keys(connectorMethods), ...sensoryActions].sort());
  for (const [action, method] of Object.entries(connectorMethods)) {
    const gateway = { [method]: () => ({ ok: true, method }) };
    assert.deepEqual(await connectorCommands.executeConnectorCommand(action, {}, gateway), { ok: true, method });
  }
});

test('createStackChanGateway exposes all global connector methods and bundle includes hubConnectorCommands', () => {
  const gw = createStackChanGateway({ lanPresenceProbe: false });
  assert.equal(typeof gw.smartHomeStatus, 'function');
  assert.equal(typeof gw.smartHomeList, 'function');
  assert.equal(typeof gw.weatherGet, 'function');
  assert.equal(typeof gw.showImage, 'function');
  assert.equal(typeof gw.screenPush, 'function');
  for (const module of ['screenTargets', 'screenRenderer', 'tvScreenCast']) assert.ok(GATEWAY_BUNDLE_FILES.includes(`src/${module}.mjs`));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/screenImage.mjs'));
  assert.equal(typeof gw.smartHomeControl, 'function');
  assert.equal(typeof gw.musicControl, 'function');
  assert.equal(typeof gw.tvCaptureScreen, 'function');
  assert.equal(typeof gw.tvRemoteControl, 'function');
  assert.equal(typeof gw.neteaseStatus, 'function');
  assert.equal(typeof gw.neteaseQrStart, 'function');
  assert.equal(typeof gw.neteaseQrCheck, 'function');
  assert.equal(typeof gw.neteaseLogout, 'function');

  const sh = gw.smartHomeStatus();
  assert.equal(typeof sh.configured, 'boolean');
  assert.equal(typeof sh.enabled, 'boolean');
  assert.ok(Array.isArray(sh.blockedDomains));

  const ne = gw.neteaseStatus();
  assert.equal(ne.ok, true);
  assert.equal(typeof ne.auth.enabled, 'boolean');
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/hubConnectorCommands.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/tvScreenRemote.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/tvScreenImage.mjs'));
  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/weatherLocation.mjs'));
});

test('weather_get dispatch and projection retain weather but drop raw coordinates and provider metadata', async () => {
  const payload = { city: '北京', days: 3 };
  const raw = {
    ok: true, source: 'home_assistant+open_meteo', fetchedAt: '2026-12-31T00:00:00Z',
    latitude: 39.912345, longitude: 116.412345, token: 'secret',
    location: { city: '北京', label: '北京', source: 'home_assistant', isHome: true, latitude: 39.912345 },
    current: { condition: 'sunny', conditionZh: '晴', temperatureC: -6.7, humidityPct: 35, latitude: 39.912345 },
    forecast: [{ date: '2026-12-31', condition: 'cloudy', conditionZh: '阴天', tempMinC: -10, tempMaxC: -3.3, longitude: 116.412345 }],
  };
  const gateway = { weatherGet: (args) => { assert.deepEqual(args, payload); return raw; } };
  const result = await connectorCommands.executeConnectorCommand('weather_get', payload, gateway);
  const projected = connectorCommands.projectConnectorCommandResult('weather_get', result);
  assert.equal(projected.current.temperatureC, -6.7);
  assert.equal(projected.forecast[0].tempMinC, -10);
  assert.equal(projected.location.isHome, true);
  assert.doesNotMatch(JSON.stringify(projected), /latitude|longitude|39\.912345|116\.412345|secret/);
});

test('TV wakeup RPC projects only allowed wake methods and retains offline/capability recovery details', async () => {
  for (const wakeupMethod of ['adb_wakeup', 'exit_speaker_mode', 'already_on', 'unverified_ble']) {
    const payload = { action: 'power_on', repeat: 1 };
    const raw = { ok: true, ...payload, route: 'xiaomi_home', entityId: 'switch.xiaomi_cn_mitv_living_is_on_p_8_1',
      wakeupMethod, token: 'DROP' };
    const result = await connectorCommands.executeConnectorCommand('tv_remote_control', payload, {
      tvRemoteControl: async (args) => { assert.deepEqual(args, payload); return raw; },
    });
    const projected = connectorCommands.projectConnectorCommandResult('tv_remote_control', result);
    assert.equal(projected.remoteAction, 'power_on');
    assert.equal(projected.wakeupMethod, wakeupMethod === 'unverified_ble' ? undefined : wakeupMethod);
    assert.equal(projected.token, undefined);
  }
  for (const action of ['tv_remote_control', 'smart_home_control']) {
    const result = connectorCommands.projectConnectorCommandResult(action, {
      ok: false, code: 'ENTITY_UNAVAILABLE', hint: 'Use the remote', state: 'unavailable', token: 'DROP',
    });
    assert.equal(result.code, 'ENTITY_UNAVAILABLE');
    assert.equal(result.hint, 'Use the remote');
    assert.equal(result.state, action === 'smart_home_control' ? 'unavailable' : undefined);
    assert.equal(result.token, undefined);
  }
});

for (const action of ['device_show_image', 'screen_push']) test(`${action} runs outside the heartbeat and reports only the confirmed result`, async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const confirmed = Promise.withResolvers();
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture-only', deviceId: 'gateway',
    gateway: { getStatus: () => ({ connectedDevices: [] }), showImage: () => confirmed.promise, screenPush: () => confirmed.promise },
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      if (body.commandResults?.length) {
        resolve(body.commandResults[0]);
        return Response.json({ ok: true });
      }
      const payload = action === 'screen_push' ? { target: 'stackchan', clear: true } : { clear: true };
      return Response.json({ ok: true, commands: [{ commandId: 'cmd', action, payload }] });
    },
  });
  t.after(() => sync.stop());
  await sync.beat();
  confirmed.resolve({ ok: false, target: 'stackchan', code: 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED', error: 'DROP', url: 'DROP', sessionId: 'DROP' });
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED');
  assert.doesNotMatch(JSON.stringify(result), /DROP/);
});

test('hubDeviceSync forwards TV power_on wakeup and deep-standby receipts in heartbeats', async (t) => {
  const receipts = [
    { ok: true, route: 'ha_androidtv', entityId: 'media_player.living', wakeupMethod: 'adb_wakeup' },
    { ok: false, code: 'TV_OFFLINE_DEEP_STANDBY', error: 'TV offline', hint: 'Use the remote' },
  ];
  let deliver;
  const delivered = new Promise((resolve) => { deliver = resolve; });
  let first = true;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture-only', deviceId: 'tv-gateway',
    gateway: {
      getStatus: () => ({ connectedDevices: [] }),
      tvRemoteControl: async (payload) => {
        assert.deepEqual(payload, { action: 'power_on', repeat: 1 });
        return { ...receipts.shift(), action: payload.action, repeat: payload.repeat, token: 'DROP' };
      },
    },
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      if (body.commandResults?.length) deliver(body.commandResults);
      const commands = first ? ['wake', 'offline'].map((commandId) => ({
        commandId, action: 'tv_remote_control', payload: { action: 'power_on', repeat: 1 },
      })) : [];
      first = false;
      return Response.json({ ok: true, commands });
    },
  });
  t.after(() => sync.stop());
  await sync.beat();
  const results = await delivered;
  assert.equal(results[0].ok, true);
  assert.equal(results[0].wakeupMethod, 'adb_wakeup');
  assert.equal(results[0].remoteAction, 'power_on');
  assert.equal(results[1].ok, false);
  assert.equal(results[1].code, 'TV_OFFLINE_DEEP_STANDBY');
  assert.equal(results[1].hint, 'Use the remote');
  assert.equal(results[1].error, 'TV offline');
  assert.ok(results.every((result) => result.token === undefined));
});

test('hubDeviceSync executes all 8 connector actions and projects smartHome & netease in heartbeat diagnostics without secrets', async () => {
  const calls = [];
  const mockGateway = {
    getStatus: () => ({
      connectedDevices: [],
      smartHome: {
        configured: true,
        enabled: true,
        baseUrl: 'http://192.168.1.50:8123',
        denyKeywordsCount: 2,
        blockedDomains: ['update', 'hassio'],
        token: 'SECRET_HA_TOKEN_MUST_NOT_LEAK',
      },
      music: {
        state: 'idle',
        netease: {
          enabled: true,
          loggedIn: true,
          nickname: 'Tester',
          isVip: true,
          updatedAt: '2026-12-31T00:00:00.000Z',
          expiresHint: '已登录',
          cookie: 'MUSIC_U=SECRET_COOKIE_MUST_NOT_LEAK',
        },
      },
    }),
    smartHomeStatus: () => ({
      configured: true,
      enabled: true,
      baseUrl: 'http://192.168.1.50:8123',
      denyKeywordsCount: 2,
      blockedDomains: ['update', 'hassio'],
    }),
    smartHomeList: async (payload) => {
      calls.push({ fn: 'smartHomeList', payload });
      return {
        ok: true,
        count: 1,
        devices: [{ entityId: 'light.living_room', domain: 'light', name: '客厅灯', state: 'on', protected: false }],
      };
    },
    smartHomeControl: async (payload) => {
      calls.push({ fn: 'smartHomeControl', payload });
      return { ok: true, entityId: 'light.living_room', name: '客厅灯', domain: 'light', service: 'turn_off', params: {} };
    },
    musicControl: async (payload) => {
      calls.push({ fn: 'musicControl', payload });
      return { ok: true, state: 'playing', active: true, track: { kind: 'url', source: 'netease', name: '晴天 - 周杰伦' } };
    },
    neteaseStatus: () => ({
      ok: true,
      auth: { enabled: true, loggedIn: true, nickname: 'Tester', isVip: true, updatedAt: '2026-12-31T00:00:00.000Z', expiresHint: '已登录' },
    }),
    neteaseQrStart: async () => ({
      ok: true,
      key: 'qr-key-123',
      qrimg: 'data:image/png;base64,iVBORw0KGgo=',
      qrurl: 'https://music.163.com/login?codekey=qr-key-123',
    }),
    neteaseQrCheck: async (payload) => {
      calls.push({ fn: 'neteaseQrCheck', payload });
      return {
        ok: true,
        code: 801,
        status: 'waiting',
        message: '等待扫码…',
        auth: { enabled: true, loggedIn: false, nickname: '', isVip: false, updatedAt: null, expiresHint: '未登录' },
      };
    },
    neteaseLogout: () => ({
      ok: true,
      auth: { enabled: true, loggedIn: false, nickname: '', isVip: false, updatedAt: null, expiresHint: '未登录' },
    }),
  };

  const postedBodies = [];
  let beatNum = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-abc',
    deviceId: 'stackchan-dell-7400',
    gateway: mockGateway,
    fetchImpl: async (_url, init) => {
      beatNum += 1;
      postedBodies.push(JSON.parse(init.body));
      if (beatNum === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              commands: [
                { commandId: 'c1', action: 'smart_home_status', payload: {} },
                { commandId: 'c2', action: 'smart_home_list', payload: { domain: 'light' } },
                { commandId: 'c3', action: 'smart_home_control', payload: { entityId: 'light.living_room', action: 'turn_off' } },
                { commandId: 'c4', action: 'music_control', payload: { action: 'play', query: '晴天' } },
                { commandId: 'c5', action: 'netease_status', payload: {} },
                { commandId: 'c6', action: 'netease_qr_start', payload: {} },
                { commandId: 'c7', action: 'netease_qr_check', payload: { key: 'qr-key-123' } },
                { commandId: 'c8', action: 'netease_logout', payload: {} },
              ],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });

  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(postedBodies.length >= 2);
  for (const body of postedBodies) {
    assert.ok(Array.isArray(body.supportedCommands));
    assert.deepEqual(body.supportedCommands, connectorCommands.SUPPORTED_CONNECTOR_COMMANDS);
  }
  const hbDiag = postedBodies[0].diagnostics;
  assert.equal(hbDiag.smartHome.enabled, true);
  assert.equal(hbDiag.smartHome.baseUrl, 'http://192.168.1.50:8123');
  assert.equal(hbDiag.smartHome.token, undefined);
  assert.equal(hbDiag.netease.loggedIn, true);
  assert.equal(hbDiag.netease.nickname, 'Tester');
  assert.equal(hbDiag.netease.cookie, undefined);
  assert.doesNotMatch(JSON.stringify(postedBodies), /SECRET_HA_TOKEN|SECRET_COOKIE/);

  const resultsById = new Map(postedBodies[1].commandResults.map((r) => [r.commandId, r]));
  assert.equal(resultsById.get('c1').enabled, true);
  assert.equal(resultsById.get('c2').count, 1);
  assert.equal(resultsById.get('c2').devices[0].entityId, 'light.living_room');
  assert.equal(resultsById.get('c3').service, 'turn_off');
  assert.equal(resultsById.get('c4').state, 'playing');
  assert.equal(resultsById.get('c4').track.name, '晴天 - 周杰伦');
  assert.equal(resultsById.get('c5').auth.nickname, 'Tester');
  assert.equal(resultsById.get('c6').key, 'qr-key-123');
  assert.equal(resultsById.get('c6').qrimg, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(resultsById.get('c7').code, 801);
  assert.equal(resultsById.get('c7').status, 'waiting');
  assert.equal(resultsById.get('c8').auth.loggedIn, false);
  assert.equal(calls.length, 4);
});
