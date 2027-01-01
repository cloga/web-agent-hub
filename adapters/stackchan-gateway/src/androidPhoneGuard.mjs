import { extractPrivateIpv4 } from './lanPresence.mjs';

export const PHONE_ERRORS = Object.freeze({
  INVALID_TARGET: 'PHONE_INVALID_TARGET',
  INVALID_PACKAGE: 'PHONE_INVALID_PACKAGE',
  ALLOWLIST_REQUIRED: 'PHONE_APP_ALLOWLIST_REQUIRED',
  NOT_ALLOWED: 'PHONE_APP_NOT_ALLOWED',
  SENSITIVE_APP: 'PHONE_SENSITIVE_APP_BLOCKED',
  PASSWORD: 'PHONE_PASSWORD_FIELD_BLOCKED',
  HIGH_RISK: 'PHONE_HIGH_RISK_BLOCKED',
  ADB_UNAVAILABLE: 'PHONE_ADB_UNAVAILABLE',
  ADB_FAILED: 'PHONE_ADB_FAILED',
  ADB_TIMEOUT: 'PHONE_ADB_TIMEOUT',
  OFFLINE: 'PHONE_DEVICE_OFFLINE',
  LOCKED: 'PHONE_LOCKED',
  LOCK_UNKNOWN: 'PHONE_LOCK_STATE_UNKNOWN',
  FOREGROUND_UNKNOWN: 'PHONE_FOREGROUND_UNKNOWN',
  UI_UNAVAILABLE: 'PHONE_UI_UNAVAILABLE',
  SCREEN_CHANGED: 'PHONE_SCREEN_CHANGED',
  STALE_REF: 'PHONE_STALE_REF',
  NO_TARGET: 'PHONE_ELEMENT_UNAVAILABLE',
  OUT_OF_BOUNDS: 'PHONE_OUT_OF_BOUNDS',
  INVALID_ACTION: 'PHONE_INVALID_ACTION',
  UNSUPPORTED_TEXT: 'PHONE_UNSUPPORTED_TEXT',
  SCREEN_TOO_LARGE: 'PHONE_SCREEN_TOO_LARGE',
  INVALID_SCREEN: 'PHONE_INVALID_SCREEN',
  SECURE_SCREEN: 'PHONE_SECURE_SCREEN_BLOCKED',
});

const PACKAGE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+$/;
export const SENSITIVE_APP_DENYLIST = Object.freeze(
  /bank|wallet|pay|finance|cmb|icbc|ccb|abchina|boc|authenticator|keepass|1password|bitwarden|packageinstaller|permissioncontroller|^com\.android\.settings(?:\.|$)|mms|messaging/i,
);

export function validateAndroidTarget(serial) {
  if (typeof serial === 'string' && /^[A-Za-z0-9._:-]{2,64}$/.test(serial) && !serial.startsWith('-')) {
    // Never reinterpret a rejected endpoint (including a bare IP) as a USB identifier.
    if (!serial.includes(':') && !/^[\d.]*\.[\d.]*$|_adb-tls-|^localhost$/i.test(serial)) {
      return { ok: true, transport: 'usb' };
    }
    const match = /^([\d.]+):([1-9]\d{0,4})$/.exec(serial);
    if (match && extractPrivateIpv4(match[1]) === match[1] && Number(match[2]) <= 65535) {
      return { ok: true, transport: 'wireless' };
    }
  }
  return { ok: false, code: PHONE_ERRORS.INVALID_TARGET };
}

function isPackage(value) {
  return typeof value === 'string' && PACKAGE.test(value);
}

export function parseAllowedApps(value = '') {
  const entries = typeof value === 'string' ? value.split(',').map(s => s.trim()).filter(Boolean)
    : value instanceof Set || Array.isArray(value) ? [...value] : null;
  if (!entries?.every(isPackage)) return { ok: false, code: PHONE_ERRORS.INVALID_PACKAGE };
  return { ok: true, allowedApps: new Set(entries) };
}

export function checkAppScope(packageName, allowedApps) {
  if (!allowedApps?.size) return { ok: false, code: PHONE_ERRORS.ALLOWLIST_REQUIRED };
  const app = inspectPackage(packageName);
  if (!app.ok) return app;
  return allowedApps.has(packageName) ? { ok: true } : { ok: false, code: PHONE_ERRORS.NOT_ALLOWED };
}

export function inspectPackage(packageName) {
  if (!isPackage(packageName)) return { ok: false, code: PHONE_ERRORS.INVALID_PACKAGE };
  if (SENSITIVE_APP_DENYLIST.test(packageName)) {
    return { ok: false, code: PHONE_ERRORS.SENSITIVE_APP, packageName };
  }
  return { ok: true };
}

const CONTROL_RISKS = [
  ['password', /密码|口令|验证码|动态码|password|passcode|pin|otp|verification\s*code/i],
  ['payment', /支付|付款|结算|提交订单|下单|转账|发红包|打款|充值|开通会员|订阅|pay\b|payment|buy\s*now|place\s*order|checkout|transfer|subscribe|purchase/i],
  ['send_message', /发送|发出|发表|发布|群发|send\b|post\b|publish/i],
  ['destructive_or_install', /删除|注销|清空|卸载|安装|恢复出厂|确认授权|delete|remove|uninstall|install|clear\s*all|deactivate/i],
];

export function inspectElementRisk(element) {
  const controls = [element, element?.parent].filter(Boolean);
  const labels = controls.flatMap(c => [c.text, c.contentDesc, c.resourceId]).filter(Boolean).flatMap(s => {
    const label = s.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[_-]/g, ' ');
    return [label, label.replace(/([a-z])([A-Z])/g, '$1 $2')];
  });
  for (const [riskCategory, pattern] of CONTROL_RISKS) {
    const password = riskCategory === 'password';
    const match = labels.find(label => pattern.test(label));
    if ((password && controls.some(c => c.password === true)) || match) {
      // Only return a normalized policy keyword, never field contents.
      const matchedLabel = password ? 'password' : match.match(pattern)[0].toLowerCase().replace(/\s+/g, ' ');
      return {
        ok: false, code: password ? PHONE_ERRORS.PASSWORD : PHONE_ERRORS.HIGH_RISK,
        riskCategory, matchedLabel, requiresHumanApproval: true,
      };
    }
  }
  return { ok: true };
}
