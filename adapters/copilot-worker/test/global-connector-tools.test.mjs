import test from 'node:test';
import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import {
  DEVICE_SENSORY_TOOL_NAMES,
  GLOBAL_CONNECTOR_TOOL_NAMES,
  buildDeviceSensoryTools,
  buildGlobalConnectorTools,
} from '../../shared/bridge/device-tools.mjs';
import { isToolAllowedUnderLocalEditPolicy, isPermissionAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('global connector tools are registered in DEVICE_SENSORY_TOOL_NAMES and allowed in readonly policy', () => {
  assert.deepEqual([...GLOBAL_CONNECTOR_TOOL_NAMES], [
    'device_show_image', 'screen_push', 'smart_home_list', 'weather_get', 'cloud_cost_get', 'smart_home_control', 'music_control', 'tv_play_video', 'tv_capture_screen', 'tv_remote_control',
  ]);
  for (const name of GLOBAL_CONNECTOR_TOOL_NAMES) {
    assert.ok(DEVICE_SENSORY_TOOL_NAMES.includes(name));
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), true);
  }
  const sensoryTools = buildDeviceSensoryTools({ _hubApiRequest: async () => ({ ok: true, data: { ok: true } }) }, { sessionId: 's_1' });
  const names = new Set(sensoryTools.map((t) => t.name));
  for (const name of GLOBAL_CONNECTOR_TOOL_NAMES) assert.ok(names.has(name));
});

test('image push prefers the capable gateway, normalizes only strict Hub paths and gives safe diagnostics', async () => {
  const posts = [];
  const bound = { online: true, activeSession: { sessionId: 's' } };
  const bridge = { hubUrl: 'https://hub.example/', async _hubApiRequest(method, path, body) {
    if (method === 'GET') return { ok: true, data: { ok: true, devices: [
      { ...bound, kind: 'camera', deviceId: 'cam', supportedCommands: ['capture_photo'] },
      { ...bound, kind: 'stackchan', deviceId: 'old', supportedCommands: ['weather_get'] },
      { online: true, kind: 'stackchan', deviceId: 'gateway', supportedCommands: ['screen_push'] },
    ] } };
    assert.equal(path, '/api/devices/gateway/command');
    posts.push(body.payload);
    return { ok: false, httpStatus: 400, data: { code: 'IMAGE_BLOCKED_ADDRESS', error: 'secret: fixture' } };
  } };
  const tool = buildGlobalConnectorTools(bridge, { sessionId: 's' }).find(t => t.name === 'screen_push');
  const path = `/api/attachments/me/${'a'.repeat(120)}`;
  const args = { target: 'stage', kind: 'image', url: `https://hub.example${path}`, title: 'Preview' };
  const denied = await tool.execute(args);
  assert.equal(denied.code, 'IMAGE_BLOCKED_ADDRESS');
  assert.match(denied.hint, /公网|public/i);
  assert.doesNotMatch(JSON.stringify(denied), /fixture/);
  assert.equal(posts[0].url, path);
  const foreign = `https://hub.example.org${path}`;
  await tool.execute({ ...args, url: foreign });
  assert.equal(posts[1].url, foreign);
  for (const [patch, hint] of [
    [{ url: 'file:///fixture' }, /本地|local/i], [{ url: win32.join('C:', 'fixture', 'one.jpg') }, /本地|local/i],
    [{ url: '/tmp/fixture' }, /本地|local/i], [{ url: 'http://localhost/fixture' }, /公网|public/i],
    [{ url: `https://${[192, 168, 0, 1].join('.')}/fixture` }, /公网|public/i],
    [{ url: 'http://[::1]/fixture' }, /公网|public/i], [{ url: 'x'.repeat(2049) }, /2048/],
    [{ url: `${path}x` }, /120/], [{ url: args.url + '?token=fixture' }, /附件|attachment/i],
    [{ url: 'https://hub.example/api/attachments/me/../me/fixture' }, /附件|attachment/i],
    [{ title: '\nfixture' }, /title/], [{ durationSec: 2 }, /durationSec.*5.*600/],
    [{ body: 'fixture' }, /url.*title/],
  ]) {
    const result = await tool.execute({ ...args, ...patch });
    assert.equal(result.ok, false);
    assert.match(result.hint, hint);
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
  }
  assert.equal((await tool.execute({ ...args, target: 'tv', title: 'password: fixture' })).code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
  assert.equal((await tool.execute({ ...args, deviceId: 'cam' })).code, 'GATEWAY_COMMAND_UNSUPPORTED');
  assert.equal(posts.length, 2);
});

test('mounted capture requires an accessible, online, non-private camera and never substitutes another lens', async () => {
  const rover = { kind: 'mobile_robot', deviceId: 'rover', online: true, mountedCameraId: 'lens' };
  const lens = { kind: 'camera', deviceId: 'lens', online: true, supportedCommands: ['capture_photo'] };
  const devices = [rover, { ...lens, deviceId: 'other' }];
  const bridge = { async _hubApiRequest(method) {
    assert.equal(method, 'GET');
    return { ok: true, data: { ok: true, devices } };
  } };
  const capture = () => buildDeviceSensoryTools(bridge, { sessionId: 's' }).find(t => t.name === 'device_take_photo').execute({ deviceId: 'rover' });
  assert.equal((await capture()).ok, false);
  devices.push(lens);
  for (const device of [lens, rover]) {
    device.privacyMode = true;
    assert.equal((await capture()).code, 'CAMERA_PRIVACY_BLOCKED');
    device.privacyMode = false;
    device.online = false;
    assert.equal((await capture()).code, 'CAMERA_OFFLINE');
    device.online = true;
  }
});

test('readonly screen_push requires an advertised command, an explicit target and matching evidence', async () => {
  const name = 'screen_push';
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: name, registeredHubTool: true }, 'readonly'), true);
  const supportedCommands = [];
  const deviceId = crypto.randomUUID();
  const posts = [];
  let receipt = { ok: true };
  const bridge = { async _hubApiRequest(method, path, body) {
    if (path.startsWith('/api/devices?')) return { ok: true, data: { ok: true, devices: [{ deviceId, supportedCommands }] } };
    if (method === 'POST') {
      posts.push(body);
      return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd' } } };
    }
    return { ok: true, data: { ok: true, status: 'completed', result: receipt } };
  } };
  const tool = buildGlobalConnectorTools(bridge, { sessionId: 'current' }).find((item) => item.name === name);
  const args = { target: 'tv', kind: 'card', title: 'Summary' };
  assert.equal((await tool.execute({ ...args, target: 'stackchan', durationSec: 31 })).code, 'SCREEN_INVALID_PARAMS');
  assert.equal((await tool.execute({ clear: true })).code, 'SCREEN_INVALID_PARAMS');
  assert.equal((await tool.execute(args)).code, 'GATEWAY_COMMAND_UNSUPPORTED');
  assert.equal(posts.length, 0);
  supportedCommands.push(name);
  assert.equal((await tool.execute(args)).displayed, false);
  receipt = { ok: true, target: 'stage', route: 'stage', displayed: true, cleared: false, durationSec: 60, code: 'OK' };
  assert.equal((await tool.execute(args)).ok, false);
  Object.assign(receipt, { target: 'tv', route: 'dlna' });
  assert.equal((await tool.execute({ ...args, deviceId })).displayed, true);
  assert.deepEqual(posts.at(-1), { sessionId: 'current', action: name, payload: args });
  assert.ok(tool.parameters.properties.kind.enum.includes('webpage'));
  const page = { target: 'tv', kind: 'webpage', url: 'https://public.example/report', title: 'Report' };
  const before = posts.length;
  for (const fields of [{ target: undefined }, { body: 'extra' }, { url: '/api/attachments/a/b' }, { title: '  ' }]) {
    assert.equal((await tool.execute({ ...page, ...fields })).code, 'SCREEN_INVALID_PARAMS');
  }
  for (const fields of [{ ...page, url: `${page.url}?%74oken=fixture` }, { ...args, bullets: ['Bearer fixture'] },
    { ...args, footer: 'http://status.internal/' }, { ...args, body: `ghp_${'x'.repeat(24)}` }]) {
    assert.equal((await tool.execute(fields)).code, 'SCREEN_SHARED_PRIVACY_BLOCKED');
  }
  assert.equal(posts.length, before);
  const result = await tool.execute(page);
  assert.match(result.hint, /原始公网链接.*口头简短确认/);
  assert.doesNotMatch(JSON.stringify(result), /https:/);
  assert.deepEqual(posts.at(-1).payload, page);
  const camera = { kind: 'camera', target: 'tv', cameraDeviceId: 'rover' };
  assert.ok(tool.parameters.properties.kind.enum.includes('camera'));
  assert.equal((await tool.execute({ ...camera, refreshSec: 4 })).code, 'SCREEN_INVALID_PARAMS');
  assert.equal((await tool.execute({ ...camera, durationSec: 14 })).code, 'SCREEN_INVALID_PARAMS');
  Object.assign(receipt, { durationSec: 300, mode: 'live_hls', cameraDeviceId: 'lens', playbackVerified: false, playerState: 'idle' });
  const cast = await tool.execute(camera);
  assert.equal(cast.playbackVerified, false);
  assert.equal(cast.cameraDeviceId, 'lens');
  assert.match(cast.hint, /未验证/);
  assert.deepEqual(posts.at(-1).payload, camera);
  assert.equal((await tool.execute({ ...camera, streamFormat: 'mpegts' })).code, 'SCREEN_UNCONFIRMED');
  const renew = { ...camera, renew: true };
  assert.equal(tool.parameters.properties.renew.type, 'boolean');
  const count = posts.length;
  for (const patch of [{ renew: 1 }, { target: 'stackchan' }, { kind: 'clear', cameraDeviceId: undefined },
    { target: 'stage', streamFormat: 'hls' }, { refreshSec: 3 }, { leaseId: 'private' }]) {
    assert.equal((await tool.execute({ ...renew, ...patch })).code, 'SCREEN_INVALID_PARAMS');
  }
  assert.equal(posts.length, count);
  assert.equal((await tool.execute(renew)).code, 'SCREEN_UNCONFIRMED');
  Object.assign(receipt, { mode: 'live_mpegts', renewed: true, leaseId: 'private' });
  const extended = await tool.execute(renew);
  assert.equal(extended.renewed, true);
  assert.equal(extended.leaseId, undefined);
  assert.deepEqual(posts.at(-1).payload, renew);
  assert.equal((await tool.execute({ ...renew, streamFormat: 'hls' })).code, 'SCREEN_UNCONFIRMED');
  Object.assign(receipt, { target: 'stage', route: 'stage', mode: 'live_mjpeg' });
  assert.equal((await tool.execute({ ...renew, target: 'stage' })).renewed, true);
  for (const code of ['CAMERA_CAST_NOT_ACTIVE', 'TV_CAST_PREEMPTED']) {
    receipt = { ok: false, code };
    assert.equal((await tool.execute(renew)).code, code);
  }
  receipt = { ok: false, code: 'CAMERA_AMBIGUOUS', candidates: ['lens', 'other'] };
  assert.deepEqual((await tool.execute(camera)).candidates, receipt.candidates);
});

test('screen tool checks the gateway and waits for positive firmware evidence, not merely dispatch', async () => {
  const name = 'device_show_image';
  assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: name, registeredHubTool: true }, 'readonly'), true);
  const url = 'https://img.example/photo.png';
  const supportedCommands = [];
  const posts = [];
  let receipt = {};
  const bridge = { async _hubApiRequest(method, path, body) {
    if (path.startsWith('/api/devices?')) return { ok: true, data: { ok: true, devices: [{ deviceId: 'sc', supportedCommands }] } };
    if (method === 'POST') {
      posts.push(body);
      return { ok: true, data: { ok: true, command: { commandId: 'cmd' }, deviceOnline: true } };
    }
    assert.equal(path, '/api/devices/sc/commands/cmd?sessionId=current');
    return { ok: true, data: { ok: true, status: 'completed', result: receipt } };
  } };
  const tool = buildGlobalConnectorTools(bridge, { sessionId: 'current' }).find((t) => t.name === name);
  assert.equal((await tool.execute({ url })).code, 'GATEWAY_COMMAND_UNSUPPORTED');
  assert.equal(posts.length, 0);
  supportedCommands.push(name);
  assert.equal((await tool.execute({ url })).ok, false);
  receipt = { ok: false, code: 'FIRMWARE_SCREEN_IMAGE_UNSUPPORTED' };
  assert.match((await tool.execute({ url })).hint, /OTA.*不能声称已上屏/);
  assert.equal((await tool.execute({ url, durationSec: 31 })).code, 'IMAGE_INVALID_PARAMS');
  receipt = { ok: true, displayed: true, durationSec: 10 };
  assert.match((await tool.execute({ url })).hint, /原图 Markdown/);
  assert.deepEqual(posts.at(-1), { action: name, sessionId: 'current', payload: { url, durationSec: 10 } });
  receipt = { ok: true, cleared: true };
  assert.equal((await tool.execute({ clear: true })).ok, true);
  assert.deepEqual(posts.at(-1).payload, { clear: true });
});

test('inaccessible explicit device IDs fail before connector dispatch, distinct from outdated gateways', async () => {
  const bridge = { async _hubApiRequest(method) {
    assert.equal(method, 'GET');
    return { ok: true, data: { ok: true, devices: [null, { deviceId: 'sc', supportedCommands: ['device_show_image'] }] } };
  } };
  const tools = buildGlobalConnectorTools(bridge, { sessionId: 'current' });
  for (const [name, args] of [['device_show_image', { clear: true }], ['weather_get', {}]]) {
    const result = await tools.find((tool) => tool.name === name).execute({ ...args, deviceId: 'unknown' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DEVICE_NOT_ACCESSIBLE');
    assert.doesNotMatch(result.error, /升级/);
  }
});

test('weather_get is a registered readonly tool, dispatches city/days and waits for sanitized weather results', async () => {
  for (const policy of ['readonly', 'orchestrate_only']) {
    assert.equal(isToolAllowedUnderLocalEditPolicy('weather_get', policy), true);
    assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'weather_get', registeredHubTool: true }, policy), true);
    assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'weather_get', serverName: 'untrusted' }, policy), false);
    assert.equal(isPermissionAllowedUnderLocalEditPolicy({ kind: 'custom-tool', toolName: 'weather_get', readOnly: false }, policy), false);
  }
  const posts = [];
  const bridge = { async _hubApiRequest(method, url, body) {
    if (url.startsWith('/api/devices?')) return { ok: true, data: { ok: true, devices: [{ deviceId: 'stackchan', online: true, supportedCommands: ['weather_get'] }] } };
    if (method === 'POST') {
      posts.push(body);
      return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'weather-1' } } };
    }
    return { ok: true, data: { ok: true, status: 'completed', result: { ok: true, source: 'home_assistant', current: { temperatureC: -6.7 }, forecast: [] } } };
  } };
  const tool = buildGlobalConnectorTools(bridge, { sessionId: 'weather-session' }).find((item) => item.name === 'weather_get');
  assert.equal((await tool.execute()).current.temperatureC, -6.7);
  assert.deepEqual(posts[0], { sessionId: 'weather-session', action: 'weather_get', payload: { days: 3 } });
  await tool.execute({ city: ' 北京\n ', days: 5, deviceId: 'stackchan' });
  assert.deepEqual(posts[1].payload, { city: '北京', days: 5 });
  for (const args of [{ days: 6 }, { days: 1.5 }, { city: 5 }, { latitude: 39.912345 }]) assert.equal((await tool.execute(args)).ok, false);
  assert.equal(posts.length, 2);
});

test('connector tools preflight both implicit and explicit targets without dispatching unsupported commands', async () => {
  const calls = [];
  const bridge = {
    async _hubApiRequest(method, url) {
      calls.push([method, url]);
      assert.equal(method, 'GET');
      return { ok: true, data: {
        ok: true,
        devices: [{ deviceId: 'stackchan', online: true, supportedCommands: ['music_control'], connectorGatewayVersion: '0.3.0' }],
        relays: [{ relayId: 'relay', online: true, supportedCommands: ['music_control'], connectorGatewayVersion: '0.4.0' }],
      } };
    },
  };
  const tv = buildGlobalConnectorTools(bridge, { sessionId: 's_chat' }).find((tool) => tool.name === 'tv_play_video');
  for (const [args, deviceId, version] of [[{}, 'stackchan', '0.3.0'], [{ deviceId: 'relay' }, 'relay', '0.4.0']]) {
    assert.deepEqual(await tv.execute({ query: 'example', ...args }), {
      ok: false,
      code: 'GATEWAY_COMMAND_UNSUPPORTED',
      error: '目标设备网关暂不支持 tv_play_video 命令（半部署/版本滞后）',
      hint: '请等待目标设备网关蓝绿热更新完成，或在设备工作台触发在线升级后重试。',
      deviceId,
      action: 'tv_play_video',
      gatewayVersion: version,
    });
  }
  assert.deepEqual(calls, [['GET', '/api/devices?sessionId=s_chat'], ['GET', '/api/devices?sessionId=s_chat']]);
});

test('legacy and stale advertisements preserve dispatch but explain only Unknown command failures', async () => {
  for (const [supportedCommands, error] of [
    [undefined, 'uNkNoWn CoMmAnD: tv_play_video'],
    [[], 'Unknown command: tv_play_video'],
    [['tv_play_video'], 'Unknown command: tv_play_video'],
    [undefined, 'Player is unavailable.'],
  ]) {
    const calls = [];
    const bridge = {
      async _hubApiRequest(method, url) {
        calls.push([method, url]);
        if (url.startsWith('/api/devices?')) {
          return { ok: true, data: { ok: true, devices: [{ deviceId: 'stackchan', supportedCommands }] } };
        }
        if (method === 'POST') {
          return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd_tv' } } };
        }
        return { ok: true, data: { ok: true, status: 'completed', result: { ok: false, error } } };
      },
    };
    const tv = buildGlobalConnectorTools(bridge, { sessionId: 's_chat' }).find((tool) => tool.name === 'tv_play_video');
    const result = await tv.execute({ query: 'example', deviceId: 'stackchan' });
    assert.deepEqual(calls.map(([method]) => method), ['GET', 'POST', 'GET']);
    assert.equal(result.ok, false);
    assert.equal(result.commandId, 'cmd_tv');
    if (/^Unknown command:/i.test(error)) {
      assert.equal(result.code, 'GATEWAY_COMMAND_UNSUPPORTED');
      assert.match(result.error, /网关暂不支持 tv_play_video/);
      assert.match(result.hint, /蓝绿热更新.*在线升级/);
    } else {
      assert.equal(result.error, error);
      assert.equal(result.code, undefined);
    }
  }
});

test('buildGlobalConnectorTools dispatches smart_home_list, smart_home_control, and music_control and polls results', async () => {
  const apiCalls = [];
  const bridge = {
    async _hubApiRequest(method, url, body) {
      apiCalls.push({ method, url, body });
      if (method === 'GET' && url.startsWith('/api/devices?')) {
        return {
          ok: true,
          httpStatus: 200,
          data: { ok: true, devices: [{
            deviceId: 'stackchan', kind: 'stackchan', online: true,
            ...(apiCalls.length > 1 ? { supportedCommands: GLOBAL_CONNECTOR_TOOL_NAMES } : {}),
          }] },
        };
      }
      if (method === 'POST' && url === '/api/devices/stackchan/command') {
        return {
          ok: true,
          httpStatus: 202,
          data: { ok: true, deviceOnline: true, command: { commandId: `cmd_${body.action}`, payload: body.payload } },
        };
      }
      if (method === 'GET' && url.includes('/commands/cmd_smart_home_list')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: 'completed',
            result: { ok: true, count: 1, devices: [{ entityId: 'light.study', name: '书房灯', state: 'off', unit: '', protected: false, brightnessPct: 0 }] },
          },
        };
      }
      if (method === 'GET' && url.includes('/commands/cmd_smart_home_control')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: 'completed',
            result: { ok: true, entityId: 'light.study', name: '书房灯', domain: 'light', service: 'turn_on', params: { brightness_pct: 90 } },
          },
        };
      }
      if (method === 'GET' && url.includes('/commands/cmd_music_control')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: 'completed',
            result: { ok: true, state: 'playing', active: true, track: { kind: 'url', source: 'netease', name: '青花瓷 - 周杰伦' } },
          },
        };
      }
      if (method === 'GET' && url.includes('/commands/cmd_tv_play_video')) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            ok: true,
            status: 'completed',
            result: { ok: true, route: 'dlna', entityId: 'media_player.xiaomi_tv_dlna', title: '航拍中国' },
          },
        };
      }
      return { ok: false, httpStatus: 404, error: `Unexpected ${method} ${url}` };
    },
  };

  const tools = new Map(
    buildGlobalConnectorTools(bridge, { sessionId: 's_chat_1', commandWaitTimeoutMs: 2000, commandPollIntervalMs: 10 })
      .map((t) => [t.name, t]),
  );

  const listRes = await tools.get('smart_home_list').execute({ domain: 'light', query: '书房', limit: 10 });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.count, 1);
  assert.deepEqual(listRes.devices[0], { entityId: 'light.study', name: '书房灯', state: 'off', protected: false, brightnessPct: 0 });

  const ctrlRes = await tools.get('smart_home_control').execute({
    entityId: 'light.study',
    action: 'turn_on',
    params: { brightnessPct: 90 },
  });
  assert.equal(ctrlRes.ok, true);
  assert.equal(ctrlRes.service, 'turn_on');

  const music = tools.get('music_control');
  const { output, source, speakerMode, tvApp } = music.parameters.properties;
  assert.deepEqual(output.enum, ['stackchan', 'tv']);
  assert.ok(source.enum.includes('tv'));
  assert.equal(speakerMode.type, 'boolean');
  assert.ok(tvApp.enum.includes('xiaomi'));
  const musicPayload = {
    action: 'play', query: '青花瓷', output: 'tv', source: 'tv', speakerMode: false, tvApp: 'xiaomi',
    playerEntityId: 'media_player.tv_dlna', adbEntityId: 'media_player.tv_adb',
  };
  const musicRes = await music.execute(musicPayload);
  assert.deepEqual(apiCalls.find((c) => c.method === 'POST' && c.body.action === 'music_control').body.payload, musicPayload);
  assert.equal(musicRes.ok, true);
  assert.equal(musicRes.state, 'playing');
  assert.equal(musicRes.track.name, '青花瓷 - 周杰伦');

  const tvRes = await tools.get('tv_play_video').execute({ query: '航拍中国', mode: 'auto' });
  assert.equal(tvRes.ok, true);
  assert.equal(tvRes.route, 'dlna');
  assert.equal(tvRes.entityId, 'media_player.xiaomi_tv_dlna');

  const postActions = apiCalls.filter((c) => c.method === 'POST').map((c) => c.body.action);
  assert.deepEqual(postActions, ['smart_home_list', 'smart_home_control', 'music_control', 'tv_play_video']);
});

test('shared TV power_on tool validates single presses and preserves wakeup and offline receipts', async () => {
  for (const receipt of [
    ...['adb_wakeup', 'exit_speaker_mode', 'already_on'].map((wakeupMethod) => ({
      ok: true, remoteAction: 'power_on', repeat: 1, wakeupMethod,
    })),
    { ok: false, code: 'TV_OFFLINE_DEEP_STANDBY', error: 'TV offline', hint: 'Use remote or Mi Home Bluetooth' },
  ]) {
    const posts = [];
    const bridge = { async _hubApiRequest(method, url, body) {
      if (url.startsWith('/api/devices?')) return { ok: true, data: {
        ok: true, devices: [{ deviceId: 'tv-gateway', online: true, supportedCommands: ['tv_remote_control'] }],
      } };
      if (method === 'POST') {
        posts.push(body);
        return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'wake-1' } } };
      }
      return { ok: true, data: { ok: true, status: 'completed', result: receipt } };
    } };
    const tool = buildGlobalConnectorTools(bridge, { sessionId: 'tv-session' }).find((item) => item.name === 'tv_remote_control');
    assert.ok(tool.parameters.properties.action.enum.includes('power_on'));
    assert.match(tool.description, /one-way ADB wakeup.*speaker mode.*offline/);
    assert.equal((await tool.execute({ action: 'power_on', repeat: 2 })).code, 'INVALID_TV_REPEAT');
    assert.equal(posts.length, 0);
    const result = await tool.execute({ action: 'power_on' });
    assert.deepEqual(posts, [{ sessionId: 'tv-session', action: 'tv_remote_control', payload: { action: 'power_on', repeat: 1 } }]);
    for (const [key, value] of Object.entries(receipt)) assert.equal(result[key], value);
  }
});
