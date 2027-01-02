'use strict';

const { PHONE_COMMANDS } = require('./devicePhoneSanitizer');

const CORE_DEVICE_COMMANDS = Object.freeze([
  'bind_session',
  'bind_compute',
  'get_diagnostics',
  'trigger_update',
  'set_relay_mode',
]);

const CONNECTOR_DEVICE_COMMANDS = Object.freeze([
  ...PHONE_COMMANDS,
  'smart_home_status',
  'smart_home_list',
  'weather_get',
  'device_show_image',
  'screen_push',
  'smart_home_control',
  'music_control',
  'netease_status',
  'netease_qr_start',
  'netease_qr_check',
  'netease_logout',
  'bilibili_status',
  'bilibili_qr_start',
  'bilibili_qr_check',
  'bilibili_cookie_set',
  'bilibili_logout',
  'music_assistant_status',
  'music_assistant_players',
  'music_assistant_play',
  'music_assistant_control',
  'tv_play_video',
  'tv_capture_screen',
  'tv_remote_control',
]);

const DEVICE_KIND_CAPABILITIES = Object.freeze({
  stackchan: Object.freeze([
    'bind_werewolf',
    'unbind_werewolf',
    'speak',
    'capture_photo',
    'stage_show',
    'stage_control',
    'set_speech_provider',
    'set_volume',
    'move_head',
    'set_led',
    'manage_voiceprints',
    ...CONNECTOR_DEVICE_COMMANDS,
  ]),
  camera: Object.freeze([
    'capture_photo',
    'stream_control',
    'privacy_mode',
    'ptz_control',
  ]),
  mobile_robot: Object.freeze([
    'drive',
    'stop',
    'patrol',
    'dock',
    'capture_photo',
    'set_led',
    'set_oled',
  ]),
});

const ALLOWED_DEVICE_COMMANDS = Object.freeze(Array.from(new Set([
  ...CORE_DEVICE_COMMANDS,
  ...Object.values(DEVICE_KIND_CAPABILITIES).flat(),
])));

const ALLOWED_SPEECH_PROVIDERS = Object.freeze(['auto', 'azure', 'volcengine']);
const ALLOWED_RELAY_MODES = Object.freeze(['auto', 'lan', 'cloud']);
const ALLOWED_REASONING_EFFORTS = Object.freeze(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
const ALLOWED_CONTEXT_TIERS = Object.freeze(['', 'default', 'long_context']);
const ALLOWED_TOOL_POLICIES = Object.freeze(['', 'safe_readonly']);
const ALLOWED_SPEED_PRESETS = Object.freeze(['', 'fast', 'balanced', 'deep']);

const MOBILE_ROBOT_COMMAND_ACTIONS = Object.freeze(['drive', 'patrol', 'stop', 'dock', 'set_oled']);

const AGENT_FIELDS = Object.freeze({
  drive: ['velocity', 'angularVelocity', 'durationMs', 'watchdogTimeoutMs', 'minBatteryPct'],
  stop: [], dock: [],
  set_led: ['red', 'green', 'blue', 'brightness'],
  set_oled: ['lineNum', 'text'],
  move_head: ['yaw', 'pitch', 'speed'],
  set_volume: ['volume'],
  stream_control: ['action', 'fps', 'resolution'],
  privacy_mode: ['enabled'],
  ptz_control: ['move', 'ptzSpeed', 'durationMs'],
  get_diagnostics: ['sections', 'logLimit', 'asrLimit', 'relayId'],
});
const GENERIC_DEVICE_ACTIONS = Object.freeze(Object.keys(AGENT_FIELDS));
const OPT_IN_DEVICE_COMMANDS = Object.freeze(['ptz_control']);
const ROVER_WRITE_ACTIONS = Object.freeze(['drive', 'set_led', 'set_oled']);
const ROVER_ACTIVE_TURN_REQUIRED = Object.freeze({
  ok: false, code: 'ROVER_ACTIVE_TURN_REQUIRED', doNotRetry: true,
  error: '小车操作需要当前会话中唯一且允许操作的活跃轮次。请勿自动重试；仍可急停。',
});

function isActionAdvertised(action, supported) {
  return OPT_IN_DEVICE_COMMANDS.includes(action)
    ? Array.isArray(supported) && supported.includes(action)
    : (!Array.isArray(supported) || supported.includes(action));
}

function genericCapabilities(kind, supported) {
  const normalized = normalizeDeviceKind(kind);
  if (!Object.hasOwn(DEVICE_KIND_CAPABILITIES, normalized)) return [];
  return GENERIC_DEVICE_ACTIONS.filter(action => isCommandAllowedForKind(normalized, action)
    && isActionAdvertised(action, supported));
}

function cameraTelemetry(raw) {
  return {
    streaming: typeof raw?.streaming === 'boolean' ? raw.streaming : null,
    privacyMode: typeof raw?.privacyMode === 'boolean' ? raw.privacyMode : null,
  };
}

// Validate before the legacy controller sanitizer can coerce numbers or strip unknown fields.
function agentPayload(kind, action, payload = {}, conservative = false) {
  if (!Object.hasOwn(AGENT_FIELDS, action) || !payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !AGENT_FIELDS[action].includes(key))) return null;
  if (action === 'drive') {
    if (!Number.isFinite(payload.velocity) || Math.abs(payload.velocity) > 0.5
      || Object.entries(payload).some(([key, value]) => !Number.isFinite(value)
        || (!['velocity', 'angularVelocity'].includes(key) && !Number.isInteger(value))
        || value < DRIVE_BOUNDS[key].min || value > DRIVE_BOUNDS[key].max)
      || (payload.minBatteryPct ?? 15) < 15) return null;
    const drive = { durationMs: 500, watchdogTimeoutMs: 500, angularVelocity: 0, minBatteryPct: 15, ...payload };
    if (conservative && (Math.abs(drive.velocity) > 0.25 || Math.abs(drive.angularVelocity) > 1.2
      || drive.durationMs > 1500)) return null;
    return drive;
  }
  if (action === 'set_led' && payload.brightness !== undefined && kind !== 'mobile_robot') return null;
  if (action === 'set_oled') {
    const lineNum = payload.lineNum === undefined ? 0 : payload.lineNum;
    if (kind !== 'mobile_robot' || !Number.isInteger(lineNum) || lineNum < 0 || lineNum > 3
      || typeof payload.text !== 'string' || payload.text.length > 24 || /[\x00-\x1f\x7f]/.test(payload.text)) return null;
    return { lineNum, text: payload.text };
  }
  if (action === 'ptz_control') {
    if (kind !== 'camera' || !['up', 'down', 'left', 'right', 'stop'].includes(payload.move)) return null;
    if (payload.move === 'stop') return Object.keys(payload).length === 1 ? { move: 'stop' } : null;
    const ptzSpeed = payload.ptzSpeed === undefined ? 0.5 : payload.ptzSpeed;
    const durationMs = payload.durationMs === undefined ? 400 : payload.durationMs;
    if (typeof ptzSpeed !== 'number' || !Number.isFinite(ptzSpeed) || ptzSpeed < 0.1 || ptzSpeed > 1) return null;
    if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 2000) return null;
    return { move: payload.move, ptzSpeed: Math.round(ptzSpeed * 100) / 100, durationMs };
  }
  if (['set_led', 'set_volume', 'move_head'].includes(action) && !Object.values(payload).every(Number.isInteger)) return null;
  return payload;
}

const DRIVE_BOUNDS = Object.freeze({
  velocity: Object.freeze({ min: -1.0, max: 1.0 }),
  durationMs: Object.freeze({ min: 50, max: 5000 }),
  watchdogTimeoutMs: Object.freeze({ min: 50, max: 500 }),
  angularVelocity: Object.freeze({ min: -2.0, max: 2.0 }),
  minBatteryPct: Object.freeze({ min: 15, max: 100, defaultValue: 15 }),
});

const PATROL_BOUNDS = Object.freeze({
  maxVelocity: Object.freeze({ min: 0.05, max: 1.0 }),
  maxDurationMs: Object.freeze({ min: 1000, max: 600000 }),
  watchdogTimeoutMs: Object.freeze({ min: 50, max: 500 }),
  minBatteryPct: Object.freeze({ min: 10, max: 100 }),
});

// Recheck inside the registry CAS loop, against the latest heartbeat.
function checkAgentRoverCommand(action, payload, device, online) {
  if (!online || device.hardwareReachable === false) return 'Rover is offline or unreachable.';
  if (!agentPayload('mobile_robot', action, payload)) return 'Invalid rover command.';
  if (action === 'set_led' || action === 'set_oled') return null;
  const level = device.diagnostics?.hardwareHealth?.battery?.level;
  if (!Number.isFinite(level) || level > 100 || level < (payload.minBatteryPct ?? 15)) return 'Rover battery unknown or below minimum.';
  return null;
}

function normalizeDeviceKind(kind) {
  if (typeof kind !== 'string') return 'stackchan';
  const normalized = kind.trim().toLowerCase();
  return normalized || 'stackchan';
}

function isCommandAllowedForKind(kind, action) {
  if (typeof action !== 'string' || !action) return false;
  if (CORE_DEVICE_COMMANDS.includes(action)) return true;
  const normalizedKind = normalizeDeviceKind(kind);
  const kindCapabilities = DEVICE_KIND_CAPABILITIES[normalizedKind];
  return Array.isArray(kindCapabilities) ? kindCapabilities.includes(action) : false;
}

function parseFiniteBoundNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function readBoundedNumber(src, key, { min, max, integer = false, required = true, defaultValue = undefined }) {
  const hasKey = src && Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined;
  if (!hasKey) {
    if (required) return { ok: false, error: `${key} is required and must be between ${min} and ${max}.` };
    return defaultValue !== undefined ? { ok: true, provided: true, value: defaultValue } : { ok: true, provided: false };
  }
  const num = parseFiniteBoundNumber(src[key]);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { ok: false, error: `${key} must be a finite number between ${min} and ${max}.` };
  }
  const value = integer ? Math.round(num) : Math.round(num * 1000) / 1000;
  return { ok: true, provided: true, value };
}

function sanitizeMobileRobotCommand(action, out = {}, rawPayload = null) {
  const src = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? rawPayload : out;
  if (action === 'stop' || action === 'dock') {
    if (Object.keys(src).length) return { ok: false, error: `${action} takes no parameters.` };
    return { ok: true, payload: {} };
  }
  if (action === 'drive') {
    const velocity = readBoundedNumber(src, 'velocity', DRIVE_BOUNDS.velocity);
    if (!velocity.ok) return velocity;
    const durationMs = readBoundedNumber(src, 'durationMs', { ...DRIVE_BOUNDS.durationMs, integer: true });
    if (!durationMs.ok) return durationMs;
    const watchdog = readBoundedNumber(src, 'watchdogTimeoutMs', { ...DRIVE_BOUNDS.watchdogTimeoutMs, integer: true });
    if (!watchdog.ok) return watchdog;
    const angular = readBoundedNumber(src, 'angularVelocity', { ...DRIVE_BOUNDS.angularVelocity, required: false });
    if (!angular.ok) return angular;
    const minBattery = readBoundedNumber(src, 'minBatteryPct', {
      ...DRIVE_BOUNDS.minBatteryPct,
      integer: true,
      required: false,
    });
    if (!minBattery.ok) return minBattery;
    out.velocity = velocity.value;
    out.durationMs = durationMs.value;
    out.watchdogTimeoutMs = watchdog.value;
    if (angular.provided) out.angularVelocity = angular.value;
    out.minBatteryPct = minBattery.value;
    return { ok: true, payload: out };
  }
  if (action === 'patrol') {
    const maxVelocity = readBoundedNumber(src, 'maxVelocity', PATROL_BOUNDS.maxVelocity);
    if (!maxVelocity.ok) return maxVelocity;
    const maxDurationMs = readBoundedNumber(src, 'maxDurationMs', { ...PATROL_BOUNDS.maxDurationMs, integer: true });
    if (!maxDurationMs.ok) return maxDurationMs;
    const watchdog = readBoundedNumber(src, 'watchdogTimeoutMs', { ...PATROL_BOUNDS.watchdogTimeoutMs, integer: true });
    if (!watchdog.ok) return watchdog;
    const minBattery = readBoundedNumber(src, 'minBatteryPct', { ...PATROL_BOUNDS.minBatteryPct, integer: true });
    if (!minBattery.ok) return minBattery;
    out.maxVelocity = maxVelocity.value;
    out.maxDurationMs = maxDurationMs.value;
    out.watchdogTimeoutMs = watchdog.value;
    out.minBatteryPct = minBattery.value;
    return { ok: true, payload: out };
  }
  if (action === 'set_oled') {
    if (Object.keys(src).some(key => !['lineNum', 'text'].includes(key))
      || (src.lineNum !== undefined && !Number.isInteger(src.lineNum))) {
      return { ok: false, error: 'set_oled requires only an integer lineNum and text.' };
    }
    const lineNum = readBoundedNumber(src, 'lineNum', { min: 0, max: 3, integer: true, required: false, defaultValue: 0 });
    if (!lineNum.ok) return lineNum;
    if (typeof src.text !== 'string') {
      return { ok: false, error: 'text must be a string (0..24 characters).' };
    }
    const cleanText = src.text.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (cleanText.length > 24) {
      return { ok: false, error: 'text must be at most 24 characters.' };
    }
    return { ok: true, payload: { lineNum: lineNum.value, text: cleanText } };
  }
  return { ok: false, error: `Unsupported mobile_robot command: ${action}.` };
}

module.exports = {
  GENERIC_DEVICE_ACTIONS, OPT_IN_DEVICE_COMMANDS, isActionAdvertised, genericCapabilities, agentPayload, cameraTelemetry,
  ROVER_WRITE_ACTIONS, ROVER_ACTIVE_TURN_REQUIRED,
  CORE_DEVICE_COMMANDS,
  CONNECTOR_DEVICE_COMMANDS,
  DEVICE_KIND_CAPABILITIES,
  ALLOWED_DEVICE_COMMANDS,
  ALLOWED_SPEECH_PROVIDERS,
  ALLOWED_RELAY_MODES,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_CONTEXT_TIERS,
  ALLOWED_TOOL_POLICIES,
  ALLOWED_SPEED_PRESETS,
  MOBILE_ROBOT_COMMAND_ACTIONS,
  normalizeDeviceKind,
  isCommandAllowedForKind,
  checkAgentRoverCommand,
  sanitizeMobileRobotCommand,
};
