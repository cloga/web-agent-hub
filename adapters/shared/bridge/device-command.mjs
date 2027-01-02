import timers from 'node:timers/promises';
import { withAbortSignal } from '../abortable.mjs';

const MAX_STEPS = 4;
const MAX_PLAN_MS = 6000;
const SETTLE_MS = 100;
const directions = {
  forward: { velocity: 0.22, angularVelocity: 0 },
  backward: { velocity: -0.22, angularVelocity: 0 },
  left: { velocity: 0, angularVelocity: 1 },
  right: { velocity: 0, angularVelocity: -1 },
};
const kinds = {
  mobile_robot: ['drive', 'stop', 'dock', 'set_led', 'set_oled', 'get_diagnostics'],
  camera: ['stream_control', 'privacy_mode', 'ptz_control', 'get_diagnostics'],
  stackchan: ['move_head', 'set_volume', 'set_led', 'get_diagnostics'],
};
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const channel = integer(0, 168);
const fields = {
  drive: {
    direction: { type: 'string', enum: Object.keys(directions), description: 'Preset; explicit speeds override it.' },
    velocity: { type: 'number', minimum: -0.5, maximum: 0.5, description: 'm/s. Required without direction or steps. Prefer <=0.25.' },
    angularVelocity: { type: 'number', minimum: -2, maximum: 2, default: 0, description: 'rad/s: positive = left, negative = right.' },
    durationMs: { ...integer(50, 5000), default: 1000 },
    watchdogTimeoutMs: { ...integer(50, 500), default: 500, description: 'Per-slice watchdog; omit even for 1000–1500 ms drives.' },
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
  ptz_control: {
    move: { type: 'string', enum: ['up', 'down', 'left', 'right', 'stop'], description: 'Camera PTZ gimbal direction or stop.' },
    ptzSpeed: { type: 'number', minimum: 0.1, maximum: 1, default: 0.5, description: 'Camera PTZ speed 0.1..1.0.' },
    durationMs: { ...integer(100, 2000), default: 400 },
  },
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
    payload: { type: 'object', additionalProperties: false, properties: Object.assign({}, ...Object.values(fields), drive, {
      steps: {
        type: 'array', minItems: 1, maxItems: MAX_STEPS,
        description: `Sequential drive, ${MAX_PLAN_MS} ms total maximum. No top-level direction or speeds.`,
        items: { type: 'object', additionalProperties: false, properties: drive },
      },
    }) },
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
const validFields = (obj, rules) => Object.entries(obj).every(([k, v]) => Object.hasOwn(rules, k) && valid(v, rules[k]));

function normalizeDrive(step, rules, defaults = {}) {
  if (!record(step) || !validFields(step, rules) || (!Object.hasOwn(step, 'velocity') && !Object.hasOwn(step, 'direction'))) return null;
  const { direction, ...numeric } = step;
  const out = { ...defaults, ...directions[direction], ...numeric };
  for (const key of ['angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct']) out[key] ??= rules[key].default;
  return out;
}

function parse(args, parameters, driveRules) {
  if (!record(args) || Object.keys(args).some(k => !Object.hasOwn(parameters.properties, k))) return null;
  const { action, deviceId, kind, payload = {} } = args;
  if (!parameters.properties.action.enum.includes(action) || !record(payload)
    || (kind !== undefined && !parameters.properties.kind.enum.includes(kind))
    || (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim()))) return null;
  const input = { action, kind, deviceId: deviceId?.trim() };
  if (action === 'drive') {
    if (!Object.hasOwn(payload, 'steps')) {
      const drive = normalizeDrive(payload, driveRules);
      return drive && { ...input, payload: drive };
    }
    const { steps, ...defaults } = payload;
    if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS
      || ['direction', 'velocity', 'angularVelocity'].some(k => Object.hasOwn(defaults, k))
      || !validFields(defaults, driveRules)) return null;
    const plan = Array.from(steps, step => normalizeDrive(step, driveRules, defaults));
    if (plan.includes(null) || plan.reduce((ms, step) => ms + step.durationMs, 0) > MAX_PLAN_MS) return null;
    return { ...input, steps: plan };
  }
  if (!validFields(payload, fields[action])) return null;
  const out = { ...payload };
  if (action === 'set_oled') {
    if (typeof out.text !== 'string') return null;
    out.lineNum ??= 0;
  }
  if (action === 'ptz_control') {
    if (!out.move) return null;
    if (out.move === 'stop') {
      if (out.ptzSpeed !== undefined || out.durationMs !== undefined) return null;
    } else {
      out.ptzSpeed = out.ptzSpeed === undefined ? 0.5 : Math.round(out.ptzSpeed * 100) / 100;
      out.durationMs ??= 400;
    }
  }
  if ((action === 'move_head' && out.yaw === undefined && out.pitch === undefined)
    || (action === 'set_volume' && out.volume === undefined)
    || (action === 'set_led' && Object.keys(out).length !== (out.brightness === undefined ? 3 : 1))
    || (action === 'privacy_mode' && out.enabled === undefined)
    || (action === 'stream_control' && !out.action)) return null;
  return { ...input, payload: out };
}

const optInActions = new Set(['ptz_control']);

function capabilities(device) {
  if (!Object.hasOwn(kinds, device.kind)) return [];
  const lists = [device.supportedCommands, device.capabilities].filter(Array.isArray);
  return kinds[device.kind].filter(action => (optInActions.has(action)
    ? lists.length > 0 && lists.every(list => list.includes(action))
    : lists.every(list => list.includes(action))));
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
    'pwm', 'lineNum', 'batteryPct', 'voltage', 'tempC', 'volume', 'fps', 'clients', 'ptzSpeed']) {
    if (Number.isFinite(source[key])) data[key] = source[key];
  }
  if (['up', 'down', 'left', 'right', 'stop'].includes(source.move)) data.move = source.move;
  for (const key of ['measuredYawDeltaDeg', 'estimatedDistanceCm', 'actualDurationMs']) {
    const value = source[key] ?? source.lastMotion?.[key];
    if (Number.isFinite(value)) data[key] = value;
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
  if (/ptz|onvif/i.test(result?.error)) return 'Camera PTZ gimbal command failed.';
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
    if (sent.code === 'ROVER_ACTIVE_TURN_REQUIRED') {
      return failure(sent.code, '小车操作需要当前会话中唯一且允许操作的活跃轮次。请勿自动重试；仍可急停。');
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

  function lockMotion(deviceId, result) {
    uncertain.add(deviceId);
    return { ...result, hint: 'Do not repeat motion this turn. Verify with stop and get_diagnostics.' };
  }

  async function executeOne({ action, payload, kind, deviceId: requestedId }, guard) {
    lookup.invalidate();
    if (guard?.aborted) return failure('DEVICE_CANCELLED', 'Command cancelled.');
    const listed = await withAbortSignal(() => lookup.list(), guard).catch(() => null);
    if (!listed?.ok) return failure('DEVICE_UNCONFIRMED', guard?.aborted ? 'Command cancelled.' : 'Device lookup failed.');
    const matches = listed.devices.filter(d => d?.online === true && d.deviceId
      && (!requestedId || d.deviceId === requestedId) && (!kind || d.kind === kind) && capabilities(d).includes(action));
    if (!matches.length) return failure('DEVICE_NOT_FOUND', 'No accessible online device supports this action.');
    if (matches.length !== 1) return {
      ok: false, code: 'DEVICE_AMBIGUOUS', error: 'Choose a deviceId.',
      candidates: matches.map(({ deviceId, displayName, kind }) => ({ deviceId, displayName: displayName || deviceId, kind })),
    };
    const [target] = matches;
    const { deviceId } = target;
    if (!owner && (action === 'stream_control' || action === 'privacy_mode')) {
      return failure('DEVICE_FORBIDDEN', 'Owner role required.');
    }
    if (payload.brightness !== undefined && target.kind !== 'mobile_robot') {
      return failure('DEVICE_INVALID_PARAMS', 'Brightness is rover-only.');
    }
    if (action === 'drive') {
      if (uncertain.has(deviceId)) return failure('DEVICE_LOCKED', 'Motion locked for this turn. Verify with stop/get_diagnostics.');
      const { batteryPct } = telemetry(target);
      if (batteryPct === null || batteryPct < payload.minBatteryPct) {
        return failure('DEVICE_BATTERY', 'Battery unknown or below minimum.');
      }
    }
    if (guard?.aborted) return failure('DEVICE_CANCELLED', 'Command cancelled.');
    const result = await withAbortSignal(() => send(deviceId, action, payload, guard), guard)
      .catch(() => failure('DEVICE_UNCONFIRMED', guard?.aborted ? 'Command cancelled.' : 'Device communication failed.'));
    return action === 'drive' && !result.ok ? lockMotion(deviceId, result) : result;
  }

  return {
    name: 'device_command', parameters, turnBound: true,
    description: 'Use list_devices first. Omit ID only for a unique online match. Drive: direction (forward/backward/left/right), '
      + 'velocity (+angularVelocity left, − right), or 1..4 sequential steps. Default 1000 ms; omit watchdogTimeoutMs '
      + '(per-slice 50..500 ms, default 500) even for 1000–1500 ms. '
      + 'set_led RGB or rover brightness alone; set_oled lineNum 0..3 and text <=24; move_head yaw or pitch; set_volume volume; stream_control action; '
      + 'privacy_mode enabled; ptz_control move (up/down/left/right/stop, optional ptzSpeed 0.1..1, durationMs 100..2000); otherwise {}. Dock on a rover only stops it. Never repeat unconfirmed motion.'
      + (conservative ? ' Drive limits: ±0.25 m/s, ±1.2 rad/s, 1500 ms.' : ''),
    async execute(args) {
      const input = parse(args, parameters, driveRules);
      if (!input) return failure('DEVICE_INVALID_PARAMS', 'Invalid device action or payload.');
      const { action, steps } = input;
      if (action === 'stop' || action === 'dock') {
        motion.abort();
        motion = new AbortController();
      }
      if (action !== 'drive') return executeOne(input, signal);
      const guard = signal ? AbortSignal.any([signal, motion.signal]) : motion.signal;
      if (!steps) return executeOne(input, guard);

      const receipts = [];
      let deviceId = input.deviceId;
      for (const [i, payload] of steps.entries()) {
        const result = await executeOne({ ...input, deviceId, payload }, guard);
        if (!result.ok) {
          const failed = i ? lockMotion(deviceId, result) : result;
          return { ...failed, failedStep: i + 1, steps: receipts };
        }
        deviceId = result.deviceId;
        receipts.push(result);
        if (i === steps.length - 1) break;
        // A chassis ACK confirms dispatch, not the end of movement.
        const ms = valid(result.effectiveDurationMs, driveRules.durationMs) ? result.effectiveDurationMs : payload.durationMs;
        try {
          await timers.setTimeout(ms + SETTLE_MS, undefined, { signal: guard });
        } catch (err) {
          if (!guard.aborted) throw err;
          return lockMotion(deviceId, { ...failure('DEVICE_CANCELLED', 'Command cancelled.'), steps: receipts });
        }
      }
      return { ok: true, action, deviceId, steps: receipts };
    },
  };
}
