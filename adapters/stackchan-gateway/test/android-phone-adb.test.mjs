import assert from 'node:assert/strict';
import test from 'node:test';
import { createAndroidPhoneAdb, PHONE_ERRORS } from '../src/androidPhoneAdb.mjs';
import { parseUiTree, diffUiSnapshots, findElementAtPoint, findElementByRef } from '../src/androidPhoneUiTree.mjs';

const APP = 'org.example.notes';
const SERIAL = 'USB_FIXTURE';
const devices = `List of devices attached\n${SERIAL}\tdevice\n`;
const unlocked = 'KeyguardServiceDelegate\n  showing=false\n  inputRestricted=false\n  screenState=SCREEN_STATE_ON';
const focus = pkg => `  mCurrentFocus=Window{abc u0 ${pkg}/.Main}`;
const tree = (nodes, rotation = 0) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>` +
  `<hierarchy rotation="${rotation}">${nodes}</hierarchy>UI hierchary dumped to: /dev/tty\r\n`;
const node = (attrs, children = '', bounds = '[20,40][80,80]') =>
  `<node package="${APP}" enabled="true" bounds="${bounds}" ${attrs}>${children}</node>`;
const button = text => node(`class="android.widget.Button" clickable="true" resource-id="id/open" text="${text}"`);
const input = node('class="android.widget.EditText" focused="true" content-desc="Query"');
// Two 2x1 RGBA PNGs, Sub-filtered with opaque alpha.
const black = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAD0lEQVR4nGNkYGD4zwAEAAUNAQFlcgY2AAAAAElFTkSuQmCC', 'base64');
const red = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAD0lEQVR4nGP8z8DwnwEIAA0FAgBsujaYAAAAAElFTkSuQmCC', 'base64');

function fixture(options = {}) {
  const state = {
    devices, policy: unlocked, display: focus(APP), xml: tree(button('Open')), size: 'Physical size: 100x200',
    png: red, calls: [], writes: [],
  };
  function execFileImpl(bin, args, opts, cb) {
    state.calls.push({ bin, args, opts });
    const cmd = args.slice(2).join(' ');
    let reply;
    if (args.join(' ') === 'devices') reply = state.devices;
    else if (cmd === 'shell dumpsys window policy') reply = state.policy;
    else if (cmd === 'shell dumpsys window displays') reply = state.display;
    else if (cmd === 'shell wm size') reply = state.size;
    else if (cmd === 'shell -tt uiautomator dump /dev/tty') reply = state.xml;
    else if (cmd === 'exec-out screencap -p') reply = state.png;
    else if (/^shell (input|monkey) /.test(cmd)) {
      state.writes.push(args.slice(3));
      reply = state.onWrite?.() ?? '';
    } else reply = new Error('Unexpected command');
    state.onCall?.(cmd);
    setImmediate(() => reply instanceof Error ? cb(reply, '', reply.message) : cb(null, reply, ''));
  }
  const phone = createAndroidPhoneAdb({ env: {}, serial: SERIAL, allowedApps: [APP], ...options, execFileImpl });
  return { state, phone, act: (action, data) => phone.executeAction({ action, ...data }) };
}

test('UI parsing decodes standard XML, filters layouts, retains metadata and finds the smallest hit', () => {
  const nested = node('clickable="true" content-desc="Panel"', button('A &amp; B &#x641c;&#32034;'), '[0,0][100,100]');
  const snap = parseUiTree(tree(node('', nested) + input +
    node('class="android.widget.Switch" text="Night" checked="false"') +
    node('scrollable="true"') + node('text="Hidden" visible-to-user="false"') +
    node('text="Empty"', '', '[0,0][0,0]')));
  assert.equal(snap.elements.length, 5);
  assert.match(snap.tree, /@e2 button "A & B 搜索" \[50,60\]/);
  assert.match(snap.tree, /@e3 input "Query".*focused/);
  assert.match(snap.tree, /@e4 switch "Night" off/);
  const hit = findElementAtPoint(snap, 50, 60);
  assert.equal(hit, findElementByRef(snap, '@e2'));
  assert.equal(hit.parent.contentDesc, 'Panel');
  assert.equal(hit.package, APP);
  assert.equal(hit.bounds.width, 60);
  assert.equal(hit.bounds.height, 40);
  assert.equal(findElementAtPoint(snap, 80, 80).ref, '@e1');
  assert.equal(findElementByRef(snap, '@e02'), undefined);
  assert.equal(snap.elements[2].editable, true);
  assert.equal(snap.elements[4].scrollable, true);
});

test('diff tracks control identity, text, checked state, additions and removals', () => {
  const toggle = checked => node(`class="android.widget.Switch" checked="${checked}" text="Night"`);
  const prev = parseUiTree(tree(button('Open') + toggle(false) + node('resource-id="old" text="Old"')));
  const next = parseUiTree(tree(button('Close') + toggle(true) + node('resource-id="new" text="New"')));
  assert.equal(diffUiSnapshots(prev, prev), '');
  const diff = diffUiSnapshots(prev, next);
  assert.match(diff, /^~ .*Close/m);
  assert.match(diff, /^~ .*Night.*on/m);
  assert.match(diff, /^- .*Old/m);
  assert.match(diff, /^\+ .*New/m);
});

test('inserting a control preserves existing refs and emits only the new row', () => {
  const previous = parseUiTree(tree(button('Open')));
  const current = parseUiTree(tree(node('text="New"') + button('Open')), { previous });
  assert.equal(findElementByRef(current, '@e1').text, 'Open');
  assert.equal(diffUiSnapshots(previous, current), '+ @e2 text "New"');
});

test('status redacts serials and filters transports; empty or invalid scope never writes', async () => {
  const { phone, state, act } = fixture({ allowedApps: [] });
  state.devices += '192.0.2.1:42\tdevice\nOTHER_USB\toffline\nLOCKED_USB\tunauthorized\n';
  const status = await phone.getStatus();
  assert.equal(status.adbAvailable, true);
  assert.equal(status.ready, false);
  assert.equal(status.devices.length, 1);
  assert.equal(status.allowedAppCount, 0);
  assert.doesNotMatch(JSON.stringify(status), /USB_FIXTURE|192\.0\.2/);
  for (const action of ['tap', 'swipe', 'type_text', 'press_key', 'launch_app']) {
    assert.equal((await act(action)).code, 'PHONE_APP_ALLOWLIST_REQUIRED');
  }
  assert.equal(state.calls.length, 1);
  assert.equal((await fixture({ allowedApps: [APP, 'bad'] }).act('tap')).code, 'PHONE_INVALID_PACKAGE');
});

test('environment config selects a trusted binary and private target; fixed argv only', async () => {
  const serial = '10.0.0.1:42';
  const { phone, state } = fixture({ serial: undefined, allowedApps: undefined, env: {
    STACKCHAN_ANDROID_SERIAL: serial, STACKCHAN_ANDROID_ALLOWED_APPS: APP, STACKCHAN_ANDROID_ADB_BIN: '/opt/tools/adb',
  } });
  state.devices = `List of devices attached\n${serial}\tdevice\n`;
  assert.equal((await phone.getStatus()).ready, true);
  assert.equal((await phone.snapshot()).ok, true);
  for (const { bin, args, opts } of state.calls) {
    assert.equal(bin, '/opt/tools/adb');
    if (args[0] !== 'devices') assert.deepEqual(args.slice(0, 2), ['-s', serial]);
    assert.equal(opts.shell, false);
    assert.ok(opts.timeout > 0 && opts.timeout <= 10_000);
    assert.ok(opts.maxBuffer <= 8 * 1024 * 1024);
  }
});

test('invalid targets, command, flags and malformed arguments never reach input or monkey', async () => {
  const { phone, state } = fixture();
  state.xml = tree(input);
  for (const serial of ['-H', '192.0.2.1:42', 'USB;id', ['USB']]) {
    assert.equal((await phone.snapshot({ serial })).code, 'PHONE_INVALID_TARGET');
  }
  assert.equal(state.calls.length, 0);
  for (const data of [
    { action: 'shell' }, { action: 'constructor' }, { action: 'launch_app', packageName: 'org.example;id' },
    { action: 'press_key', key: 'power' }, { action: 'press_key', key: 'toString' },
    { action: 'tap', x: '1;id', y: 2 }, { action: 'tap', ref: '@e1', x: 2, y: 3 },
    { action: 'swipe', direction: 'toString' }, { action: 'swipe', direction: 'up;id' },
    ...['--help', 'a;id', 'a$(id)', 'x%sy', 'x\ny', 'x`id`', 'x|y', '"x"', 'x'.repeat(257)].map(text => ({ action: 'type_text', text })),
  ]) assert.equal((await phone.executeAction(data)).ok, false);
  assert.deepEqual(state.writes, []);
  for (const adbBin of ['-H', 'adb --help', 'adb;id', '/opt/tools/sh']) {
    const invalid = fixture({ adbBin });
    assert.equal((await invalid.phone.getStatus()).code, 'PHONE_ADB_UNAVAILABLE');
    assert.deepEqual(invalid.state.calls, []);
  }
});

test('offline, locked, unknown policy and missing foreground fail before UI extraction or capture', async () => {
  for (const [patch, code] of [
    [{ devices: devices.replace('\tdevice', '\tunauthorized') }, 'PHONE_DEVICE_OFFLINE'],
    [{ policy: unlocked.replace('showing=false', 'showing=true') }, 'PHONE_LOCKED'],
    [{ policy: unlocked.replace('inputRestricted=false', 'inputRestricted=true') }, 'PHONE_LOCKED'],
    [{ policy: unlocked.replace('STATE_ON', 'STATE_OFF') }, 'PHONE_LOCKED'],
    [{ policy: 'unknown' }, 'PHONE_LOCK_STATE_UNKNOWN'],
    [{ display: 'mCurrentFocus=null' }, 'PHONE_FOREGROUND_UNKNOWN'],
    [{ display: focus('org.bank.app') }, 'PHONE_SENSITIVE_APP_BLOCKED'],
  ]) {
    const { phone, state, act } = fixture();
    Object.assign(state, patch);
    for (const result of [await phone.snapshot(), await phone.captureScreenshot(), await act('press_key', { key: 'home' })]) {
      assert.equal(result.code, code);
    }
    assert.ok(!state.calls.some(c => c.args.includes('uiautomator') || c.args.includes('screencap')));
    assert.deepEqual(state.writes, []);
  }
});

test('only an in-scope launch may leave the launcher; sensitive app denial overrides scope', async () => {
  const { state, act } = fixture({ allowedApps: [APP, 'org.wallet.app'] });
  state.display = focus('org.example.launcher');
  assert.equal((await act('tap', { x: 20, y: 50 })).code, 'PHONE_APP_NOT_ALLOWED');
  assert.equal((await act('launch_app', { packageName: 'org.wallet.app' })).code, 'PHONE_SENSITIVE_APP_BLOCKED');
  assert.equal((await act('launch_app', { packageName: 'org.other.app' })).code, 'PHONE_APP_NOT_ALLOWED');
  assert.ok((await act('launch_app', { packageName: APP })).ok);
  assert.deepEqual(state.writes, [['monkey', '-p', APP, '-c', 'android.intent.category.LAUNCHER', '1']]);
});

test('ref tap checks a fresh control, resolves center and returns a compact refreshed diff', async () => {
  const { phone, state, act } = fixture();
  assert.match((await phone.snapshot()).tree, /@e1 button "Open"/);
  state.onWrite = () => { state.xml = tree(button('Close')); };
  const result = await act('tap', { ref: '@e1' });
  assert.deepEqual(state.writes, [['input', 'tap', '50', '60']]);
  assert.match(result.diff, /^~ @e1 button "Close"/);
  assert.equal(result.tree, undefined);
  state.xml = tree(button('Other'));
  assert.equal((await act('tap', { ref: '@e1' })).code, 'PHONE_STALE_REF');
  assert.equal(state.writes.length, 1);
});

test('tap and enter cannot bypass nested labels, password targets or the display limit', async () => {
  const { phone, state, act } = fixture();
  for (const nodes of [
    node('resource-id="id/btn_send"', button('OK')),
    node('clickable="true" focused="true"', node('text="支付"', '', '[20,40][24,44]')),
    button('Delete'), button('安装'),
  ]) {
    state.xml = tree(nodes);
    await phone.snapshot();
    assert.equal((await act('tap', { ref: '@e1' })).code, 'PHONE_HIGH_RISK_BLOCKED');
    assert.equal((await act('tap', { x: 50, y: 60 })).code, 'PHONE_HIGH_RISK_BLOCKED');
    assert.equal((await act('press_key', { key: 'enter' })).ok, false);
  }
  state.xml = tree(node('text="Other"', '', '[0,0][10,10]').repeat(120) + button('Send'));
  assert.equal((await phone.snapshot()).tree.split('\n').length, 120);
  assert.equal((await act('tap', { x: 50, y: 60 })).code, 'PHONE_HIGH_RISK_BLOCKED');
  state.xml = tree(node('password="true" text="private-marker" focused="true" class="android.widget.EditText"'));
  assert.doesNotMatch(JSON.stringify(await phone.snapshot()), /private-marker/);
  for (const action of ['tap', 'type_text']) {
    assert.equal((await act(action, { ref: '@e1', text: 'sample' })).code, 'PHONE_PASSWORD_FIELD_BLOCKED');
  }
  assert.deepEqual(state.writes, []);
});

test('invalid XML, package mismatch or foreground switch during dump cannot authorize a write', async () => {
  const { state, act } = fixture();
  for (const value of ['no root', tree('<node>'), tree('<!DOCTYPE example>'), tree(button('Open').replace(APP, 'org.other.app')),
    tree(node('text="Open" password="unknown"')), tree(node('text="Open" text="Send"')), tree(button('&unknown;'))]) {
    state.xml = value;
    assert.equal((await act('tap', { x: 50, y: 60 })).ok, false);
  }
  state.xml = tree(button('Open'));
  state.onCall = cmd => { if (cmd.includes('uiautomator')) state.display = focus('org.wallet.app'); };
  assert.equal((await act('tap', { x: 50, y: 60 })).ok, false);
  assert.deepEqual(state.writes, []);
});

test('text requires a focused safe editor, never echoes a failed command and explains non-ASCII', async () => {
  const { state, act } = fixture();
  assert.equal((await act('type_text', { text: 'abc' })).ok, false);
  state.xml = tree(input);
  assert.equal((await act('press_key', { key: 'enter' })).ok, false);
  const unsupported = await act('type_text', { text: '测试' });
  assert.match(unsupported.hint, /ADB Keyboard/);
  assert.doesNotMatch(JSON.stringify(unsupported), /测试/);
  assert.equal((await act('type_text', { text: 'abc xyz' })).ok, true);
  assert.deepEqual(state.writes, [['input', 'text', 'abc%sxyz']]);
  state.onWrite = () => new Error('input text private-marker');
  const failed = await act('type_text', { text: 'private-marker' });
  assert.equal(failed.code, 'PHONE_ADB_FAILED');
  assert.doesNotMatch(JSON.stringify(failed), /private-marker/);
});

test('a safe ref cannot redirect typing away from the actual focused control', async () => {
  const { phone, state, act } = fixture();
  state.xml = tree(button('Open') + input);
  await phone.snapshot();
  assert.equal((await act('type_text', { ref: '@e1', text: 'sample' })).ok, false);
  state.xml = tree(button('Open') + node('resource-id="id/otp" class="android.widget.EditText" focused="true"'));
  await phone.snapshot();
  assert.equal((await act('type_text', { ref: '@e1', text: 'sample' })).code, 'PHONE_PASSWORD_FIELD_BLOCKED');
  assert.deepEqual(state.writes, []);
});

test('validate integer coordinates against override size and rotation, reject empty hits and tap-like swipes', async () => {
  const { state, act } = fixture();
  state.size += '\nOverride size: 90x150';
  for (const [x, y] of [[-1, 50], [50, -1], [90, 0], [1, 150], [1.5, 2], [NaN, 0]]) {
    assert.equal((await act('tap', { x, y })).code, 'PHONE_OUT_OF_BOUNDS');
  }
  assert.equal((await act('tap', { x: 0, y: 0 })).ok, false);
  for (const x2 of [1, 90, -1]) {
    assert.equal((await act('swipe', { x1: 1, y1: 2, x2, y2: 2 })).ok, false);
  }
  state.xml = tree(button('Open'), 1);
  assert.equal((await act('swipe', { x1: 0, y1: 0, x2: 149, y2: 89 })).ok, true);
  assert.equal((await act('swipe', { x1: 0, y1: 0, x2: 20, y2: 90 })).ok, false);
  assert.equal(state.writes.length, 1);
});

test('directional swipes refresh the snapshot; only fixed Android key events are dispatched', async () => {
  const { state, act } = fixture();
  state.onWrite = () => { state.xml = tree(button('Next')); };
  assert.match((await act('swipe', { direction: 'up' })).diff, /Next/);
  for (const direction of ['down', 'left', 'right']) assert.ok((await act('swipe', { direction })).ok);
  assert.deepEqual(state.writes[0], ['input', 'swipe', '50', '150', '50', '50', '300']);
  state.onWrite = undefined;
  state.xml = tree(node('clickable="true" focused="true" text="Open"'));
  for (const key of ['home', 'back', 'recents', 'enter', 'volume_up', 'volume_down', 'media_play_pause']) {
    assert.ok((await act('press_key', { key })).ok);
  }
  assert.deepEqual(state.writes.slice(4).map(args => args[2]), ['3', '4', '187', '66', '24', '25', '85']);
});

test('PNG capture rejects oversized, invalid, all-zero and genuinely black frames', async () => {
  const { phone, state } = fixture();
  assert.deepEqual((await phone.captureScreenshot()).buffer, red);
  for (const [frame, code] of [
    [Buffer.alloc(8 * 1024 * 1024 + 1), 'PHONE_SCREEN_TOO_LARGE'], [Buffer.from('not png'), 'PHONE_INVALID_SCREEN'],
    [red.subarray(0, 32), 'PHONE_INVALID_SCREEN'], [black, 'PHONE_SECURE_SCREEN_BLOCKED'],
    [Buffer.alloc(128), 'PHONE_SECURE_SCREEN_BLOCKED'],
  ]) {
    state.png = frame;
    const result = await phone.captureScreenshot();
    assert.equal(result.code, code);
    assert.equal(result.buffer, undefined);
  }
  state.png = red;
  state.onCall = cmd => { if (cmd.includes('screencap')) state.policy = unlocked.replace('showing=false', 'showing=true'); };
  assert.equal((await phone.captureScreenshot()).code, 'PHONE_LOCKED');
});

test('separate devices have independent queues and ref caches', async () => {
  const { phone, state, act } = fixture();
  state.devices += 'SECOND_USB\tdevice\n';
  await phone.snapshot();
  assert.equal((await act('tap', { serial: 'SECOND_USB', ref: '@e1' })).code, 'PHONE_STALE_REF');
  state.calls.length = 0;
  const results = await Promise.all([phone.snapshot(), phone.snapshot({ serial: 'SECOND_USB' })]);
  assert.ok(results.every(result => result.ok));
  assert.deepEqual(state.calls.slice(0, 2).map(c => c.args), [['devices'], ['devices']]);
  assert.deepEqual(state.writes, []);
});

test('same-device operations cannot interleave, release after error and report post-write uncertainty', async () => {
  const { phone, state, act } = fixture();
  let count = 0;
  state.onWrite = () => {
    if (++count === 1) return new Error('failed');
    state.xml = 'dump failed';
  };
  const [first, second, last] = await Promise.all([
    act('press_key', { key: 'back' }), act('tap', { x: 50, y: 60 }), phone.snapshot(),
  ]);
  assert.equal(first.code, 'PHONE_ADB_FAILED');
  assert.equal(second.ok, false);
  assert.equal(second.sent, true);
  assert.equal(last.code, 'PHONE_UI_UNAVAILABLE');
  const trace = state.calls.map(c => c.args[0] === 'devices' ? 'start' : c.args[3]).filter(x => ['start', 'input'].includes(x));
  assert.deepEqual(trace, ['start', 'input', 'start', 'input', 'start']);
});

test('missing adb and timeouts surface only stable codes', async () => {
  for (const [error, code] of [[{ code: 'ENOENT' }, 'PHONE_ADB_UNAVAILABLE'], [{ killed: true }, 'PHONE_ADB_TIMEOUT']]) {
    const { phone, state } = fixture();
    state.devices = Object.assign(new Error('private-marker'), error);
    const result = await phone.getStatus();
    assert.equal(result.code, code);
    assert.equal(result.adbAvailable, false);
    assert.ok(Object.values(PHONE_ERRORS).includes(code));
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  }
});
