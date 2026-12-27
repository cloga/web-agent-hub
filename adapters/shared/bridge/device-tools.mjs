export const DEVICE_SENSORY_TOOL_NAMES = Object.freeze([
  'list_devices',
  'device_take_photo',
  'device_move_head',
  'device_set_led',
  'device_set_volume',
]);

async function fetchAccessibleDevices(bridge, sessionId) {
  const query = new URLSearchParams({ sessionId });
  const res = await bridge._hubApiRequest('GET', `/api/devices?${query.toString()}`, null, { timeoutMs: 10_000 });
  if (!res?.ok || res.data?.ok !== true) {
    return {
      ok: false,
      httpStatus: res?.httpStatus || 500,
      error: res?.error || res?.data?.error || 'Failed to list devices.',
      devices: [],
    };
  }
  return { ok: true, httpStatus: res.httpStatus, devices: Array.isArray(res.data.devices) ? res.data.devices : [] };
}

async function resolveTargetDeviceId(bridge, sessionId, explicitDeviceId = '', preferKind = 'stackchan') {
  const cleanId = String(explicitDeviceId || '').trim();
  if (cleanId) return { ok: true, deviceId: cleanId };
  const listed = await fetchAccessibleDevices(bridge, sessionId);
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

async function dispatchDeviceCommand(bridge, { sessionId, deviceId = '', action, payload = {}, preferKind = 'stackchan' }) {
  const resolved = await resolveTargetDeviceId(bridge, sessionId, deviceId, preferKind);
  if (!resolved.ok) return { ok: false, error: resolved.error || 'Unable to resolve target device.' };
  const res = await bridge._hubApiRequest(
    'POST',
    `/api/devices/${encodeURIComponent(resolved.deviceId)}/command`,
    { sessionId, action, payload },
    { timeoutMs: 12_000 },
  );
  if (!res?.ok || res.data?.ok !== true) {
    return {
      ok: false,
      deviceId: resolved.deviceId,
      httpStatus: res?.httpStatus || 500,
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

export function buildDeviceSensoryTools(bridge, { sessionId, onTool = null } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };

  return [
    {
      name: 'list_devices',
      description: 'List physical devices (StackChan robots and cameras) accessible to the current user, including online status, connected hardware, volume, and bound session.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      async execute() {
        notify('查询可用物理外设状态…');
        const res = await fetchAccessibleDevices(bridge, sid);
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
          })),
        };
      },
    },
    {
      name: 'device_take_photo',
      description: 'Trigger a connected StackChan robot or camera device to capture a fresh real-time photo and upload it as an image attachment to the current chat session (does not start a new turn).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deviceId: { type: 'string', description: 'Optional target deviceId. Omit to auto-select the StackChan or camera bound to this session.' },
          question: { type: 'string', description: 'Optional short visual caption/question forwarded only to the camera firmware.' },
        },
      },
      async execute({ deviceId = '', question = '' } = {}) {
        notify('触发外设摄像头拍照…');
        return dispatchDeviceCommand(bridge, {
          sessionId: sid,
          deviceId,
          action: 'capture_photo',
          payload: { sessionId: sid, uploadToHub: true, ...(question ? { question: String(question).slice(0, 120) } : {}) },
        });
      },
    },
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
  ];
}
