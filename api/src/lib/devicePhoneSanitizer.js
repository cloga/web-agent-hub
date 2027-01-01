'use strict';

const { isIPv4 } = require('node:net');

const PHONE_COMMANDS = Object.freeze(['phone_status', 'phone_snapshot', 'phone_screenshot', 'phone_action']);
const ACTION_FIELDS = new Map([
  ['launch_app', ['packageName']], ['tap', ['ref', 'x', 'y']], ['type_text', ['ref', 'text']],
  ['swipe', ['direction']], ['press_key', ['key']],
]);
const KEYS = ['home', 'back', 'recents', 'enter', 'volume_up', 'volume_down', 'media_play_pause'];
const validRef = ref => typeof ref === 'string' && /^@e[1-9]\d{0,2}$/.test(ref) && Number(ref.slice(2)) <= 120;
const coordinate = n => Number.isInteger(n) && n >= 0 && n < 32768;
const validSession = id => typeof id === 'string' && /^[\w-][\w.-]{0,63}$/.test(id);
const validPackage = pkg => typeof pkg === 'string' && pkg.length <= 255 && /^[a-zA-Z]\w*(?:\.\w+)+$/.test(pkg);

function validSerial(value) {
  if (typeof value !== 'string' || !/^(?!-)[\w.:-]{2,64}$/.test(value)) return false;
  if (!value.includes(':')) return !/^[\d.]*\.[\d.]*$|_adb-tls-|^localhost$/i.test(value);
  const target = /^([\d.]+):([1-9]\d{0,4})$/.exec(value);
  if (!target || !isIPv4(target[1]) || Number(target[2]) > 65535) return false;
  const [a, b] = target[1].split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function validAction({ action, packageName, ref, x, y, text, direction, key }) {
  switch (action) {
    case 'launch_app': return validPackage(packageName);
    case 'tap': return ref === undefined ? coordinate(x) && coordinate(y) : validRef(ref) && x === undefined && y === undefined;
    case 'type_text': return (ref === undefined || validRef(ref)) && typeof text === 'string' && /^(?!-)[a-zA-Z0-9 ._@-]{1,200}$/.test(text);
    case 'swipe': return ['up', 'down', 'left', 'right'].includes(direction);
    case 'press_key': return KEYS.includes(key);
    default: return false;
  }
}

function phonePayload(name, raw) {
  const bad = { ok: false, error: `Invalid ${name} parameters.` };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.serial !== undefined && !validSerial(raw.serial))) return bad;
  const fields = ['serial'];
  if (name === 'phone_action') {
    if (!validAction(raw)) return bad;
    fields.push('action', ...ACTION_FIELDS.get(raw.action));
  } else if (name === 'phone_snapshot') {
    const n = raw.maxElements;
    if (n !== undefined && (!Number.isInteger(n) || n < 10 || n > 120)) return bad;
    fields.push('maxElements');
  } else if (name === 'phone_screenshot') {
    if (!validSession(raw.sessionId)) return bad;
    fields.push('sessionId');
  }
  if (Object.keys(raw).some(key => !fields.includes(key))) return bad;
  return { ok: true, payload: { ...raw } };
}

function phoneDiagnostics(raw) {
  if (typeof raw?.adbAvailable !== 'boolean') return null;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return { adbAvailable: raw.adbAvailable, deviceCount: count(raw.deviceCount), allowedAppsCount: count(raw.allowedAppsCount) };
}

function phoneResult(name, raw) {
  const out = { ok: raw.ok === true };
  if (typeof raw.code === 'string' && /^PHONE_[A-Z_]{1,48}$/.test(raw.code)) out.code = raw.code;
  if (name === 'phone_action' && raw.sent === true) out.sent = true;
  if (name === 'phone_status') Object.assign(out, phoneDiagnostics(raw), { ready: raw.ready === true });
  if (name === 'phone_screenshot' && validSession(raw.sessionId)) out.sessionId = raw.sessionId;
  if (!out.ok) return { ...out, code: out.code || 'PHONE_COMMAND_FAILED' };
  if (name === 'phone_snapshot' || name === 'phone_action') {
    if (name === 'phone_snapshot' && validPackage(raw.packageName)) out.packageName = raw.packageName;
    for (const field of name === 'phone_snapshot' ? ['tree', 'diff'] : ['diff']) {
      if (typeof raw[field] !== 'string') continue;
      const lines = raw[field].split('\n', 121);
      if (lines.length > 120 || lines.some(line => line.length > 256)) out.truncated = true;
      out[field] = lines.slice(0, 120).map(line => line.slice(0, 256).replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/^((?:[+~-] )?@e\d+ input) .+$/, '$1 [redacted]')).join('\n');
    }
    if (raw.truncated === true) out.truncated = true;
  }
  return out;
}

module.exports = { PHONE_COMMANDS, phonePayload, phoneDiagnostics, phoneResult };
