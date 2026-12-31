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
    smart_home_status: 'smartHomeStatus',
    smart_home_list: 'smartHomeList',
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
  const sensoryActions = ['device_take_photo', 'capture_photo', 'device_get_diagnostics', 'get_diagnostics'];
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
