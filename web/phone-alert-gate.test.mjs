import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const HubPhoneAlertGate = require('./phone-alert-gate.js');

function loadScript(fileName, extraGlobals = {}) {
  const src = fs.readFileSync(path.join(WEB_DIR, fileName), 'utf8');
  const sandbox = {
    URL,
    Response,
    Promise,
    Set,
    Map,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    encodeURIComponent,
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox, { filename: fileName });
  return sandbox;
}

test('phone-alert-gate.js exposes window.HubPhoneAlertGate in browser classic-script context', () => {
  const sandbox = loadScript('phone-alert-gate.js');
  assert.equal(typeof sandbox.window.HubPhoneAlertGate.shouldNotify, 'function');
  assert.equal(sandbox.window.HubPhoneAlertGate.PHONE_ALERT_STARTUP_MS, 20_000);
});

test('PhoneAlertGate enforces startup grace (20s), blocked recency (120s), done cooldown (60s), foreground suppression, and collapse tags', async () => {
  assert.equal(HubPhoneAlertGate.PHONE_ALERT_STARTUP_MS, 20_000);
  assert.equal(HubPhoneAlertGate.PHONE_ALERT_BLOCKED_AFTER_WORK_MS, 120_000);
  assert.equal(HubPhoneAlertGate.PHONE_ALERT_DONE_COOLDOWN_MS, 60_000);
  assert.equal(HubPhoneAlertGate.collapseTag('s_abc', 'done'), 'wah:done:s_abc');
  assert.equal(HubPhoneAlertGate.collapseTag('s_abc', 'needs_you'), 'wah:needs_you:s_abc');

  let foregroundSession = '';
  let permission = 'granted';
  const shown = [];
  const gate = HubPhoneAlertGate.createPhoneAlertGate({
    isSessionVisibleInForeground: (sid) => foregroundSession === sid,
    getNotificationPermission: () => permission,
    showNotification: async (opts) => { shown.push(opts); return true; },
  });

  const t0 = 1_000_000;
  gate.recordSessionOpened('s1', t0);

  // 1. Startup grace: suppressed within 20s of session open
  assert.deepEqual(
    gate.shouldNotify({ sessionId: 's1', kind: 'done', nowMs: t0 + 19_999 }),
    { allow: false, reason: 'startup_grace', tag: 'wah:done:s1' },
  );
  // Allowed at >= 20s
  assert.deepEqual(
    gate.shouldNotify({ sessionId: 's1', kind: 'done', nowMs: t0 + 20_000 }),
    { allow: true, reason: 'allowed', tag: 'wah:done:s1' },
  );

  // 2. Foreground suppression when viewing that session
  foregroundSession = 's1';
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'done', nowMs: t0 + 25_000 }).reason,
    'foreground_visible',
  );
  foregroundSession = 's2';
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'done', nowMs: t0 + 25_000 }).allow,
    true,
  );
  foregroundSession = '';

  // 3. Blocked / needs_you requires recent work within 120s or direct transition from working
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'blocked', nowMs: t0 + 30_000 }).reason,
    'blocked_without_recent_work',
  );
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'needs_you', fromState: 'working', nowMs: t0 + 30_000 }).allow,
    true,
  );
  gate.recordSessionWorking('s1', t0 + 30_000);
  gate.recordSessionState('s1', 'idle', t0 + 31_000);
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'blocked', nowMs: t0 + 30_000 + 120_000 }).allow,
    true,
  );
  assert.equal(
    gate.shouldNotify({ sessionId: 's1', kind: 'blocked', nowMs: t0 + 30_000 + 120_001 }).reason,
    'blocked_without_recent_work',
  );

  // 4. Done cooldown (60s per session) + permission check
  permission = 'default';
  const denied = await gate.notifyIfAllowed({ sessionId: 's1', kind: 'done', title: 'Chat', body: 'Ready', nowMs: t0 + 40_000 });
  assert.equal(denied.shown, false);
  assert.equal(denied.reason, 'permission_not_granted');
  assert.equal(shown.length, 0);

  permission = 'granted';
  const first = await gate.notifyIfAllowed({ sessionId: 's1', kind: 'done', title: 'Chat', body: 'First done', nowMs: t0 + 40_000 });
  assert.equal(first.shown, true);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].tag, 'wah:done:s1');

  const dup = await gate.notifyIfAllowed({ sessionId: 's1', kind: 'done', title: 'Chat', body: 'Second done', nowMs: t0 + 40_000 + 59_999 });
  assert.equal(dup.shown, false);
  assert.equal(dup.reason, 'done_cooldown');

  // Different session is independent
  const other = await gate.notifyIfAllowed({ sessionId: 's_other', kind: 'done', title: 'Other', body: 'Done', nowMs: t0 + 45_000 });
  assert.equal(other.shown, true);
  assert.equal(other.tag, 'wah:done:s_other');

  // After 60s cooldown expires, s1 can notify again
  const afterCooldown = await gate.notifyIfAllowed({ sessionId: 's1', kind: 'done', title: 'Chat', body: 'Third done', nowMs: t0 + 40_000 + 60_000 });
  assert.equal(afterCooldown.shown, true);
});

test('sw.js handles push collapse tags and notificationclick focuses existing window or opens /', async () => {
  const listeners = new Map();
  const shownNotifications = [];
  const swSelf = {
    location: { origin: 'https://hub.example' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    registration: {
      showNotification: async (title, options) => { shownNotifications.push({ title, options }); },
    },
    clients: {
      matchAll: async () => [],
      openWindow: async () => null,
    },
  };
  const sandbox = loadScript('sw.js', { self: swSelf });
  const { buildPushNotification, handleNotificationClick } = sandbox.__HubPwaSw;

  // Push event shows notification with collapse tag
  const push = buildPushNotification({ title: 'Build done', body: 'PR merged', sessionId: 's_42', kind: 'done' });
  assert.equal(push.title, 'Build done');
  assert.equal(push.options.tag, 'wah:done:s_42');
  assert.equal(push.options.data.sessionId, 's_42');
  assert.equal(push.options.data.url, '/?session=s_42');

  let waitPromise = null;
  listeners.get('push')({
    data: { json: () => ({ title: 'Alert', body: 'Needs approval', tag: 'wah:needs_you:s_99', sessionId: 's_99' }) },
    waitUntil: (p) => { waitPromise = p; },
  });
  await waitPromise;
  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0].options.tag, 'wah:needs_you:s_99');

  // notificationclick focuses existing main window and posts HUB_FOCUS_SESSION
  let closed = false;
  let focused = false;
  const posted = [];
  const resExisting = await handleNotificationClick(
    { notification: { close: () => { closed = true; }, data: { sessionId: 's_99' } } },
    {
      matchAll: async () => [
        { url: 'https://hub.example/embed', focus: async () => {}, postMessage: () => {} },
        { url: 'https://hub.example/?session=s_1', focus: async () => { focused = true; }, postMessage: (m) => posted.push(m) },
      ],
      openWindow: async () => { assert.fail('must not openWindow when existing window is found'); },
    },
    'https://hub.example',
  );
  assert.equal(closed, true);
  assert.equal(focused, true);
  assert.equal(resExisting.action, 'focused');
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: 'HUB_FOCUS_SESSION', sessionId: 's_99' }]);

  // notificationclick opens target URL when no window exists
  const opened = [];
  const resOpened = await handleNotificationClick(
    { notification: { close: () => {}, data: { sessionId: 's_99' } } },
    {
      matchAll: async () => [],
      openWindow: async (url) => { opened.push(url); },
    },
    'https://hub.example',
  );
  assert.equal(resOpened.action, 'opened');
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), ['/?session=s_99']);

  // Security: sanitize protocol-relative, backslash-prefixed, cross-origin, post-parse WHATWG URL bypasses, embed, and control-char URLs
  const { sanitizeNotificationUrl } = sandbox.__HubPwaSw;
  const backslash = String.fromCharCode(92);
  const dblSlash = '/' + '/';
  for (const unsafeUrl of [
    `${dblSlash}evil.example/phish`,
    `/${backslash}evil.example/phish`,
    'https://evil.example/phish',
    'javascript:alert(1)',
    `blob:https://hub.example${dblSlash}evil.example/phish`,
    `/.${dblSlash}evil.example/phish`,
    `/a/..${dblSlash}evil.example/phish`,
    `https://hub.example${dblSlash}evil.example/phish`,
    '/embed?site=alpha',
    '/embed.html',
    '/embed/foo',
    '/EMBED',
    '/Embed.html',
    '/\tevil.example',
  ]) {
    assert.equal(
      sanitizeNotificationUrl(unsafeUrl, 's_99', 'https://hub.example'),
      '/?session=s_99',
      `unsafe url must fall back: ${unsafeUrl}`,
    );
    const unsafePush = buildPushNotification({ title: 'T', body: 'B', sessionId: 's_99', url: unsafeUrl }, 'https://hub.example');
    assert.equal(unsafePush.options.data.url, '/?session=s_99');

    // Verify end-to-end buildPushNotification -> handleNotificationClick never opens an external URL
    const e2eOpened = [];
    await handleNotificationClick(
      { notification: { close: () => {}, data: unsafePush.options.data } },
      { matchAll: async () => [], openWindow: async (u) => { e2eOpened.push(u); } },
      'https://hub.example',
    );
    assert.deepEqual(JSON.parse(JSON.stringify(e2eOpened)), ['/?session=s_99']);

    const clickOpened = [];
    await handleNotificationClick(
      { notification: { close: () => {}, data: { sessionId: 's_99', url: unsafeUrl } } },
      { matchAll: async () => [], openWindow: async (u) => { clickOpened.push(u); } },
      'https://hub.example',
    );
    assert.deepEqual(JSON.parse(JSON.stringify(clickOpened)), ['/?session=s_99']);
  }
  assert.equal(
    sanitizeNotificationUrl('/?session=s_99', 's_99', 'javascript:alert(1)'),
    '/?session=s_99',
    'non-http(s) scopeOrigin must fail closed to fallback',
  );
  assert.equal(
    sanitizeNotificationUrl('/?session=s_99#m1', 's_99', 'https://hub.example'),
    '/?session=s_99#m1',
    'valid same-origin relative URL is preserved',
  );
});

test('PhoneAlertGate exits working state even when done notification is suppressed by foreground or non-granted permission', async () => {
  let permission = 'granted';
  const shown = [];
  const gate = HubPhoneAlertGate.createPhoneAlertGate({
    isSessionVisibleInForeground: () => false,
    getNotificationPermission: () => permission,
    showNotification: async (opts) => { shown.push(opts); return true; },
  });

  const t0 = 2_000_000;
  gate.recordSessionOpened('s_fg', t0);
  gate.recordSessionWorking('s_fg', t0 + 25_000);

  // Foreground-suppressed `done` MUST clear working state
  const fgDone = await gate.notifyIfAllowed({
    sessionId: 's_fg',
    kind: 'done',
    isForeground: true,
    nowMs: t0 + 30_000,
  });
  assert.equal(fgDone.shown, false);
  assert.equal(fgDone.reason, 'foreground_visible');

  // > 120s after last work, needs_you MUST be suppressed as blocked_without_recent_work
  const lateBlocked = gate.shouldNotify({
    sessionId: 's_fg',
    kind: 'needs_you',
    nowMs: t0 + 25_000 + 120_001,
  });
  assert.deepEqual(lateBlocked, {
    allow: false,
    reason: 'blocked_without_recent_work',
    tag: 'wah:needs_you:s_fg',
  });

  // Permission-suppressed `done` also clears working state
  permission = 'default';
  gate.recordSessionWorking('s_perm', t0 + 25_000);
  const permDone = await gate.notifyIfAllowed({
    sessionId: 's_perm',
    kind: 'done',
    isForeground: false,
    nowMs: t0 + 30_000,
  });
  assert.equal(permDone.shown, false);
  assert.equal(permDone.reason, 'permission_not_granted');
  assert.equal(
    gate.shouldNotify({ sessionId: 's_perm', kind: 'needs_you', nowMs: t0 + 25_000 + 120_001 }).reason,
    'blocked_without_recent_work',
  );
  assert.equal(shown.length, 0);
});

test('app.js showLogin resets HubTodayView and clears __hubActiveSessionId, and terminal events clear working state', () => {
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  const showLoginBlock = appSrc.slice(appSrc.indexOf('function showLogin('), appSrc.indexOf('async function startQrLoginFlow('));
  assert.match(showLoginBlock, /HubTodayView\?\.reset\?\.\(\)/);
  assert.match(showLoginBlock, /__hubActiveSessionId\s*=\s*['"]{2}/);
  assert.match(appSrc, /turn\.done['"].*turn\.error['"].*turn\.state.*recordSessionState/s);
});
