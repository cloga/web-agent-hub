import { buildCloudCostTool } from './cloud-cost.mjs';
import { buildDevicePhotoTool, presentDeviceImages } from './device-photo.mjs';
import { buildScreenImageTool } from './device-screen-image.mjs';
import { buildPhoneTools } from './phone-tools.mjs';

const TV_REMOTE_ACTIONS = Object.freeze([
  'home', 'back', 'menu', 'settings', 'up', 'down', 'left', 'right', 'ok', 'volume_up', 'volume_down',
  'mute', 'play', 'pause', 'play_pause', 'next', 'prev', 'power_on', 'power_off', 'speaker_mode_on', 'speaker_mode_off',
]);
const REPEATABLE_TV_ACTIONS = new Set(['up', 'down', 'left', 'right', 'volume_up', 'volume_down']);

export const GLOBAL_CONNECTOR_TOOL_NAMES = Object.freeze([
  'device_show_image',
  'smart_home_list',
  'weather_get',
  'cloud_cost_get',
  'smart_home_control',
  'music_control',
  'tv_play_video',
  'tv_capture_screen',
  'tv_remote_control',
]);

export const DEVICE_SENSORY_TOOL_NAMES = Object.freeze([
  'list_devices',
  'device_get_diagnostics',
  'device_take_photo',
  'device_move_head',
  'device_set_led',
  'device_set_volume',
  'werewolf_start_game',
  'werewolf_get_status',
  'werewolf_stop_game',
  ...GLOBAL_CONNECTOR_TOOL_NAMES,
]);

const DIAGNOSTIC_FIELDS = {
  summary: ['volume', 'lastDiagnostics', 'telemetry', 'turnTrace', 'ambientGate', 'cloudConnectivity'],
  asr: ['asrCircuit', 'asrTelemetry'], e2e: ['e2eTelemetry'], logs: ['recentLogs'], doa: ['doaTelemetry'],
  hardware: ['hardwareHealth', 'visionWatch'], voiceprints: ['voiceprints', 'recentFiltered'], audio: ['audioFrontend', 'audioDiag'],
};
const DIAGNOSTIC_SECTIONS = [...Object.keys(DIAGNOSTIC_FIELDS), 'all'];
const READ_DEVICE_ACTIONS = new Set(['get_diagnostics', 'smart_home_list', 'weather_get']);

// Older gateways may ignore section filters; the relay can also add empty fields.
function selectDiagnostics(raw, sections) {
  if (!raw || !Array.isArray(sections) || sections.includes('all')) return raw ?? null;
  const keys = ['ok', 'truncated', ...sections.flatMap((section) => DIAGNOSTIC_FIELDS[section])];
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]));
}

// One session-bound lookup per tool set. Never reuse an ACL snapshot across turns.
function createDeviceLookup(bridge, sessionId, ttlMs = 8000, signal) {
  let current;
  return {
    signal,
    list() {
      if (current && Date.now() < current.expires) return current.promise;
      const entry = { expires: Infinity };
      entry.promise = fetchAccessibleDevices(bridge, sessionId, signal).then((result) => {
        entry.expires = result.ok ? Date.now() + ttlMs : 0;
        return result;
      }, (err) => {
        entry.expires = 0;
        throw err;
      });
      current = entry;
      return entry.promise;
    },
    invalidate() { current = null; },
  };
}

async function fetchAccessibleDevices(bridge, sessionId, signal) {
  const query = new URLSearchParams({ sessionId });
  const res = await bridge._hubApiRequest('GET', `/api/devices?${query.toString()}`, null, { timeoutMs: 10_000, signal });
  if (!res?.ok || res.data?.ok !== true) {
    return {
      ok: false,
      httpStatus: res?.httpStatus || 500,
      error: res?.error || res?.data?.error || 'Failed to list devices.',
      devices: [],
    };
  }
  return {
    ok: true,
    httpStatus: res.httpStatus,
    devices: Array.isArray(res.data.devices) ? res.data.devices : [],
    relays: Array.isArray(res.data.relays) ? res.data.relays : [],
  };
}

async function resolveTargetDeviceId(lookup, sessionId, explicitDeviceId = '', preferKind = 'stackchan', listed = null) {
  const cleanId = String(explicitDeviceId || '').trim();
  if (cleanId) return { ok: true, deviceId: cleanId };
  listed ??= await lookup.list();
  if (!listed.ok) return listed;
  const list = listed.devices;
  const bound = list.find((d) => d?.activeSession?.sessionId === sessionId || d?.computeBinding?.sessionId === sessionId);
  if (bound?.deviceId) return { ok: true, deviceId: bound.deviceId };
  const byKind = list.find((d) => d?.online && String(d?.kind || 'stackchan').toLowerCase() === preferKind)
    || list.find((d) => String(d?.kind || 'stackchan').toLowerCase() === preferKind)
    || list.find((d) => d?.online)
    || list[0];
  if (!byKind?.deviceId) return { ok: false, error: 'No accessible physical device found.' };
  return { ok: true, deviceId: byKind.deviceId };
}

async function sendDeviceCommand(bridge, lookup, { sessionId, deviceId = '', action, payload = {}, preferKind = 'stackchan' }) {
  const resolved = await resolveTargetDeviceId(lookup, sessionId, deviceId, preferKind);
  if (!resolved.ok) {
    lookup.invalidate();
    return { ok: false, error: resolved.error || 'Unable to resolve target device.' };
  }
  const mutation = !READ_DEVICE_ACTIONS.has(action);
  if (mutation) lookup.invalidate();
  let res;
  try {
    res = await bridge._hubApiRequest(
      'POST',
      `/api/devices/${encodeURIComponent(resolved.deviceId)}/command`,
      { sessionId, action, payload },
      { timeoutMs: 12_000, signal: lookup.signal },
    );
  } finally {
    if (mutation || !res?.ok || res.data?.ok !== true || !res.data.deviceOnline) lookup.invalidate();
  }
  if (!res?.ok || res.data?.ok !== true) {
    return {
      ok: false,
      deviceId: resolved.deviceId,
      httpStatus: res?.httpStatus || 500,
      ...(res?.data?.code ? { code: res.data.code } : {}),
      error: res?.error || res?.data?.error || `Device command ${action} failed.`,
    };
  }
  return {
    ok: true,
    deviceId: resolved.deviceId,
    deviceOnline: Boolean(res.data.deviceOnline),
    commandId: res.data.command?.commandId || '',
    action,
    payload: res.data.command?.payload || payload,
  };
}

function summarizeWerewolfGame(game) {
  if (!game || typeof game !== 'object') return null;
  const seats = Array.isArray(game.seats) ? game.seats : [];
  const aliveSeats = seats
    .filter((s) => s && s.alive !== false)
    .map((s) => ({ seatNumber: s.seatNumber, name: s.name || `${s.seatNumber}号`, isHuman: s.kind === 'human' }));
  const humanSeat = seats.find((s) => s?.kind === 'human') || null;
  const pub = Array.isArray(game?.channels?.public) ? game.channels.public : [];
  const recentPublicNarration = pub.slice(-6).map((e) => ({
    kind: e.kind || 'public',
    author: e.author || (e.kind === 'moderator' ? '裁判' : ''),
    text: String(e.text || '').slice(0, 240),
  }));
  return {
    gameId: game.gameId || '',
    gameNumber: game.gameNumber ?? null,
    phase: game.phase || '',
    round: game.round ?? 0,
    playMode: game.playMode || 'play',
    winner: game.winner || '',
    isHumanTurn: Boolean(game.isHumanTurn),
    allowedAction: game.allowedActions?.action || '',
    ...(humanSeat ? { humanSeatNumber: humanSeat.seatNumber, humanRole: humanSeat.role || '' } : {}),
    aliveCount: aliveSeats.length,
    aliveSeats,
    recentPublicNarration,
  };
}

function sleepWithAbort(ms, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForDeviceCommandResult(bridge, {
  sessionId,
  deviceId,
  commandId,
  timeoutMs = 18_000,
  pollIntervalMs = 400,
  signal = null,
  lookup,
}) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 18_000);
  const query = new URLSearchParams({ sessionId });
  const url = `/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}?${query.toString()}`;
  let interval = Math.min(80, pollIntervalMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return { ok: false, status: 'aborted', error: 'Capture aborted.' };
    let res;
    try {
      res = await bridge._hubApiRequest('GET', url, null, { timeoutMs: Math.min(8_000, Math.max(1, deadline - Date.now())), signal });
    } finally {
      if (!res?.ok || res.data?.ok !== true || res.data.result?.ok === false) lookup?.invalidate();
    }
    if (signal?.aborted) return { ok: false, status: 'aborted', error: 'Capture aborted.' };
    if (res?.ok && res.data?.ok === true && res.data.status === 'completed') {
      return { ok: true, status: 'completed', result: res.data.result || {} };
    }
    if (res?.httpStatus === 403) return { ok: false, status: 'forbidden', code: res.data?.code, error: res.data?.error || 'Forbidden' };
    await sleepWithAbort(Math.min(interval, deadline - Date.now()), signal);
    interval = Math.min(pollIntervalMs, interval * 2);
  }
  lookup?.invalidate();
  return { ok: false, status: 'timeout', error: 'Timed out waiting for device camera capture result.' };
}

export function buildDeviceSensoryTools(bridge, {
  sessionId,
  member, executionMode, phaseProfile,
  turnId = '',
  memberId = '',
  workspaceDir = '',
  signal = null,
  onTool = null,
  onToolAttachments = null,
  photoWaitTimeoutMs = 18_000,
  photoPollIntervalMs = 400,
  deviceCacheTtlMs,
} = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };
  const lookup = createDeviceLookup(bridge, sid, deviceCacheTtlMs, signal);
  const dispatchDeviceCommand = (client, command) => sendDeviceCommand(client, lookup, command);

  return [
    {
      name: 'list_devices',
      description: 'List physical devices (StackChan robots and cameras) accessible to the current user, including online status, connected hardware, volume, and bound session.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        includeDiagnostics: { type: 'boolean', default: false, description: 'Include detailed diagnostics only when needed.' },
      } },
      async execute({ includeDiagnostics = false } = {}) {
        notify('查询可用物理外设状态…');
        const res = await lookup.list();
        if (!res.ok) return { ok: false, error: res.error };
        return {
          ok: true,
          devices: res.devices.map((d) => ({
            deviceId: d.deviceId,
            displayName: d.displayName,
            kind: d.kind,
            online: d.online,
            hardwareCount: Array.isArray(d.connectedHardware) ? d.connectedHardware.length : 0,
            volume: d.volume,
            activeSessionId: d.activeSession?.sessionId || '',
            ...(d.activeRelay?.displayName ? { activeRelay: d.activeRelay.displayName } : {}),
            ...(Array.isArray(d.relays) && d.relays.length > 0 ? { relayCount: d.relays.length } : {}),
            ...(includeDiagnostics === true && d.diagnostics ? { diagnostics: d.diagnostics } : {}),
          })),
        };
      },
    },
    {
      name: 'device_get_diagnostics',
      description: 'Zero-LLM direct read-only RPC to fetch live diagnostics from a connected StackChan/device gateway (audioFrontend denoising/Silero VAD status, ASR telemetry summary + recent turns, lastError, and sanitized recent gateway logs) without routing through Chief.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deviceId: { type: 'string', description: 'Optional target deviceId (defaults to accessible StackChan).' },
          relayId: { type: 'string', description: 'Optional specific LAN relay deviceId (e.g. stackchan-dell-7400).' },
          sections: { type: 'array', items: { type: 'string', enum: DIAGNOSTIC_SECTIONS }, minItems: 1, description: 'Request only relevant sections; omit for all.' },
          logLimit: { type: 'integer', minimum: 1, maximum: 60, default: 15 },
          asrLimit: { type: 'integer', minimum: 1, maximum: 30, default: 8 },
        },
      },
      async execute({ deviceId = '', relayId = '', sections, logLimit = 15, asrLimit = 8 } = {}) {
        if (sections !== undefined && sections !== 'all' && (!Array.isArray(sections) || !sections.length
          || !sections.every((s) => DIAGNOSTIC_SECTIONS.includes(s)))) {
          return { ok: false, error: 'Invalid diagnostics sections.' };
        }
        notify('直连拉取设备实时诊断、ASR 遥测与近期日志（零 LLM）…');
        const safeLogLimit = Math.max(1, Math.min(60, Math.floor(Number(logLimit) || 15)));
        const safeAsrLimit = Math.max(1, Math.min(30, Math.floor(Number(asrLimit) || 8)));
        const payload = {
          logLimit: safeLogLimit,
          asrLimit: safeAsrLimit,
          ...(Array.isArray(sections) ? { sections: [...new Set(sections)] } : {}),
          ...(relayId ? { relayId: String(relayId).trim() } : {}),
        };
        const dispatched = await dispatchDeviceCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'get_diagnostics',
          payload,
        });
        if (!dispatched.ok) return dispatched;
        if (!dispatched.deviceOnline) {
          return {
            ok: false,
            deviceId: dispatched.deviceId,
            deviceOnline: false,
            error: 'Target device is currently offline.',
          };
        }
        if (!dispatched.commandId) return dispatched;
        const waited = await waitForDeviceCommandResult(bridge, {
          sessionId: sid,
          deviceId: dispatched.deviceId,
          commandId: dispatched.commandId,
          timeoutMs: 10_000,
          pollIntervalMs: 250,
          lookup,
          signal,
        });
        if (!waited.ok) {
          return {
            ok: false,
            deviceId: dispatched.deviceId,
            commandId: dispatched.commandId,
            status: waited.status,
            error: waited.error || 'Timed out waiting for device diagnostics.',
          };
        }
        const cmdRes = waited.result || {};
        if (cmdRes.ok === false) {
          return {
            ok: false,
            deviceId: dispatched.deviceId,
            commandId: dispatched.commandId,
            error: cmdRes.error || 'Device diagnostics command failed.',
          };
        }
        return {
          ok: true,
          deviceId: dispatched.deviceId,
          diagnostics: selectDiagnostics(cmdRes.diagnostics, sections),
          completedAt: cmdRes.completedAt || '',
        };
      },
    },
    buildDevicePhotoTool({
      bridge, sessionId: sid, turnId, memberId, workspaceDir, signal, onToolAttachments,
      photoWaitTimeoutMs, photoPollIntervalMs, notify, dispatchDeviceCommand, waitForDeviceCommandResult,
    }),
    {
      name: 'device_move_head',
      description: 'Move StackChan robot head servos via native MCP self.robot.set_head_angles. Neutral is {yaw: 0, pitch: 0}. Stay within yaw -45..45 for natural interaction (max yaw -128..128 where negative is left, pitch 0..90 where positive is up, speed 100..1000 default 150).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          yaw: { type: 'integer', minimum: -128, maximum: 128, description: 'Horizontal head angle in degrees (-128 left to +128 right, 0 center).' },
          pitch: { type: 'integer', minimum: 0, maximum: 90, description: 'Vertical head angle in degrees (0 level to 90 up).' },
          speed: { type: 'integer', minimum: 100, maximum: 1000, description: 'Movement speed (100-1000, default 150).' },
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        },
      },
      async execute({ yaw, pitch, speed, deviceId = '' } = {}) {
        notify('控制 StackChan 头部转向…');
        const payload = {};
        if (yaw !== undefined) payload.yaw = yaw;
        if (pitch !== undefined) payload.pitch = pitch;
        if (speed !== undefined) payload.speed = speed;
        return dispatchDeviceCommand(bridge, { sessionId: sid, deviceId, action: 'move_head', payload });
      },
    },
    {
      name: 'device_set_led',
      description: 'Set StackChan robot onboard RGB neon LED color (0-168 per channel; off is 0,0,0; red is 168,0,0; green is 0,168,0; blue is 0,0,168).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          red: { type: 'integer', minimum: 0, maximum: 168, description: 'Red intensity (0-168).' },
          green: { type: 'integer', minimum: 0, maximum: 168, description: 'Green intensity (0-168).' },
          blue: { type: 'integer', minimum: 0, maximum: 168, description: 'Blue intensity (0-168).' },
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        },
        required: ['red', 'green', 'blue'],
      },
      async execute({ red, green, blue, deviceId = '' } = {}) {
        notify('调节 StackChan 机身氛围灯…');
        return dispatchDeviceCommand(bridge, { sessionId: sid, deviceId, action: 'set_led', payload: { red, green, blue } });
      },
    },
    {
      name: 'device_set_volume',
      description: 'Set StackChan robot speaker volume (0-100, where 0 is mute).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          volume: { type: 'integer', minimum: 0, maximum: 100, description: 'Target speaker volume percentage (0-100).' },
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        },
        required: ['volume'],
      },
      async execute({ volume, deviceId = '' } = {}) {
        notify(`调节 StackChan 音量为 ${volume}%…`);
        return dispatchDeviceCommand(bridge, { sessionId: sid, deviceId, action: 'set_volume', payload: { volume } });
      },
    },
    {
      name: 'werewolf_start_game',
      description: 'Create a new 9-player Werewolf game on Web Agent Hub and automatically bind StackChan to narrate game progress and accept voice turns. Use when the user asks to start or play Werewolf.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          playMode: { type: 'string', enum: ['play', 'spectate'], description: 'play (default: human joins and speaks/votes by voice) or spectate (all-AI match).' },
          humanSeatNumber: { type: 'integer', minimum: 1, maximum: 9, description: 'Optional seat number 1-9 for the human player when playMode is play.' },
          autoStep: { type: 'boolean', description: 'Automatically advance AI turns while StackChan narrates (default true).' },
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        },
      },
      async execute({ playMode = 'play', humanSeatNumber, autoStep = true, deviceId = '' } = {}) {
        notify('正在开启狼人杀对局并绑定 StackChan 语音播报…');
        const mode = playMode === 'spectate' ? 'spectate' : 'play';
        const createBody = {
          sessionId: sid,
          gameType: 'werewolf',
          playMode: mode,
          ...(mode === 'play' && Number.isInteger(humanSeatNumber) && humanSeatNumber >= 1 && humanSeatNumber <= 9
            ? { humanSeatId: `seat_${humanSeatNumber}` }
            : {}),
        };
        const created = await bridge._hubApiRequest('POST', '/api/games', createBody, { timeoutMs: 15_000 });
        const game = created?.data?.game;
        if (!created?.ok || !game?.gameId) {
          return {
            ok: false,
            httpStatus: created?.httpStatus || 500,
            error: created?.error || created?.data?.error || 'Failed to create Werewolf game.',
          };
        }
        const bound = await dispatchDeviceCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'bind_werewolf',
          payload: {
            gameId: game.gameId,
            autoStep: autoStep !== false,
            seedExisting: false,
          },
        });
        return {
          ok: true,
          game: summarizeWerewolfGame(game),
          deviceBound: Boolean(bound.ok),
          deviceId: bound.deviceId || '',
          deviceOnline: Boolean(bound.deviceOnline),
          ...(bound.ok
            ? { hint: 'StackChan is now bound and narrating the Werewolf game automatically. Keep your confirmation brief and do NOT repeat the moderator narration.' }
            : { bindWarning: bound.error || 'Failed to bind StackChan.' }),
        };
      },
    },
    {
      name: 'werewolf_get_status',
      description: 'Read public progress of a Werewolf game (phase, round, alive seats, whether it is the human turn, and recent public moderator/player narration without spoiling hidden roles).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gameId: { type: 'string', description: 'Optional gameId. Omit to read the Werewolf game currently bound to StackChan.' },
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId used when gameId is omitted.' },
        },
      },
      async execute({ gameId = '', deviceId = '' } = {}) {
        notify('查询狼人杀对局进展…');
        let targetGameId = String(gameId || '').trim();
        if (!targetGameId) {
          const listed = await lookup.list();
          if (listed.ok) {
            const dev = (deviceId ? listed.devices.find((d) => d.deviceId === deviceId) : null)
              || listed.devices.find((d) => d?.werewolf?.active && d?.werewolf?.gameId)
              || null;
            targetGameId = String(dev?.werewolf?.gameId || '').trim();
          }
        }
        if (!targetGameId) {
          const listRes = await bridge._hubApiRequest('GET', `/api/games?gameType=werewolf&sessionId=${encodeURIComponent(sid)}`, null, { timeoutMs: 10_000 });
          const active = Array.isArray(listRes?.data?.games)
            ? listRes.data.games.find((g) => g && g.phase !== 'finished')
            : null;
          targetGameId = String(active?.gameId || '').trim();
        }
        if (!targetGameId) return { ok: false, error: 'No active Werewolf game found.' };
        const res = await bridge._hubApiRequest(
          'GET',
          `/api/games/${encodeURIComponent(targetGameId)}?sessionId=${encodeURIComponent(sid)}`,
          null,
          { timeoutMs: 10_000 },
        );
        if (!res?.ok || !res.data?.game) {
          return { ok: false, httpStatus: res?.httpStatus || 500, error: res?.error || res?.data?.error || 'Failed to read Werewolf game.' };
        }
        return { ok: true, game: summarizeWerewolfGame(res.data.game) };
      },
    },
    {
      name: 'werewolf_stop_game',
      description: 'Stop StackChan Werewolf mode and unbind it from the active Werewolf game narration.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deviceId: { type: 'string', description: 'Optional target StackChan deviceId.' },
        },
      },
      async execute({ deviceId = '' } = {}) {
        notify('退出 StackChan 狼人杀模式…');
        return dispatchDeviceCommand(bridge, { sessionId: sid, deviceId, action: 'unbind_werewolf', payload: {} });
      },
    },
    ...buildGlobalConnectorTools(bridge, { sessionId: sid, turnId, memberId, member, executionMode, phaseProfile, workspaceDir, onToolAttachments, signal, onTool }, lookup),
  ];
}

function unsupportedGatewayCommand(deviceId, action) {
  return {
    ok: false,
    code: 'GATEWAY_COMMAND_UNSUPPORTED',
    error: `目标设备网关暂不支持 ${action} 命令（半部署/版本滞后）`,
    hint: '请等待目标设备网关蓝绿热更新完成，或在设备工作台触发在线升级后重试。',
    deviceId,
    action,
  };
}

async function sendConnectorCommand(bridge, lookup, {
  sessionId,
  deviceId = '',
  action,
  payload = {},
  timeoutMs = 12_000,
  pollIntervalMs = 250,
  signal = null,
  timeoutError = 'Timed out waiting for connector command result.',
}) {
  const listed = await lookup.list();
  if (!listed.ok) return { ok: false, httpStatus: listed.httpStatus, error: listed.error };
  const resolved = await resolveTargetDeviceId(lookup, sessionId, deviceId, 'stackchan', listed);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const target = listed.devices.find((device) => device?.deviceId === resolved.deviceId)
    || listed.relays.find((relay) => relay?.relayId === resolved.deviceId);
  if (!target) {
    return { ok: false, code: 'DEVICE_NOT_ACCESSIBLE', deviceId: resolved.deviceId, error: '目标设备不存在或当前会话无权访问。' };
  }
  const supported = target.supportedCommands;
  if ((action === 'device_show_image' || action.startsWith('phone_') || (Array.isArray(supported) && supported.length > 0))
    && !(Array.isArray(supported) && supported.includes(action))) {
    const gatewayVersion = target.connectorGatewayVersion || target.version;
    return {
      ...unsupportedGatewayCommand(resolved.deviceId, action),
      ...(gatewayVersion ? { gatewayVersion } : {}),
    };
  }
  const dispatched = await sendDeviceCommand(bridge, lookup, { sessionId, deviceId: resolved.deviceId, action, payload });
  if (!dispatched.ok) return dispatched;
  if (!dispatched.deviceOnline) {
    return { ok: false, deviceId: dispatched.deviceId, deviceOnline: false, error: 'Target device is currently offline.' };
  }
  if (!dispatched.commandId) return dispatched;
  const waited = await waitForDeviceCommandResult(bridge, {
    sessionId,
    deviceId: dispatched.deviceId,
    commandId: dispatched.commandId,
    timeoutMs,
    pollIntervalMs,
    lookup,
    signal,
  });
  if (!waited.ok) {
    return {
      ok: false,
      deviceId: dispatched.deviceId,
      commandId: dispatched.commandId,
      status: waited.status,
      ...(waited.code ? { code: waited.code } : {}),
      error: waited.status === 'timeout' ? timeoutError : waited.error || timeoutError,
    };
  }
  const cmdRes = waited.result || {};
  if (cmdRes.ok === false && typeof cmdRes.error === 'string' && /^Unknown command:/i.test(cmdRes.error)) {
    return { ...cmdRes, ...unsupportedGatewayCommand(dispatched.deviceId, action), commandId: dispatched.commandId };
  }
  return {
    ...cmdRes,
    ok: cmdRes.ok !== false,
    deviceId: dispatched.deviceId,
    commandId: dispatched.commandId,
  };
}

export function buildGlobalConnectorTools(bridge, {
  sessionId,
  member, executionMode, phaseProfile,
  turnId = '',
  memberId = '',
  workspaceDir = '',
  onToolAttachments = null,
  signal = null,
  onTool = null,
  commandWaitTimeoutMs = 12_000,
  commandPollIntervalMs = 250,
  deviceCacheTtlMs,
} = {}, sharedLookup) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const lookup = sharedLookup ?? createDeviceLookup(bridge, sid, deviceCacheTtlMs, signal);
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };
  const dispatchAndWaitConnectorCommand = async (client, command) => {
    let result;
    try {
      result = await sendConnectorCommand(client, lookup, command);
      return result;
    } finally {
      if (!result?.ok || !READ_DEVICE_ACTIONS.has(command.action)) lookup.invalidate();
    }
  };
  const runConnector = (action, deviceId, payload, timeoutError) => dispatchAndWaitConnectorCommand(bridge, {
    sessionId: sid, deviceId, action, payload, signal, timeoutError,
    timeoutMs: Math.max(45_000, commandWaitTimeoutMs), pollIntervalMs: commandPollIntervalMs,
  });
  const tvTargetProperties = {
    adbEntityId: { type: 'string', description: 'Optional Home Assistant Android Debug Bridge media_player entity ID.' },
    deviceId: { type: 'string', description: 'Optional target StackChan gateway deviceId.' },
  };

  return [
    buildCloudCostTool(bridge, { sessionId: sid, onTool }),
    buildScreenImageTool((deviceId, payload) => runConnector('device_show_image', deviceId, payload, '等待设备显示图片回执超时。')),
    ...buildPhoneTools(bridge, { sessionId: sid, turnId, memberId, member, executionMode, phaseProfile,
      workspaceDir, signal, onToolAttachments, dispatch: runConnector }),
    {
      name: 'weather_get',
      description: 'Read current weather and 1..5 daily forecasts. Omit city for home weather (local Home Assistant first); specify a city for Open-Meteo. Returns Celsius, km/h and city-level location only, never precise home coordinates.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        city: { type: 'string', maxLength: 60, description: 'Optional city name; omit for home.' },
        days: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
        deviceId: { type: 'string', description: 'Optional target gateway deviceId.' },
      } },
      async execute({ city, days = 3, deviceId = '', ...unused } = {}) {
        if ((city !== undefined && (typeof city !== 'string' || !city.trim())) || !Number.isInteger(days)
          || days < 1 || days > 5 || Object.keys(unused).length) {
          return { ok: false, code: 'INVALID_WEATHER_PARAMS', error: 'Weather requires an optional city and 1..5 days.' };
        }
        notify('查询城市天气与每日预报…');
        return dispatchAndWaitConnectorCommand(bridge, {
          sessionId: sid, deviceId, action: 'weather_get',
          payload: { ...(city !== undefined ? { city: city.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 60) } : {}), days },
          timeoutMs: Math.max(60_000, commandWaitTimeoutMs), pollIntervalMs: commandPollIntervalMs, signal,
          timeoutError: 'Timed out waiting for weather_get result.',
        });
      },
    },
    {
      name: 'tv_capture_screen',
      description: 'Read one cached Android Debug Bridge TV frame into this private session, without controlling the TV. If unavailable or suspected blank, follow the camera hint only with an authorized camera aimed at the TV. Never guess unseen content or claim the frame is live.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        ...tvTargetProperties,
        question: { type: 'string', maxLength: 1000, description: 'Question for optional cloud vision analysis.' },
        analyzeIfNeeded: { type: 'boolean', default: true, description: 'Set false to disable cloud vision fallback.' },
      } },
      async execute({ adbEntityId, deviceId = '', question = '', analyzeIfNeeded = true, ...unused } = {}, execution = {}) {
        if (Object.keys(unused).length || typeof analyzeIfNeeded !== 'boolean' || typeof question !== 'string' || question.length > 1000) {
          return { ok: false, code: 'INVALID_TV_CAPTURE', error: 'Invalid TV capture parameters.' };
        }
        notify('读取 Home Assistant 的电视缓存画面…');
        const result = await runConnector('tv_capture_screen', deviceId, { ...(adbEntityId !== undefined ? { adbEntityId } : {}) });
        if (!result.ok || !result.commandId) return result;
        if (result.sessionId !== sid) {
          return { ok: false, code: 'TV_CAPTURE_SESSION_MISMATCH', error: 'TV image was not returned for this session.' };
        }
        return presentDeviceImages(bridge, result, {
          name: 'tv_capture_screen', turnId, memberId, workspaceDir, signal, onToolAttachments,
          maxFrames: 1, question, analyzeIfNeeded, execution,
        });
      },
    },
    {
      name: 'tv_remote_control',
      description: 'Press a whitelisted TV remote key via Home Assistant ADB or Xiaomi Home. power_on uses one-way ADB wakeup or exits Xiaomi speaker mode; deep standby without network returns an explicit offline error. Speaker mode uses Xiaomi Home only. Never retry an unconfirmed press without checking the TV state.',
      parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
        ...tvTargetProperties,
        action: { type: 'string', enum: TV_REMOTE_ACTIONS },
        repeat: { type: 'integer', minimum: 1, maximum: 5, default: 1, description: 'Repeat only direction or volume keys.' },
      } },
      async execute({ action, repeat = 1, adbEntityId, deviceId = '', ...unused } = {}) {
        if (!TV_REMOTE_ACTIONS.includes(action) || Object.keys(unused).length) {
          return { ok: false, code: 'INVALID_TV_ACTION', error: 'Only whitelisted TV keys are accepted.' };
        }
        if (!Number.isInteger(repeat) || repeat < 1 || repeat > 5 || (repeat !== 1 && !REPEATABLE_TV_ACTIONS.has(action))) {
          return { ok: false, code: 'INVALID_TV_REPEAT', error: 'Repeat requires an integer from 1 to 5 and a repeatable TV key.' };
        }
        notify('发送电视遥控按键…');
        return runConnector('tv_remote_control', deviceId, { action, repeat, ...(adbEntityId !== undefined ? { adbEntityId } : {}) });
      },
    },
    {
      name: 'smart_home_list',
      description: 'List Xiaomi / Home Assistant devices and sensors. For voice, target domain and/or query with a small limit instead of listing the whole home.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          domain: { type: 'string', description: 'Optional Home Assistant domain filter (e.g. light, climate, cover, fan, switch, sensor).' },
          query: { type: 'string', description: 'Optional keyword filter matching device friendly name or entityId.' },
          includeSensors: { type: 'boolean', description: 'Include read-only sensor/weather entities (default true).' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum number of devices to return (default 50, max 100).' },
          deviceId: { type: 'string', description: 'Optional target gateway deviceId.' },
        },
      },
      async execute({ domain = '', query = '', includeSensors, limit, deviceId = '' } = {}) {
        notify('查询 Home Assistant 智能家居设备列表…');
        const cleanDomain = String(domain || '').trim();
        const cleanQuery = String(query || '').trim();
        const payload = {
          ...(cleanDomain ? { domain: cleanDomain } : {}),
          ...(cleanQuery ? { query: cleanQuery } : {}),
          ...(typeof includeSensors === 'boolean' ? { includeSensors } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
        const result = await dispatchAndWaitConnectorCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'smart_home_list',
          payload,
          timeoutMs: commandWaitTimeoutMs,
          pollIntervalMs: commandPollIntervalMs,
          signal,
          timeoutError: 'Timed out waiting for smart_home_list result.',
        });
        if (!result.ok || !Array.isArray(result.devices)) return result;
        return { ...result, devices: result.devices.map((device) => Object.fromEntries(
          Object.entries(device).filter(([key, value]) => value != null && value !== '' && !(key === 'name' && value === device.entityId)),
        )) };
      },
    },
    {
      name: 'smart_home_control',
      description: 'Control a Xiaomi / Home Assistant smart-home device (lights, climate, covers, fans, switches, scenes, etc.) by entityId or friendly name query.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          entityId: { type: 'string', description: 'Exact Home Assistant entity_id (e.g. light.living_room).' },
          query: { type: 'string', description: 'Device friendly name query when entityId is omitted (e.g. 客厅灯).' },
          domain: { type: 'string', description: 'Optional domain hint when resolving query (e.g. light, climate, cover).' },
          action: { type: 'string', description: 'Home Assistant service action (e.g. turn_on, turn_off, toggle, set_temperature, open_cover, close_cover).' },
          params: { type: 'object', description: 'Optional service parameters (e.g. brightnessPct, temperature, hvacMode, position, percentage).' },
          deviceId: { type: 'string', description: 'Optional target gateway deviceId.' },
        },
      },
      async execute({ entityId = '', query = '', domain = '', action = '', params, deviceId = '' } = {}) {
        notify(`控制智能家居设备（${entityId || query || domain} -> ${action}）…`);
        const payload = {
          ...(entityId ? { entityId: String(entityId).trim() } : {}),
          ...(query ? { query: String(query).trim() } : {}),
          ...(domain ? { domain: String(domain).trim() } : {}),
          action: String(action || '').trim(),
          ...(params && typeof params === 'object' && !Array.isArray(params) ? { params } : {}),
        };
        return dispatchAndWaitConnectorCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'smart_home_control',
          payload,
          timeoutMs: commandWaitTimeoutMs,
          pollIntervalMs: commandPollIntervalMs,
          signal,
          timeoutError: 'Timed out waiting for smart_home_control result.',
        });
      },
    },
    {
      name: 'music_control',
      description: 'Play music on StackChan (default) or a Home Assistant TV via DLNA or ADB. Choose output=tv or source=tv when specifying an app or Home Assistant player. A manualStepHint means playback is unconfirmed.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['play', 'pause', 'resume', 'next', 'prev', 'stop', 'status'], description: 'Playback control action.' },
          query: { type: 'string', description: 'Song title / artist search query (or public media URL) when action is play.' },
          output: { type: 'string', enum: ['stackchan', 'tv'], description: 'Playback target. Omit to play on StackChan or control its currently selected output.' },
          source: { type: 'string', enum: ['auto', 'netease', 'ytdlp', 'bilibili', 'youtube', 'tv'], description: 'Auto tries NetEase then yt-dlp. tv selects the native TV search or app.' },
          speakerMode: { type: 'boolean', description: 'Enable or disable Xiaomi Home speaker mode. Use with action=status to change the mode without starting music.' },
          tvApp: { type: 'string', enum: ['xiaomi', 'qqmusic', 'netease_tv', 'kugou'], description: 'Native TV app or Xiaomi global search (requires ADB).' },
          playerEntityId: { type: 'string', description: 'Optional Home Assistant DLNA media_player entity ID.' },
          adbEntityId: { type: 'string', description: 'Optional Home Assistant Android Debug Bridge media_player entity ID.' },
          songId: { type: 'integer', minimum: 1, description: 'Optional Netease Cloud Music numeric song ID.' },
          track: { type: 'string', description: 'Optional local audio track filename/relative path.' },
          url: { type: 'string', description: 'Optional public HTTP(S) audio stream URL.' },
          index: { type: 'integer', minimum: 0, description: 'Optional local playlist index.' },
          seekSec: { type: 'number', minimum: 0, description: 'Optional start offset in seconds.' },
          deviceId: { type: 'string', description: 'Optional target gateway deviceId.' },
        },
      },
      async execute({ action = 'status', query = '', source = '', output, speakerMode, tvApp, playerEntityId, adbEntityId, songId, track = '', url = '', index, seekSec, deviceId = '' } = {}) {
        notify(`控制音乐播放（${action}${query ? `: ${query}` : ''}）…`);
        const payload = {
          action: String(action || 'status').trim().toLowerCase(),
          ...(query ? { query: String(query).trim() } : {}),
          ...(source ? { source: String(source).trim().toLowerCase() } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(speakerMode !== undefined ? { speakerMode } : {}),
          ...(tvApp !== undefined ? { tvApp } : {}),
          ...(playerEntityId !== undefined ? { playerEntityId } : {}),
          ...(adbEntityId !== undefined ? { adbEntityId } : {}),
          ...(songId !== undefined ? { songId } : {}),
          ...(track ? { track: String(track).trim() } : {}),
          ...(url ? { url: String(url).trim() } : {}),
          ...(index !== undefined ? { index } : {}),
          ...(seekSec !== undefined ? { seekSec } : {}),
          ...(deviceId ? { deviceId: String(deviceId).trim() } : {}),
        };
        return dispatchAndWaitConnectorCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'music_control',
          payload,
          timeoutMs: commandWaitTimeoutMs,
          pollIntervalMs: commandPollIntervalMs,
          signal,
          timeoutError: 'Timed out waiting for music_control result.',
        });
      },
    },
    {
      name: 'tv_play_video',
      description: 'Search Xiaomi native video by default or cast a public URL via DLNA. Home Assistant ADB sends remote-control intents; it does not confirm playback. On failure or searchSupported=false, follow manualStepHint and do not retry with other apps.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Video search query or title (e.g. 航拍中国).' },
          url: { type: 'string', description: 'Optional public HTTP(S) video page or direct mp4/m3u8 URL.' },
          app: { type: 'string', enum: ['xiaomi', 'mango', 'bilibili', 'tencent', 'iqiyi', 'youku', 'youtube'], description: 'Specify a non-Xiaomi app only if the user requests that platform.' },
          mode: { type: 'string', enum: ['auto', 'dlna', 'adb'], description: 'Auto prefers DLNA for public URLs. For titles, use native search with no DLNA fallback when an ADB TV is online.' },
          source: { type: 'string', enum: ['auto', 'ytdlp', 'bilibili', 'youtube'], description: 'Optional yt-dlp search source preference.' },
          playerEntityId: { type: 'string', description: 'Optional explicit Home Assistant DLNA media_player entity_id.' },
          adbEntityId: { type: 'string', description: 'Optional explicit Home Assistant Android TV ADB entity_id.' },
          deviceId: { type: 'string', description: 'Optional target gateway deviceId.' },
        },
      },
      async execute({ query = '', url = '', app = '', mode = '', source = '', playerEntityId = '', adbEntityId = '', deviceId = '' } = {}) {
        notify(`电视投屏/播放视频（${app || query || url || 'auto'}）…`);
        const payload = {
          ...(query ? { query: String(query).trim() } : {}),
          ...(url ? { url: String(url).trim() } : {}),
          ...(app ? { app: String(app).trim().toLowerCase() } : {}),
          ...(mode ? { mode: String(mode).trim().toLowerCase() } : {}),
          ...(source ? { source: String(source).trim().toLowerCase() } : {}),
          ...(playerEntityId ? { playerEntityId: String(playerEntityId).trim() } : {}),
          ...(adbEntityId ? { adbEntityId: String(adbEntityId).trim() } : {}),
        };
        return dispatchAndWaitConnectorCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'tv_play_video',
          payload,
          timeoutMs: commandWaitTimeoutMs,
          pollIntervalMs: commandPollIntervalMs,
          signal,
          timeoutError: 'Timed out waiting for tv_play_video result.',
        });
      },
    },
  ];
}
