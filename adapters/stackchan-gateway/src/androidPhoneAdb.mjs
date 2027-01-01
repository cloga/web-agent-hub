import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { inflate } from 'node:zlib';
import {
  checkAppScope, inspectPackage, parseAllowedApps, PHONE_ERRORS as E, validateAndroidTarget,
} from './androidPhoneGuard.mjs';
import {
  diffUiSnapshots, elementsAtPoint, findElementAtPoint, findElementByRef, parseUiTree,
} from './androidPhoneUiTree.mjs';

export { PHONE_ERRORS } from './androidPhoneGuard.mjs';

const MAX_SCREEN = 8 * 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const inflateAsync = promisify(inflate);
const KEYS = new Map(Object.entries({
  home: '3', back: '4', recents: '187', enter: '66', volume_up: '24', volume_down: '25', media_play_pause: '85',
}));
const queues = new Map();

class PhoneError extends Error {
  constructor(result) {
    super(result.code);
    this.result = result;
  }
}

function fail(code) {
  throw new PhoneError({ ok: false, code });
}

function requireOk(result) {
  if (!result.ok) throw new PhoneError(result);
}

async function serialized(serial, operation) {
  const previous = queues.get(serial);
  let release;
  const current = new Promise(resolve => { release = resolve; });
  queues.set(serial, current);
  try {
    await previous;
    return await operation();
  } finally {
    release();
    if (queues.get(serial) === current) queues.delete(serial);
  }
}

function checkUnlocked(policy) {
  const lock = /\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard|showing)=true\b/;
  if (lock.test(policy) || /\b(?:inputRestricted|dreaming)=true\b|\bscreenState=SCREEN_STATE_(?:OFF|TURNING_\w+)/.test(policy)) {
    fail(E.LOCKED);
  }
  if (!/\b(?:mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard)=false\b/.test(policy) &&
      !/KeyguardServiceDelegate\s+showing=false\b/.test(policy)) fail(E.LOCK_UNKNOWN);
}

function foregroundPackage(display) {
  const lines = display.split(/\r?\n/).filter(line => /^\s*mCurrentFocus=/.test(line));
  const pkg = lines.length === 1 && /mCurrentFocus=Window\{[^\n{}]+?\s+([\w.]+)\//.exec(lines[0])?.[1];
  if (!pkg) fail(E.FOREGROUND_UNKNOWN);
  requireOk(inspectPackage(pkg));
  return pkg;
}

function screenSize(output, rotation) {
  const size = /Override size: (\d+)x(\d+)/.exec(output) ?? /Physical size: (\d+)x(\d+)/.exec(output);
  if (!size) fail(E.UI_UNAVAILABLE);
  const [width, height] = size.slice(1).map(Number);
  if (![width, height].every(n => n > 0 && n <= 32768)) fail(E.UI_UNAVAILABLE);
  return rotation % 2 ? { width: height, height: width } : { width, height };
}

function checkPoint({ width, height }, x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    fail(E.OUT_OF_BOUNDS);
  }
}

function checkControl(element) {
  if (!element) fail(E.NO_TARGET);
  requireOk(element.risk);
  if ((element.clickable || element.focused) && element.childRisk) requireOk(element.childRisk);
  if (!element.enabled) fail(E.NO_TARGET);
}

function resolveRef(previous, current, ref) {
  const before = findElementByRef(previous, ref);
  const now = findElementByRef(current, ref);
  if (!before || !now || before.identity !== now.identity || before.text !== now.text ||
      before.contentDesc !== now.contentDesc || before.bounds.cx !== now.bounds.cx || before.bounds.cy !== now.bounds.cy) {
    fail(E.STALE_REF);
  }
  checkControl(now);
  return now;
}

function tapArgs(request, current, previous, size) {
  let { x, y } = request;
  if (request.ref !== undefined) {
    if (x !== undefined || y !== undefined) fail(E.INVALID_ACTION);
    const { bounds } = resolveRef(previous, current, request.ref);
    x = bounds.cx;
    y = bounds.cy;
  }
  checkPoint(size, x, y);
  checkControl(findElementAtPoint(current, x, y));
  // A small innocuous label must not mask a larger sensitive button underneath it.
  for (const hit of elementsAtPoint(current, x, y)) checkControl(hit);
  return ['input', 'tap', String(x), String(y)];
}

function swipeArgs(request, current, size) {
  const { direction } = request;
  let { x1, y1, x2, y2 } = request;
  if (direction !== undefined) {
    if ([x1, y1, x2, y2].some(v => v !== undefined) || !['up', 'down', 'left', 'right'].includes(direction)) {
      fail(E.INVALID_ACTION);
    }
    const { width, height } = size;
    const vertical = direction === 'up' || direction === 'down';
    const start = direction === 'up' || direction === 'left' ? 0.75 : 0.25;
    x1 = Math.floor(width * (vertical ? 0.5 : start));
    x2 = Math.floor(width * (vertical ? 0.5 : 1 - start));
    y1 = Math.floor(height * (vertical ? start : 0.5));
    y2 = Math.floor(height * (vertical ? 1 - start : 0.5));
  }
  checkPoint(size, x1, y1);
  checkPoint(size, x2, y2);
  if (Math.hypot(x2 - x1, y2 - y1) < 16) fail(E.INVALID_ACTION);
  for (const hit of [...elementsAtPoint(current, x1, y1), ...elementsAtPoint(current, x2, y2)]) checkControl(hit);
  return ['input', 'swipe', ...[x1, y1, x2, y2].map(String), '300'];
}

function focusedControl(current) {
  const focused = current.nodes.filter(node => node.visible && node.focused);
  if (focused.length !== 1) fail(E.NO_TARGET);
  checkControl(focused[0]);
  return focused[0];
}

function textArgs({ ref, text }, current, previous) {
  const focused = focusedControl(current);
  if (!focused.editable || (ref !== undefined && resolveRef(previous, current, ref) !== focused)) fail(E.NO_TARGET);
  // adb shell joins arguments on the device. Accept only literal safe characters and encode spaces ourselves.
  if (typeof text !== 'string' || !/^(?!-)[A-Za-z0-9 ._@-]{1,256}$/.test(text)) {
    throw new PhoneError({
      ok: false, code: E.UNSUPPORTED_TEXT,
      hint: 'Use simple ASCII text. Enter Chinese or other IME text locally; ADB Keyboard is not supported.',
    });
  }
  return ['input', 'text', text.replaceAll(' ', '%s')];
}

async function checkScreenshot(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) fail(E.INVALID_SCREEN);
  if (buffer.length > MAX_SCREEN) fail(E.SCREEN_TOO_LARGE);
  if (buffer.every(byte => byte === 0)) fail(E.SECURE_SCREEN);
  if (buffer.length < 45 || !buffer.subarray(0, 8).equals(PNG) || buffer.readUInt32BE(8) !== 13 ||
      buffer.toString('latin1', 12, 16) !== 'IHDR') fail(E.INVALID_SCREEN);
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  const channels = [1, 0, 3, 0, 2, 0, 4][buffer[25]];
  if (!width || !height || width * height > 16_777_216 || !channels || buffer[24] !== 8 ||
      buffer[26] || buffer[27] || buffer[28]) fail(E.INVALID_SCREEN);
  const data = [];
  let ended = false;
  for (let offset = 33; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > buffer.length || data.length > 4096) fail(E.INVALID_SCREEN);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') data.push(buffer.subarray(offset + 8, end - 4));
    if (type === 'IEND') {
      ended = end === buffer.length && length === 0;
      break;
    }
    offset = end;
  }
  if (!ended || !data.length) fail(E.INVALID_SCREEN);
  const stride = width * channels + 1;
  const size = stride * height;
  const pixels = await inflateAsync(Buffer.concat(data), { maxOutputLength: size }).catch(() => fail(E.INVALID_SCREEN));
  if (pixels.length !== size) fail(E.INVALID_SCREEN);
  // All five PNG filters predict zero for an all-zero color plane. Alpha is a separate channel.
  const colors = channels <= 2 ? 1 : 3;
  let black = true;
  for (let row = 0; row < size; row += stride) {
    if (pixels[row] > 4) fail(E.INVALID_SCREEN);
    for (let i = row + 1; black && i < row + stride; i += channels) {
      if (pixels[i] || (colors === 3 && (pixels[i + 1] || pixels[i + 2]))) black = false;
    }
  }
  if (black) fail(E.SECURE_SCREEN);
}

export function createAndroidPhoneAdb({
  env = process.env, serial = env.STACKCHAN_ANDROID_SERIAL, allowedApps = env.STACKCHAN_ANDROID_ALLOWED_APPS,
  adbBin = env.STACKCHAN_ANDROID_ADB_BIN ?? 'adb', execFileImpl = execFile,
} = {}) {
  const scope = parseAllowedApps(allowedApps);
  const snapshots = new Map();

  async function run(args, binary = false) {
    if (typeof adbBin !== 'string' || (!/^adb(?:\.exe)?$/i.test(adbBin) &&
        !(isAbsolute(adbBin) && /[\\/]adb(?:\.exe)?$/i.test(adbBin) && !/[\x00-\x1f;&|`$<>"]/.test(adbBin)))) {
      fail(E.ADB_UNAVAILABLE);
    }
    const options = {
      shell: false, windowsHide: true, timeout: 10_000, maxBuffer: binary ? MAX_SCREEN : 4 * 1024 * 1024,
      encoding: binary ? 'buffer' : 'utf8',
    };
    try {
      return await new Promise((resolve, reject) => {
        execFileImpl(adbBin, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
      });
    } catch (error) {
      // Node's execFile error message includes the entire command line and stderr.
      if (error.code === 'ENOENT') fail(E.ADB_UNAVAILABLE);
      if (binary && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail(E.SCREEN_TOO_LARGE);
      if (error.killed || error.code === 'ETIMEDOUT') fail(E.ADB_TIMEOUT);
      fail(E.ADB_FAILED);
    }
  }

  async function listDevices() {
    const output = await run(['devices']);
    return output.split(/\r?\n/).flatMap(line => {
      const id = /^(\S+)\s+device\s*$/.exec(line)?.[1];
      const target = validateAndroidTarget(id);
      return target.ok ? [{ id, transport: target.transport }] : [];
    });
  }

  async function getStatus({ serial: target = serial } = {}) {
    const allowedAppCount = scope.ok ? [...scope.allowedApps].filter(pkg => inspectPackage(pkg).ok).length : 0;
    let devices;
    try {
      devices = await listDevices();
    } catch (error) {
      if (!(error instanceof PhoneError)) throw error;
      return { ...error.result, ready: false, adbAvailable: false, devices: [], allowedAppCount };
    }
    const connected = devices.some(device => device.id === target);
    const code = !scope.ok ? scope.code : !allowedAppCount ? E.ALLOWLIST_REQUIRED :
      !validateAndroidTarget(target).ok ? E.INVALID_TARGET : !connected ? E.OFFLINE : undefined;
    return {
      ok: true, ready: !code, code, adbAvailable: true, allowedAppCount,
      devices: devices.map(({ id, transport }) => ({ transport, selected: id === target })),
    };
  }

  async function checkScreen(id, expected) {
    checkUnlocked(await run(['-s', id, 'shell', 'dumpsys', 'window', 'policy']));
    const pkg = foregroundPackage(await run(['-s', id, 'shell', 'dumpsys', 'window', 'displays']));
    if (expected && pkg !== expected) fail(E.SCREEN_CHANGED);
    return pkg;
  }

  async function readTree(id, pkg, previous) {
    const xml = await run(['-s', id, 'shell', '-tt', 'uiautomator', 'dump', '/dev/tty']);
    let current;
    try {
      current = parseUiTree(xml, { previous });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      fail(E.UI_UNAVAILABLE);
    }
    for (const node of current.nodes) {
      requireOk(inspectPackage(node.package));
      if (node.package !== pkg) fail(E.SCREEN_CHANGED);
    }
    await checkScreen(id, pkg);
    return current;
  }

  async function withDevice(id, operation) {
    const target = validateAndroidTarget(id);
    if (!target.ok) return target;
    return serialized(id, async () => {
      try {
        if (!(await listDevices()).some(device => device.id === id)) fail(E.OFFLINE);
        return await operation(id, await checkScreen(id));
      } catch (error) {
        snapshots.delete(id);
        if (!(error instanceof PhoneError)) throw error;
        return error.result;
      }
    });
  }

  function snapshot({ serial: id = serial } = {}) {
    return withDevice(id, async (id, packageName) => {
      const previous = snapshots.get(id);
      const current = await readTree(id, packageName, previous);
      snapshots.set(id, current);
      return {
        ok: true, packageName, tree: current.tree, truncated: current.truncated,
        diff: previous ? diffUiSnapshots(previous, current) : '',
      };
    });
  }

  function captureScreenshot({ serial: id = serial } = {}) {
    return withDevice(id, async (id, pkg) => {
      const buffer = await run(['-s', id, 'exec-out', 'screencap', '-p'], true);
      await checkScreen(id, pkg);
      await checkScreenshot(buffer);
      return { ok: true, buffer };
    });
  }

  async function executeAction(request = {}) {
    if (!scope.ok) return scope;
    if (!scope.allowedApps.size) return { ok: false, code: E.ALLOWLIST_REQUIRED };
    if (!request || typeof request !== 'object') return { ok: false, code: E.INVALID_ACTION };
    const { serial: id = serial, action, key, packageName } = request;
    if (!['launch_app', 'tap', 'type_text', 'swipe', 'press_key'].includes(action) ||
        (action === 'press_key' && !KEYS.has(key))) return { ok: false, code: E.INVALID_ACTION };
    const launch = action === 'launch_app';
    if (launch) {
      const target = checkAppScope(packageName, scope.allowedApps);
      if (!target.ok) return target;
    }
    return withDevice(id, async (id, pkg) => {
      if (!launch) requireOk(checkAppScope(pkg, scope.allowedApps));
      const previous = snapshots.get(id);
      snapshots.delete(id);
      const gesture = action === 'tap' || action === 'swipe';
      const size = gesture ? await run(['-s', id, 'shell', 'wm', 'size']) : null;
      const before = gesture || action === 'type_text' || (action === 'press_key' && key === 'enter')
        ? await readTree(id, pkg, previous) : null;
      let args;
      switch (action) {
        case 'launch_app':
          args = ['monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'];
          break;
        case 'tap':
          args = tapArgs(request, before, previous, screenSize(size, before.rotation));
          break;
        case 'swipe':
          args = swipeArgs(request, before, screenSize(size, before.rotation));
          break;
        case 'type_text':
          args = textArgs(request, before, previous);
          break;
        case 'press_key':
          // Enter on an editor can submit a form or send a message via the IME.
          if (key === 'enter') {
            const focused = focusedControl(before);
            if (focused.editable || !focused.clickable) fail(E.NO_TARGET);
          }
          args = ['input', 'keyevent', KEYS.get(key)];
          break;
      }
      const output = await run(['-s', id, 'shell', ...args]);
      if (/^\s*(?:Error:|Exception|SecurityException|No activities found|.*Monkey aborted)/im.test(output)) fail(E.ADB_FAILED);
      if (!gesture) return { ok: true, sent: true };
      try {
        const afterPkg = await checkScreen(id);
        requireOk(checkAppScope(afterPkg, scope.allowedApps));
        const after = await readTree(id, afterPkg, before);
        snapshots.set(id, after);
        return { ok: true, sent: true, diff: diffUiSnapshots(before, after), truncated: after.truncated };
      } catch (error) {
        if (!(error instanceof PhoneError)) throw error;
        return { ...error.result, sent: true };
      }
    });
  }

  return { getStatus, snapshot, captureScreenshot, executeAction };
}
