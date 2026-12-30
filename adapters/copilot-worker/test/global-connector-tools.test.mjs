import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEVICE_SENSORY_TOOL_NAMES,
  GLOBAL_CONNECTOR_TOOL_NAMES,
  buildDeviceSensoryTools,
  buildGlobalConnectorTools,
} from '../../shared/bridge/device-tools.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';

test('global connector tools are registered in DEVICE_SENSORY_TOOL_NAMES and allowed in readonly policy', () => {
  assert.deepEqual([...GLOBAL_CONNECTOR_TOOL_NAMES], ['smart_home_list', 'smart_home_control', 'music_control', 'tv_play_video']);
  for (const name of GLOBAL_CONNECTOR_TOOL_NAMES) {
    assert.ok(DEVICE_SENSORY_TOOL_NAMES.includes(name));
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), true);
  }
  const sensoryTools = buildDeviceSensoryTools({ _hubApiRequest: async () => ({ ok: true, data: { ok: true } }) }, { sessionId: 's_1' });
  const names = new Set(sensoryTools.map((t) => t.name));
  for (const name of GLOBAL_CONNECTOR_TOOL_NAMES) assert.ok(names.has(name));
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
          data: { ok: true, devices: [{ deviceId: 'stackchan', kind: 'stackchan', online: true }] },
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
            result: { ok: true, count: 1, devices: [{ entityId: 'light.study', name: '书房灯', state: 'off' }] },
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
  assert.equal(listRes.devices[0].entityId, 'light.study');

  const ctrlRes = await tools.get('smart_home_control').execute({
    entityId: 'light.study',
    action: 'turn_on',
    params: { brightnessPct: 90 },
  });
  assert.equal(ctrlRes.ok, true);
  assert.equal(ctrlRes.service, 'turn_on');

  const musicRes = await tools.get('music_control').execute({ action: 'play', query: '青花瓷' });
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
