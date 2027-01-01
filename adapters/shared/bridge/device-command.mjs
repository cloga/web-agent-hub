import { withAbortSignal } from '../abortable.mjs';

const kinds = {
  mobile_robot: ['drive', 'stop', 'dock', 'set_led', 'set_oled', 'get_diagnostics'],
  camera: ['stream_control', 'privacy_mode', 'get_diagnostics'],
  stackchan: ['move_head', 'set_volume', 'set_led', 'get_diagnostics'],
};
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const channel = integer(0, 168);
const fields = {
  drive: {
    velocity: { type: 'number', minimum: -0.5, maximum: 0.5, description: 'Required m/s. Prefer <=0.25 m/s.' },
    angularVelocity: { type: 'number', minimum: -2, maximum: 2, default: 0, description: 'rad/s' },
    durationMs: { ...integer(50, 5000), default: 500 },
    watchdogTimeoutMs: { ...integer(50, 500), default: 500 },
    minBatteryPct: { ...integer(15, 100), default: 15 },
  },
  stop: {}, dock: {},
  set_led: { red: channel, green: channel, blue: channel, brightness: integer(0, 255) },
  set_oled: { lineNum: { ...integer(0, 3), default: 0 }, text: { type: 'string', maxLength: 24 } },
  move_head: { yaw: integer(-128, 128), pitch: integer(0, 90), speed: integer(100, 1000) },
  set_volume: { volume: integer(0, 100) },
  stream_control: {
    action: { type: 'string', enum: ['start', 'stop', 'status'] },
    fps: integer(1, 15), resolution: { type: 'string', pattern: '^\\d{2,5}x\\d{2,5}$' },
  },
  privacy_mode: { enabled: { type: 'boolean' } },
  get_diagnostics: {},
};
const shortStep = {
  ...fields.drive,
  velocity: { ...fields.drive.velocity, minimum: -0.25, maximum: 0.25 },
  angularVelocity: { ...fields.drive.angularVelocity, minimum: -1.2, maximum: 1.2 },
  durationMs: { ...fields.drive.durationMs, maximum: 1500 },
};
const commandParameters = drive => ({
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: Object.keys(fields) },
    deviceId: { type: 'string', minLength: 1, description: 'Exact accessible ID from list_devices.' },
    kind: { type: 'string', enum: Object.keys(kinds) },
    payload: { type: 'object', additionalProperties: false, properties: Object.assign({}, ...Object.values(fields), drive) },
  },
});

function valid(value, rule) {
  if (rule.type === 'boolean') return typeof value === 'boolean';
  if (rule.enum) return rule.enum.includes(value);
  if (rule.pattern) return typeof value === 'string' && new RegExp(rule.pattern).test(value)
    && value.split('x').every(n => Number(n) >= 10 && Number(n) <= 4096);
  if (rule.type === 'string') return typeof value === 'string' && value.length <= rule.maxLength && !/[\x00-\x1f\x7f]/.test(value);
  return Number.isFinite(value) && value >= rule.minimum && value <= rule.maximum
    && (rule.type !== 'integer' || Number.isInteger(value));
}

const record = obj => obj && typeof obj === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(obj));

function parse(args, parameters, driveRules) {
  if (!record(args) || Object.keys(args).some(k => !Object.hasOwn(parameters.properties, k))) return null;
  const { action, deviceId, kind, payload = {} } = args;
  if (!parameters.properties.action.enum.includes(action) || !record(payload)
    || (kind !== undefined && !parameters.properties.kind.enum.includes(kind))
    || (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim()))) return null;
  const rules = action === 'drive' ? driveRules : fields[action];
  if (Object.entries(payload).some(([k, v]) => !Object.hasOwn(rules, k) || !valid(v, rules[k]))) return null;
  const out = { ...payload };
  if (action === 'drive') {
    if (!Object.hasOwn(out, 'velocity')) return null;
    for (const [key, rule] of Object.entries(rules)) out[key] ??= rule.default;
  }
  if (action === 'set_oled') {
    if (typeof out.text !== 'string') return null;
    out.lineNum ??= 0;
  }
  if ((action === 'move_head' && out.yaw === undefined && out.pitch === undefined)
    || (action === 'set_volume' && out.volume === undefined)
    || (action === 'set_led' && Object.keys(out).length !== (out.brightness === undefined ? 3 : 1))
    || (action === 'privacy_mode' && out.enabled === undefined)
    || (action === 'stream_control' && !out.action)) return null;
  return { action, kind, deviceId: deviceId?.trim(), payload: out };
}

function capabilities(device) {
  if (!Object.hasOwn(kinds, device.kind)) return [];
  return kinds[device.kind].filter(action => [device.supportedCommands, device.capabilities]
    .every(list => !Array.isArray(list) || list.includes(action)));
}

const number = value => Number.isFinite(value) ? value : null;
const bool = value => typeof value === 'boolean' ? value : null;
function telemetry(device) {
  if (device.kind === 'camera') {
    const state = device.telemetry ?? device.health ?? device.diagnostics?.hardwareHealth;
    return { streaming: bool(state?.streaming), privacyMode: bool(state?.privacyMode) };
  }
  if (device.kind !== 'mobile_robot') return null;
  const health = device.hardwareReachable === false ? null : device.diagnostics?.hardwareHealth;
  const battery = number(health?.battery?.level ?? health?.batteryLevel);
  return {
    batteryPct: battery !== null && battery >= 0 && battery <= 100 ? battery : null,
    voltage: number(health?.packVoltageV), tempC: number(health?.tempC), moving: bool(health?.moving),
    imu: health?.imu ? { roll: number(health.imu.roll), pitch: number(health.imu.pitch), yaw: number(health.imu.yaw) } : null,
  };
}

export function buildListDevices(lookup, notify) {
  return {
    name: 'list_devices',
    description: 'List accessible devices, online status, device_command capabilities, compact telemetry and bindings.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      includeDiagnostics: { type: 'boolean', default: false, description: 'Include detailed diagnostics only when needed.' },
    } },
    async execute({ includeDiagnostics = false } = {}) {
      notify('查询可用物理外设状态…');
      const res = await lookup.list();
      if (!res.ok) return { ok: false, error: res.error };
      return {
        ok: true,
        devices: res.devices.map(d => ({
          deviceId: d.deviceId, displayName: d.displayName, kind: d.kind, online: d.online,
          capabilities: capabilities(d), telemetry: telemetry(d),
          hardwareCount: Array.isArray(d.connectedHardware) ? d.connectedHardware.length : 0,
          volume: d.volume, activeSessionId: d.activeSession?.sessionId || '',
          ...(d.activeRelay?.displayName ? { activeRelay: d.activeRelay.displayName } : {}),
          ...(d.relays?.length ? { relayCount: d.relays.length } : {}),
          ...(includeDiagnostics === true && d.diagnostics ? { diagnostics: d.diagnostics } : {}),
        })),
      };
    },
  };
}

function failure(code, error) {
  return { ok: false, code, error, doNotRetry: true };
}

// Do not forward transport errors, URLs, raw telemetry or free-form adapter diagnostics.
function receiptData(result) {
  const source = result.data ?? result.stream ?? result.diagnostics ?? {};
  const data = {};
  for (const key of ['velocity', 'angularVelocity', 'durationMs', 'effectiveDurationMs', 'watchdogTimeoutMs',
    'pwm', 'lineNum', 'batteryPct', 'voltage', 'tempC', 'volume', 'fps', 'clients']) {
    if (Number.isFinite(source[key])) data[key] = source[key];
  }
  for (const key of ['moving', 'reachable', 'stopped', 'streaming', 'privacyMode']) {
    if (typeof source[key] === 'boolean') data[key] = source[key];
  }
  return data;
}

function receiptError(result) {
  if (/battery|电量/i.test(result?.error)) return 'Low battery or telemetry unavailable.';
  if (/after stop/i.test(result?.error)) return 'Drive acknowledgement arrived after stop.';
  if (/privacy/i.test(result?.error)) return 'Camera privacy mode prevented execution.';
  if (/timeout|timed out/i.test(result?.error)) return 'Device timed out.';
  return 'Device reported command failure.';
}

export function buildDeviceCommand(bridge, {
  sessionId, turnId, member, memberId, executionMode, phaseProfile, signal, lookup, dispatch, wait,
}) {
  const owner = member?.role === 'owner' && member.memberId && member.memberId === memberId;
  const conservative = executionMode === 'readonly' || phaseProfile === 'stackchan';
  const driveRules = conservative ? shortStep : fields.drive;
  const parameters = commandParameters(driveRules);
  const uncertain = new Set();
  let motion = new AbortController();

  async function send(deviceId, action, payload, guard) {
    const sourceTurnId = ['drive', 'set_led', 'set_oled'].includes(action) ? turnId : undefined;
    const sent = await dispatch(bridge, { sessionId, sourceTurnId, deviceId, action, payload, signal: guard });
    if (sent.code === 'ROVER_VOICEPRINT_REQUIRED') {
      return failure(sent.code, '本轮未通过 Owner 单人声纹核验，请核对声纹绑定，切勿自动重试。急停无需声纹。');
    }
    if (!sent.ok || !sent.deviceOnline || !sent.commandId) {
      return failure('DEVICE_UNCONFIRMED', sent.httpStatus === 403 ? 'Device command forbidden.'
        : /battery/i.test(sent.error) ? 'Battery unknown or below minimum.' : 'Dispatch not confirmed.');
    }
    const { commandId } = sent;
    const receipt = await wait(bridge, { sessionId, deviceId, commandId, timeoutMs: 10_000, signal: guard, lookup });
    const result = receipt?.result;
    if (!receipt?.ok || result?.commandId !== commandId || (result.action && result.action !== action)) {
      return failure('DEVICE_UNCONFIRMED', receipt?.status === 'timeout' ? 'Device receipt timed out.' : 'No matching device receipt.');
    }
    const data = receiptData(result);
    const effectiveDurationMs = data.effectiveDurationMs ?? data.durationMs ?? null;
    const outcome = result.ok === true ? { ok: true } : failure('DEVICE_FAILED', receiptError(result));
    return { ...outcome, deviceId, commandId, action, data, ...(action === 'drive' ? { effectiveDurationMs } : {}) };
  }

  return {
    name: 'device_command', parameters, turnBound: true,
    description: 'Use list_devices first. Omit ID only for a unique online match. Payload: drive requires velocity; '
      + 'set_led RGB or rover brightness alone; set_oled lineNum 0..3 and text <=24; move_head yaw or pitch; set_volume volume; stream_control action; '
      + 'privacy_mode enabled; otherwise {}. Dock on a rover only stops it. Never repeat unconfirmed motion.'
      + (conservative ? ' Drive limits: ±0.25 m/s, ±1.2 rad/s, 1500 ms. Voice rover writes require a current owner match.' : ''),
    async execute(args) {
      const input = parse(args, parameters, driveRules);
      if (!input) return failure('DEVICE_INVALID_PARAMS', 'Invalid device action or payload.');
      const { action, payload, kind } = input;
      if (action === 'stop') {
        motion.abort();
        motion = new AbortController();
      }
      const drive = action === 'drive';
      const guard = drive ? (signal ? AbortSignal.any([signal, motion.signal]) : motion.signal) : signal;
      lookup.invalidate();
      if (guard?.aborted) return failure('DEVICE_CANCELLED', 'Command cancelled.');
      const listed = await withAbortSignal(() => lookup.list(), guard).catch(() => null);
      if (!listed?.ok) return failure('DEVICE_UNCONFIRMED', guard?.aborted ? 'Command cancelled.' : 'Device lookup failed.');
      const matches = listed.devices.filter(d => d?.online === true && d.deviceId
        && (!input.deviceId || d.deviceId === input.deviceId) && (!kind || d.kind === kind) && capabilities(d).includes(action));
      if (!matches.length) return failure('DEVICE_NOT_FOUND', 'No accessible online device supports this action.');
      if (matches.length !== 1) return {
        ok: false, code: 'DEVICE_AMBIGUOUS', error: 'Choose a deviceId.',
        candidates: matches.map(({ deviceId, displayName, kind }) => ({ deviceId, displayName: displayName || deviceId, kind })),
      };
      const [target] = matches;
      const { deviceId } = target;
      if (!owner && (drive || (['set_led', 'set_oled'].includes(action) && target.kind === 'mobile_robot')
        || action === 'stream_control' || action === 'privacy_mode')) {
        return failure('DEVICE_FORBIDDEN', 'Owner role required.');
      }
      if (payload.brightness !== undefined && target.kind !== 'mobile_robot') {
        return failure('DEVICE_INVALID_PARAMS', 'Brightness is rover-only.');
      }
      if (drive) {
        if (uncertain.has(deviceId)) return failure('DEVICE_LOCKED', 'Motion locked for this turn. Verify with stop/get_diagnostics.');
        const { batteryPct } = telemetry(target);
        if (batteryPct === null || batteryPct < payload.minBatteryPct) {
          return failure('DEVICE_BATTERY', 'Battery unknown or below minimum.');
        }
      }
      if (guard?.aborted) return failure('DEVICE_CANCELLED', 'Command cancelled.');
      const result = await withAbortSignal(() => send(deviceId, action, payload, guard), guard)
        .catch(() => failure('DEVICE_UNCONFIRMED', guard?.aborted ? 'Command cancelled.' : 'Device communication failed.'));
      if (drive && !result.ok) {
        uncertain.add(deviceId);
        result.hint = 'Do not repeat motion this turn. Verify with stop and get_diagnostics.';
      }
      return result;
    },
  };
}
